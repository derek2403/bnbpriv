import { codexEnv, sessionFor, startChatGPT } from "./codex.server";
import type { NextApiRequest, NextApiResponse } from "next";
import { spawn } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const instructions =
  "You are Dr. SNAP, a wallet assistant. Use 1-3 short sentences suitable for reading aloud. You cannot see balances, addresses or history, sign, or execute transactions. Never request credentials or claim work was executed. Do not access files, the network or other tools. For a price suggest typing quote 5 USDC. For financial actions refer to the SNAP office and human review.";
const active = new Set<string>();

// Native login is restricted to a local, single-user development session. Never
// let a hosted client use the server operator's CLI account.
function local(req: NextApiRequest) {
  return (
    process.env.NODE_ENV === "development" &&
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
    /^((localhost)|(127\.0\.0\.1)):\d+$/.test(req.headers.host ?? "") &&
    req.headers.origin === "http://" + req.headers.host &&
    !req.headers["forwarded"] &&
    (!req.headers["x-forwarded-for"] ||
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(req.headers["x-forwarded-for"])))
  );
}
async function native(
  provider: "codex" | "claude",
  action: string,
  message: string,
  signal: AbortSignal,
  home?: string,
) {
  const codex = provider === "codex";
  if (codex && (!home || action !== "ask")) throw Error("ChatGPT authorization required");
  const cwd = await mkdtemp(join(tmpdir(), "snap-consult-"));
  const args =
    action === "status"
      ? ["auth", "status", "--json"]
      : action === "login"
        ? ["auth", "login"]
        : codex
          ? [
              "exec",
              "--ignore-user-config",
              "--no-subagents",
              "--ephemeral",
              "--skip-git-repo-check",
              "--sandbox",
              "read-only",
              "--disable",
              "shell_tool",
              "--disable",
              "unified_exec",
              "-c",
              'web_search="disabled"',
              "-",
            ]
          : [
              "--print",
              "--safe-mode",
              "--strict-mcp-config",
              "--no-session-persistence",
              "--disable-slash-commands",
              "--tools",
              "",
              "--system-prompt",
              instructions,
            ];
  try {
    return await new Promise<{ ready?: boolean; reply?: string; error?: string }>((resolve) => {
      const child = spawn(provider, args, {
        cwd,
        env: home ? codexEnv(home) : process.env,
        shell: false,
        windowsHide: true,
        signal,
        timeout: action === "login" ? 120000 : action === "status" ? 12000 : 60000,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let out = "";
      child.on("error", () =>
        resolve({ error: "Could not start the installed client. Check its installation or use API access." }),
      );
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (out.length < 16384) out += chunk;
      });
      child.stdin.on("error", () => {});
      child.stdin.end(action === "ask" ? (codex ? instructions + "\n\nQuestion: " : "") + message : "");
      child.once("close", (code) => {
        if (action === "status") {
          try {
            return resolve({ ready: JSON.parse(out).loggedIn === true });
          } catch {
            return resolve({ ready: false });
          }
        }
        if (code !== 0) return resolve({ error: "The client did not complete. Check sign-in and try again." });
        if (action === "login") return resolve({ ready: true });
        resolve(out.trim() ? { reply: out.trim().slice(0, 2000) } : { error: "No response from the client." });
      });
    });
  } finally {
    await rmdir(cwd).catch(() => {});
  }
}

async function viaApi(codex: boolean, key: string, message: string, signal: AbortSignal) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (codex) headers.Authorization = "Bearer " + key;
  else {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
  }
  const response = await fetch(
    codex ? "https://api.openai.com/v1/responses" : "https://api.anthropic.com/v1/messages",
    {
      method: "POST",
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      redirect: "error",
      cache: "no-store",
      body: JSON.stringify(
        codex
          ? { model: "gpt-5.3-codex", instructions, input: message, store: false, max_output_tokens: 1000 }
          : {
              model: "claude-sonnet-4-6",
              system: instructions,
              messages: [{ role: "user", content: message }],
              max_tokens: 350,
            },
      ),
    },
  );
  if (!response.ok) return { error: "Provider declined the request. Check your API key, model access and billing." };
  const data = await response.json();
  const reply = codex
    ? data.output
        ?.find((x: { type: string }) => x.type === "message")
        ?.content?.find((x: { type: string }) => x.type === "output_text")?.text
    : data.content?.[0]?.text;
  return typeof reply === "string" && reply ? { reply: reply.slice(0, 2000) } : { error: "Provider returned no text." };
}
export default async function agent(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  const { provider, action, message = "", key = "", session = "" } = req.body ?? {};
  if (
    req.method !== "POST" ||
    req.headers["sec-fetch-site"] !== "same-origin" ||
    req.headers["x-snap-agent"] !== "1" ||
    req.headers["content-type"] !== "application/json" ||
    !["codex", "claude"].includes(provider) ||
    !["status", "login", "ask", "disconnect"].includes(action) ||
    typeof session !== "string" ||
    session.length > 64 ||
    (provider === "claude" && action === "disconnect") ||
    typeof message !== "string" ||
    message.length > 1000 ||
    (action === "ask" && !message.trim()) ||
    typeof key !== "string" ||
    key.length > 512
  )
    return res.status(400).json({ error: "Invalid agent request." });
  const cancel = new AbortController();
  res.on("close", () => cancel.abort());
  try {
    if (key && action === "ask") {
      if (!/^sk-[A-Za-z0-9_-]+$/.test(key))
        return res.status(400).json({ error: "Use an API key from the selected provider." });
      return res.json(await viaApi(provider === "codex", key, message, cancel.signal));
    }
    if (!local(req))
      return res.json({
        error: "Local sign-in requires this computer’s SNAP development server. Use API access on this device.",
      });
    const origin = req.headers.origin!;
    const grant = provider === "codex" ? sessionFor(session, origin) : undefined;
    if (provider === "codex") {
      if (action === "disconnect") {
        grant?.stop();
        return res.json({ ready: false });
      }
      if (action === "status") return res.json({ ready: grant?.ready === true, expired: !grant });
      if (action === "ask" && !grant?.ready)
        return res.status(401).json({ expired: true, error: "Connect ChatGPT to continue." });
    }
    if (active.has(provider)) return res.status(409).json({ error: "This provider is busy." });
    active.add(provider);
    try {
      if (provider === "codex" && action === "login") {
        return res.json(await startChatGPT(origin, cancel.signal));
      }
      return res.json(await native(provider, action, message, cancel.signal, grant?.home));
    } finally {
      active.delete(provider);
    }
  } catch {
    return res.status(502).json({ error: "Unable to reach your agent." });
  }
}
