import { useEffect, useRef, useState } from "react";
import { Cable, Copy, Unplug } from "lucide-react";
import { validRequest, type Request } from "./market";

const bridge = "http://127.0.0.1:47831";
type Props = {
  handle: (request: Request, signal: AbortSignal) => Promise<string>;
  reset: () => void;
};
export default function Connect({ handle, reset }: Props) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [attempt, setAttempt] = useState("");
  const [message, setMessage] = useState("");
  const [client, setClient] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const callbacks = useRef({ handle, reset });
  useEffect(() => {
    callbacks.current = { handle, reset };
  });
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { port1, port2 } = new MessageChannel();
    function disconnect(reason: string) {
      setAttempt("");
      setClient("");
      setMessage(reason);
      setOpen(true);
    }
    let expiration = 0;
    let timeout = window.setTimeout(
      () => disconnect("Bridge unavailable. Start the local server in your client and try again."),
      8000,
    );
    port1.onmessage = async ({ data }) => {
      if (signal.aborted) return;
      if (data?.error) return disconnect(String(data.error));
      if (!expiration && data?.client && Number.isFinite(data.until)) {
        expiration = Math.min(data.until, Date.now() + 900000);
        clearTimeout(timeout);
        timeout = window.setTimeout(() => disconnect("Session expired. Pair again."), expiration - Date.now());
        setClient(String(data.client).slice(0, 48));
        setMessage("Until " + new Date(expiration).toLocaleTimeString());
        setOpen(false);
        return;
      }
      if (!expiration || expiration <= Date.now() || !validRequest(data)) return;
      try {
        const text = await callbacks.current.handle(data, signal);
        if (!signal.aborted && Date.now() < expiration) port1.postMessage({ id: data.id, text });
      } catch {
        if (!signal.aborted)
          port1.postMessage({ id: data.id, error: true, text: "Request declined or unavailable. Check the wallet." });
      }
    };
    const el = frame.current!;
    const loaded = () => el.contentWindow?.postMessage(attempt, bridge, [port2]);
    el.addEventListener("load", loaded, { once: true });
    el.src = bridge;
    return () => {
      clearTimeout(timeout);
      controller.abort();
      el.removeEventListener("load", loaded);
      port1.postMessage({ close: true });
      port1.close();
      callbacks.current.reset();
    };
  }, [attempt]);

  const config = JSON.stringify(
    {
      servers: {
        snap: {
          type: "stdio",
          command: "node",
          args: ["${workspaceFolder}/wallet-ui/agent/snap-mcp.mjs"],
          env: { SNAP_ORIGIN: location.origin },
        },
      },
    },
    null,
    2,
  );
  return (
    <div className="aoConnect">
      {attempt && <iframe hidden title="Local SNAP connector" sandbox="allow-scripts allow-same-origin" ref={frame} />}
      {client ? (
        <>
          <span>
            <b>{client}</b> · {message}
          </span>
          <button
            onClick={() => {
              setClient("");
              setAttempt("");
              setMessage("");
            }}
          >
            <Unplug size={16} />
            Disconnect
          </button>
        </>
      ) : (
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          <Cable size={17} />
          {open ? "Hide setup" : "Connect my agent"}
        </button>
      )}
      {open && !client && (
        <section>
          <h3>Pair a local agent</h3>
          <p>
            Open this repository in VS Code and start SNAP in <code>.vscode/mcp.json</code>. For a different port, use
            the configuration below. Other stdio clients can run <code>node wallet-ui/agent/snap-mcp.mjs</code> from the
            repo root with SNAP_ORIGIN set to this site's origin.
          </p>
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(config);
                setMessage("Copied VS Code configuration.");
              } catch {
                setMessage("Open the configuration below to copy it manually.");
              }
            }}
          >
            <Copy size={15} />
            Copy VS Code setup
          </button>
          <details>
            <summary>View configuration</summary>
            <pre>{config}</pre>
          </details>
          <p>
            Start the server and ask your agent to pair SNAP using <code>snap_call</code> with{" "}
            <code>begin_pairing</code>. Only use a code from a client you trust on this computer.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (/^\d{8}$/.test(code)) {
                setAttempt(code);
                setCode("");
                setMessage("Connecting…");
              }
            }}
          >
            <input
              required
              aria-label="Pairing code"
              placeholder="8-digit code"
              inputMode="numeric"
              maxLength={8}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <button className="aoPrimary" disabled={!!attempt || !/^\d{8}$/.test(code)}>
              Allow for 15 min
            </button>
          </form>
          <p>
            Public quotes, swap proposals, proposal status and pausing the watch. Each funds or memory request needs
            permission. Signatures always stay in SNAP. The client name is self-reported.
          </p>
          {message && <p role="status">{message}</p>}
        </section>
      )}
    </div>
  );
}
