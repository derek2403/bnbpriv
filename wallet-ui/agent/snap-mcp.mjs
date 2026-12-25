// Local, single-wallet MCP server. Node 22+, stdio. No wallet material on disk.
import { createServer } from "node:http";
import { randomBytes, randomInt } from "node:crypto";
import { createInterface } from "node:readline";

const host = "127.0.0.1:47831";
const origin = process.env.SNAP_ORIGIN || "http://localhost:3000";
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) && origin !== "https://snapwallet.xyz")
  throw Error("Use the exact local SNAP origin or https://snapwallet.xyz");
const token = () => randomBytes(24).toString("hex");
import { route, listTools } from "./registry.mjs";
const full = process.argv.includes("--full");
let client = "MCP client",
  pairing,
  session,
  pending;
function finish(message, error = false) {
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.resolve({ content: [{ type: "text", text: message }], isError: error });
  pending = undefined;
}
function close() {
  finish("Wallet disconnected. Check SNAP before retrying.", true);
  session = undefined;
}
function expire() {
  if (session && (Date.now() >= session.until || Date.now() - session.last > 15000)) close();
}
setInterval(expire, 2000).unref();
async function call(name, args = {}) {
  expire();
  const result = route(name, args, full);
  if (result.discovery) return { content: [{ type: "text", text: JSON.stringify(result.discovery) }] };
  ({ name, args } = result);
  if (name === "begin_pairing") {
    if (session) throw Error("Already connected. Disconnect in SNAP first.");
    pairing = { code: String(randomInt(10000000, 100000000)), until: Date.now() + 120000, attempts: 0 };
    return {
      content: [
        {
          type: "text",
          text:
            "Enter " +
            pairing.code +
            " in SNAP → Agent Mode → Connect my agent within 2 minutes. Only enter it yourself in the wallet.",
        },
      ],
    };
  }
  if (!session) throw Error("Pair with SNAP first.");
  if (pending) throw Error("One request at a time.");
  return new Promise((resolve) => {
    pending = {
      resolve,
      request: { id: token(), name, ...args },
      timer: setTimeout(() => finish("Request timed out. Check SNAP for any pending review.", true), 90000),
    };
  });
}

// A separate loopback frame keeps the wallet's network policy intact. The port
// stays in this frame and the wallet. The iframe never receives browser storage.
const nonce = token();
const frame = `<!doctype html><script nonce="${nonce}">
addEventListener('message', async function start(e) {
  if (e.origin !== ${JSON.stringify(origin)} || e.source !== parent || !e.ports.length) return;
  removeEventListener('message',start);
  const port = e.ports[0];
  async function send(body) {
    const r = await fetch('/', {method:'POST', headers:{'Content-Type':'application/json','X-Snap':'${nonce}'},body:JSON.stringify(body),cache:'no-store'});
    return r.json();
  }
  try {
    const s = await send({code:e.data});
    if (!s.key) return port.postMessage({error:'Code missing, invalid or expired. Ask your agent for a new code.'});
    let done=false, answer;
    port.postMessage({client:s.client,until:s.until});
    port.onmessage = ({data}) => {
      if (data.close) {done=true; void send({key:s.key,close:true});}
      else answer=data;
    };
    addEventListener('pagehide',()=>navigator.sendBeacon('/',new Blob([JSON.stringify({key:s.key,close:true})],{type:'application/json'})));
    let previous;
    while(!done){
      const outgoing=answer;
      answer=undefined;
      const r=await send({key:s.key,answer:outgoing});
      if(r.closed) break;
      if(r.request && r.request.id!==previous){previous=r.request.id;answer=undefined;port.postMessage(r.request);}
      await new Promise(f=>setTimeout(f,500));
    }
  } catch {}
  port.postMessage({error:'Connection ended. Pair again to continue.'});
});
</script>`;
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'nonce-" + nonce + "'; connect-src 'self'; frame-ancestors " + origin,
  );
  const reject = () => {
    res.writeHead(403);
    res.end();
  };
  if (req.headers.host !== host || req.url !== "/") return reject();
  if (req.method === "GET") {
    res.setHeader("Content-Type", "text/html");
    return res.end(frame);
  }
  if (
    req.method !== "POST" ||
    req.headers.origin !== "http://" + host ||
    req.headers["content-type"] !== "application/json"
  )
    return reject();
  try {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) return reject();
    }
    const data = JSON.parse(body);
    expire();
    const reply = (value) => res.end(JSON.stringify(value));
    if (session && data.key === session.key && data.close) {
      close();
      return reply({ closed: true });
    }
    if (req.headers["x-snap"] !== nonce) return reject();
    if (
      data.code &&
      !session &&
      pairing &&
      pairing.until > Date.now() &&
      ++pairing.attempts <= 4 &&
      data.code === pairing.code
    ) {
      pairing = undefined;
      session = { key: token(), client, until: Date.now() + 900000, last: Date.now() };
      return reply(session);
    }
    if (!session || data.key !== session.key) return reply({ closed: true });
    session.last = Date.now();
    if (pending && pending.request.id === data.answer?.id) finish(String(data.answer.text), !!data.answer.error);
    reply({ request: pending?.request });
  } catch {
    reject();
  }
});
server.on("error", () => {
  console.error("SNAP local bridge unavailable. Close any other SNAP MCP client.");
  process.exit(1);
});
server.listen(47831, "127.0.0.1");
const lines = createInterface({ input: process.stdin });
lines.on("close", () => process.exit(0));
lines.on("line", async (line) => {
  let req;
  const write = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req?.id ?? null, ...body }) + "\n");
  try {
    req = JSON.parse(line);
    if (req.id === undefined) return;
    const p = req.params || {};
    switch (req.method) {
      case "initialize":
        client =
          String(p.clientInfo?.name || "MCP client")
            .replace(/[^a-zA-Z0-9 ._-]/g, "")
            .slice(0, 48) || "MCP client";
        return write({
          result: {
            protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(p.protocolVersion)
              ? p.protocolVersion
              : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "snap-wallet", version: "0.1.0" },
          },
        });
      case "ping":
        return write({ result: {} });
      case "tools/list":
        return write({ result: { tools: listTools(full) } });
      case "tools/call":
        return write({ result: await call(p.name, p.arguments) });
      default:
        return write({ error: { code: -32601, message: "Method not found" } });
    }
  } catch (e) {
    write({ error: { code: -32602, message: e.message } });
  }
});
