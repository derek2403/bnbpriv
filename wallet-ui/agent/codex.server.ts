import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// The CLI owns the OAuth callback, PKCE and credentials. A random, tab-held
// handle identifies a SNAP-only CODEX_HOME. Never reuse the operator's login.
type Session = {
  home: string;
  origin: string;
  ready: boolean;
  until: number;
  stop: () => void;
};
const sessions = new Map<string, Session>();
export function codexEnv(home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
  for (const name of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_(?!HOME$)|CHATGPT_)/i.test(name)) delete env[name];
  }
  return env;
}
export function sessionFor(handle: string, origin: string) {
  const s = sessions.get(handle);
  if (!s || s.origin !== origin) return;
  if (Date.now() >= s.until) {
    s.stop();
    return;
  }
  return s;
}
export async function startChatGPT(origin: string, signal: AbortSignal) {
  if (sessions.size >= 6) throw Error("Close another SNAP session and try again.");
  const home = await mkdtemp(join(tmpdir(), "snap-codex-"));
  const handle = randomUUID();
  const child = spawn(
    "codex",
    ["app-server", "--forced-login-method", "chatgpt", "-c", 'cli_auth_credentials_store="file"'],
    {
      cwd: home,
      env: codexEnv(home),
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  return new Promise<{ session: string; url: string }>((resolve, reject) => {
    let loginId = "";
    let stopped = false;
    let timer = setTimeout(stop, 20000);
    const session: Session = { home, origin, ready: false, until: Date.now() + 180000, stop };
    sessions.set(handle, session);
    function stop() {
      if (stopped) return;
      stopped = true;
      sessions.delete(handle);
      clearTimeout(timer);
      child.kill();
      reject(Error("Could not open ChatGPT sign-in."));
      // Only remove the private temp directory created for this exact login.
      void rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
    }
    function send(method: string, params: object, id?: number) {
      child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
    }
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.once("close", () => {
      if (!session.ready) stop();
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) return stop();
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (stopped || session.ready) return;
      try {
        const { id, method, params, result, error } = JSON.parse(line);
        if (error) return stop();
        if (id === 1) {
          send("initialized", {});
          send("account/login/start", { type: "chatgpt", appBrand: "chatgpt", useHostedLoginSuccessPage: true }, 2);
        } else if (id === 2) {
          const url = new URL(result.authUrl);
          if (!["https://auth.openai.com", "https://chatgpt.com"].includes(url.origin) || !result.loginId)
            return stop();
          loginId = result.loginId;
          clearTimeout(timer);
          timer = setTimeout(stop, 180000);
          signal.removeEventListener("abort", stop);
          resolve({ session: handle, url: url.href });
        } else if (method === "account/login/completed" && loginId && params.loginId === loginId) {
          if (params.success !== true) return stop();
          send("account/read", { refreshToken: false }, 3);
        } else if (id === 3) {
          if (result.account?.type !== "chatgpt") return stop();
          session.ready = true;
          session.until = Date.now() + 3600000;
          clearTimeout(timer);
          timer = setTimeout(stop, 3600000);
          child.stdin.end();
        }
      } catch {
        stop();
      }
    });
    send("initialize", { clientInfo: { name: "snap_wallet", title: "SNAP Wallet", version: "1.0.0" } }, 1);
  });
}
