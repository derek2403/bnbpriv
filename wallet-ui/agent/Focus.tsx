"use client";
import { useChatGPT } from "./chatgpt";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  ChevronDown,
  ClipboardList,
  LockKeyhole,
  LockKeyholeOpen,
  Mic,
  Power,
  Volume2,
  VolumeX,
  Wallet,
  X,
} from "lucide-react";
import { coreMode } from "../snap";
import { validAmount, type Price } from "./market";

export type FocusControls = {
  focus: boolean;
  pinned: boolean;
  pin: (locked: boolean) => void;
  leave: () => void;
  office: () => void;
  off: () => void;
};
type Props = FocusControls & {
  pending: boolean;
  busy: string;
  watch: string;
  quote?: Price;
  last?: string;
  research: (amount: string) => Promise<string>;
  setWatch: (amount: string) => void;
};
type Voice = {
  start(): void;
  abort(): void;
  onresult: (e: { results: { transcript: string }[][] }) => void;
  onend: () => void;
  onerror: () => void;
};
const providers = { codex: "Codex", claude: "Claude Code" };
type Provider = keyof typeof providers;
type Panel = "provider" | "voice" | "";
export default function Focus({
  focus,
  pinned,
  pin,
  leave,
  office,
  off,
  pending,
  busy,
  watch,
  quote,
  last,
  research,
  setWatch,
}: Props) {
  const [provider, choose] = useState<Provider>(() => {
    try {
      return localStorage.getItem("snap-doctor") === "claude" ? "claude" : "codex";
    } catch {
      return "codex";
    }
  });
  const [panel, show] = useState<Panel>("");
  const [ready, connect] = useState(false);
  const [key, setKey] = useState("");
  const [draftKey, setDraftKey] = useState("");
  const [status, setStatus] = useState("");
  const [waiting, wait] = useState("");
  const [input, write] = useState("");
  const [reply, say] = useState("");
  const [listening, listen] = useState(false);
  const [speaking, speak] = useState(false);
  const [error, setError] = useState("");
  const recognition = useRef<Voice | null>(null);
  const speech = useRef<SpeechSynthesisUtterance | null>(null);
  const request = useRef<AbortController | null>(null);
  const local = typeof window !== "undefined" && ["localhost", "127.0.0.1"].includes(location.hostname);
  const label = providers[provider];
  const secure = typeof window !== "undefined" && (location.protocol === "https:" || local);
  const mode = coreMode() === "demo" ? "Demo" : "BNB testnet";
  const report = [
    pending ? "A request needs your review." : "No requests need your approval.",
    watch ? "Watching " + watch + " USDC every minute." : "",
    last ? "Latest update. " + last : "",
  ]
    .filter(Boolean)
    .join(" ");
  const text = pending ? "A request needs your review." : busy || waiting || reply || "How can I help?";
  function silence() {
    if (speech.current) {
      speech.current = null;
      window.speechSynthesis?.cancel();
    }
    speak(false);
  }
  function stopMic() {
    const mic = recognition.current;
    recognition.current = null;
    mic?.abort();
    listen(false);
  }
  useEffect(() => {
    const stop = () => {
      stopMic();
      silence();
    };
    document.addEventListener("visibilitychange", stop);
    if (!focus) stop();
    return () => {
      document.removeEventListener("visibilitychange", stop);
      stop();
    };
  }, [focus]);
  useEffect(() => () => request.current?.abort(), []);
  const chat = useChatGPT();
  function dismiss() {
    if (waiting && provider === "codex" && !ready) reset();
    show("");
    setDraftKey("");
  }
  async function authorize() {
    select("codex");
    show("provider");
    if (!local) {
      setStatus("ChatGPT OAuth requires SNAP and Codex running on this computer.");
      return;
    }
    const ctl = new AbortController();
    request.current = ctl;
    wait("Finish signing in with ChatGPT in your browser.");
    try {
      await chat.login(ctl.signal);
      if (!ctl.signal.aborted) {
        connect(true);
        show("");
        say("ChatGPT connected through Codex.");
      }
    } catch (e) {
      if (!ctl.signal.aborted) {
        chat.disconnect();
        setStatus(e instanceof Error ? e.message : "ChatGPT sign-in failed.");
      }
    } finally {
      if (request.current === ctl) {
        request.current = null;
        wait("");
      }
    }
  }
  function reset() {
    chat.disconnect();
    request.current?.abort();
    request.current = null;
    wait("");
    connect(false);
    setKey("");
    setDraftKey("");
    setStatus("");
    say("");
    setError("");
    silence();
    stopMic();
  }
  function select(p: Provider) {
    reset();
    choose(p);
    try {
      localStorage.setItem("snap-doctor", p);
    } catch {}
  }
  async function send(action: "status" | "login" | "ask", message = "", apiKey = key) {
    if (request.current) return;
    const ctl = new AbortController();
    request.current = ctl;
    setStatus("");
    setError("");
    wait(
      action === "login"
        ? "Finish sign-in in the provider window."
        : action === "status"
          ? "Checking " + label + "…"
          : "Thinking…",
    );
    try {
      const r = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Snap-Agent": "1" },
        body: JSON.stringify({ provider, action, message, key: apiKey, session: chat.session.current }),
        signal: ctl.signal,
        cache: "no-store",
      });
      const data = await r.json();
      if (ctl.signal.aborted) return;
      if (data.expired) {
        reset();
        show("provider");
        setStatus("Session expired. Connect ChatGPT again.");
        return;
      }
      if (data.error) {
        if (action === "ask") setError(data.error);
        else setStatus(data.error);
        return;
      }
      if (action === "ask") {
        say(data.reply);
        write("");
      } else if (data.ready) {
        connect(true);
        show("");
        say(label + " is ready.");
      } else setStatus("Sign in with " + label + " on this computer.");
    } catch {
      if (!ctl.signal.aborted) setError("Could not reach the SNAP agent service.");
    } finally {
      if (request.current === ctl) {
        request.current = null;
        wait("");
      }
    }
  }
  async function submit() {
    const message = input.trim();
    if (!message || waiting || busy) return;
    silence();
    stopMic();
    setError("");
    if (/^(report|status|briefing|update)[.!?]?$/i.test(message)) {
      say(report);
      write("");
      return;
    }
    if (/^(pause|stop)( watch| watching)?[.!?]?$/i.test(message)) {
      setWatch("");
      say("Price watch paused.");
      write("");
      return;
    }
    const cmd = /^(quote|watch)\s+\$?([\d.]+)(?:\s*usdc)?(?:\s+(?:to|for)\s+bnb)?[!?]?$/i.exec(message);
    if (cmd) {
      if (!validAmount(cmd[2])) {
        setError("Choose an amount above 0 and up to 20 USDC.");
        return;
      }
      try {
        const result = await research(cmd[2]);
        if (cmd[1].toLowerCase() === "watch") setWatch(cmd[2]);
        say(result);
        write("");
      } catch {
        setError("Quote unavailable. Try again in a moment.");
      }
      return;
    }
    if (!ready) {
      show("provider");
      return;
    }
    if (/\b(sk-|0x[a-f0-9]{40,}|[a-f0-9]{64}\b)/i.test(message)) {
      setError("Remove credentials or addresses before sending.");
      return;
    }
    await send("ask", message);
  }
  function read() {
    if (speaking) {
      silence();
      return;
    }
    if (!window.speechSynthesis) {
      setError("Reading aloud is unavailable here.");
      return;
    }
    const localVoices = window.speechSynthesis.getVoices().filter((v) => v.localService);
    const voice = localVoices.find((v) => v.lang.startsWith("en")) ?? localVoices[0];
    if (!voice) {
      setError("No local speech voice is available. Try again after voices load.");
      return;
    }
    stopMic();
    setError("");
    const speechText = new SpeechSynthesisUtterance(reply && !pending ? reply : report);
    speechText.voice = voice;
    speech.current = speechText;
    speechText.onend = speechText.onerror = () => {
      if (speech.current === speechText) {
        speech.current = null;
        speak(false);
      }
    };
    speak(true);
    window.speechSynthesis.speak(speechText);
  }
  function record() {
    show("");
    silence();
    setError("");
    const api = window as unknown as { SpeechRecognition?: new () => Voice; webkitSpeechRecognition?: new () => Voice };
    const Speech = api.SpeechRecognition ?? api.webkitSpeechRecognition;
    if (!Speech) {
      setError("Voice input is unavailable here. Use the text field.");
      return;
    }
    try {
      const mic = new Speech();
      recognition.current = mic;
      mic.onresult = (e) => {
        if (recognition.current === mic) write(e.results[0][0].transcript.slice(0, 1000));
      };
      mic.onend = () => {
        if (recognition.current === mic) {
          listen(false);
          recognition.current = null;
        }
      };
      mic.onerror = () => {
        if (recognition.current === mic) setError("Couldn’t hear you. Check microphone access or type instead.");
      };
      mic.start();
      listen(true);
    } catch {
      stopMic();
      setError("Microphone unavailable.");
    }
  }
  useEffect(() => {
    if (!focus) {
      show("");
      setDraftKey("");
    }
  }, [focus]);
  if (!focus) return null;
  return (
    <div className="dr">
      <div className="drTop">
        <div className="drProvider">
          <button
            onClick={() => {
              stopMic();
              silence();
              if (provider === "codex" && !ready) void authorize();
              else show("provider");
            }}
          >
            <i className={ready ? "online" : ""} />
            {key && provider === "claude" ? "Claude API" : label}
          </button>
          <button
            aria-label="Choose agent"
            onClick={() => {
              stopMic();
              silence();
              show("provider");
            }}
          >
            <ChevronDown size={16} />
          </button>
        </div>
        <button aria-label={pinned ? "Unlock view" : "Lock view"} aria-pressed={pinned} onClick={() => pin(!pinned)}>
          {pinned ? <LockKeyhole size={19} /> : <LockKeyholeOpen size={19} />}
          {pinned ? "Locked" : "Lock"}
        </button>
        <button className="drOff" role="switch" aria-label="Agent Mode" aria-checked="true" onClick={off}>
          <Power size={18} />
          Off
        </button>
      </div>
      <div className="drBody">
        <div className={"drHalo" + (speaking || listening || waiting ? " awake" : "")}>
          <img src="/snap-logo.png" width="92" height="92" alt="" />
        </div>
        <div className="drByline">
          Dr. SNAP <span>·</span> {mode}
        </div>
        <h1 aria-live="polite" className={text.length > 60 ? "drLong" : ""}>
          {listening ? "Listening…" : text}
        </h1>
        {pending ? (
          <button
            className="drMain"
            onClick={() => {
              pin(false);
              office();
            }}
          >
            Review in office
          </button>
        ) : pinned ? (
          <p>View locked · Unlock to return to your wallet.</p>
        ) : (
          <p>
            {watch
              ? "Watching " +
                watch +
                " USDC" +
                (quote?.amount === watch ? " · " + Number(quote.output).toPrecision(5) + " BNB" : "")
              : ready
                ? "Your provider receives each question. Keep secrets private."
                : "Try “quote 5 USDC” or choose your agent above."}
          </p>
        )}
        {error && !panel && <p role="alert">{error}</p>}
      </div>
      <div className="drBottom">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            value={input}
            onChange={(e) => write(e.target.value)}
            placeholder="Ask Dr. SNAP"
            aria-label="Ask Dr. SNAP"
            maxLength={1000}
            autoComplete="off"
          />
          <button aria-label="Send" disabled={!input.trim() || !!waiting || !!busy}>
            <ArrowUp size={22} />
          </button>
        </form>
        <div className="drActions">
          <button disabled={pinned} onClick={leave}>
            <span>
              <Wallet />
            </span>
            Wallet
          </button>
          <button
            onClick={() => {
              if (listening) stopMic();
              else show("voice");
            }}
            aria-pressed={listening}
          >
            <span>
              <Mic />
            </span>
            {listening ? "Stop" : "Speak"}
          </button>
          <button
            onClick={() => {
              if (!reply) say(report);
              read();
            }}
            aria-pressed={speaking}
          >
            <span>{speaking ? <VolumeX /> : <Volume2 />}</span>
            {speaking ? "Stop" : "Listen"}
          </button>
          <button disabled={pinned} onClick={office}>
            <span>
              <ClipboardList />
            </span>
            Office
          </button>
        </div>
        <button
          className="drReport"
          onClick={() => {
            silence();
            say(report);
            setError("");
          }}
        >
          My report
        </button>
      </div>
      {panel && (
        <dialog
          className="drDialog"
          ref={(el) => {
            if (el && !el.open) el.showModal();
          }}
          onCancel={dismiss}
        >
          <button className="drClose" aria-label="Close" onClick={dismiss}>
            <X size={20} />
          </button>
          {panel === "voice" ? (
            <>
              <h2>Speak to Dr. SNAP</h2>
              <p>
                Your browser may use an online speech service. Avoid secrets and financial details. Review the
                transcript before sending.
              </p>
              <button className="drMain" onClick={record}>
                Start microphone
              </button>
            </>
          ) : (
            <>
              <h2>Choose your agent</h2>
              <div className="drChoices">
                {(["codex", "claude"] as const).map((p) => (
                  <button
                    key={p}
                    aria-pressed={provider === p}
                    disabled={p === "codex" && !!waiting}
                    onClick={() => (p === "codex" ? void authorize() : select(p))}
                  >
                    <Bot size={20} />
                    {providers[p]}
                  </button>
                ))}
              </div>
              {ready ? (
                <>
                  <p>
                    {key ? "API access selected" : "Local client connected"}. Disconnecting here leaves your provider
                    account signed in.
                  </p>
                  <button className="drMain" onClick={reset}>
                    Disconnect
                  </button>
                </>
              ) : (
                <>
                  {provider === "codex" && local && (
                    <>
                      <p>Connect your ChatGPT account through Codex. Your wallet keys stay in SNAP.</p>
                      {chat.authUrl && (
                        <p>
                          <a href={chat.authUrl} target="_blank" rel="noopener noreferrer">
                            Continue to ChatGPT
                          </a>
                        </p>
                      )}
                      {waiting ? (
                        <button className="drLogin" onClick={reset}>
                          Cancel sign-in
                        </button>
                      ) : (
                        <button className="drMain" onClick={() => void authorize()}>
                          Connect with ChatGPT
                        </button>
                      )}
                    </>
                  )}
                  {local && provider === "claude" && (
                    <>
                      <p>
                        Use the installed {label} client on this computer. Your provider handles sign-in. Usage may be
                        billed to your account.
                      </p>
                      <button className="drMain" disabled={!!waiting} onClick={() => void send("status")}>
                        Use {label}
                      </button>
                      <button className="drLogin" disabled={!!waiting} onClick={() => void send("login")}>
                        Sign in with {label}
                      </button>
                    </>
                  )}
                  <details open={!local}>
                    <summary>Use {provider === "codex" ? "OpenAI" : "Anthropic"} API access</summary>
                    <p>
                      {provider === "claude" ? "Uses the Claude model API instead of the desktop client. " : ""}Each
                      question sends your API key and message through this SNAP server to the provider. Only use a
                      trusted server. API billing applies. The key stays in tab memory until disconnected.
                    </p>
                    {!secure && <p role="alert">HTTPS is required for remote API access.</p>}
                    <input
                      disabled={!secure}
                      type="password"
                      autoComplete="off"
                      aria-label="Provider API key"
                      placeholder="API key"
                      value={draftKey}
                      onChange={(e) => setDraftKey(e.target.value)}
                    />
                    <button
                      className="drMain"
                      disabled={!secure || !/^sk-[a-zA-Z0-9_-]+$/.test(draftKey) || !!waiting}
                      onClick={() => {
                        setKey(draftKey);
                        setDraftKey("");
                        connect(true);
                        show("");
                        say("API key set. Send a question to verify access.");
                      }}
                    >
                      Use for this session
                    </button>
                  </details>
                </>
              )}
              <p role="status">{waiting || status || error}</p>
            </>
          )}
        </dialog>
      )}
    </div>
  );
}
