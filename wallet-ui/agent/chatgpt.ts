import { useEffect, useRef, useState } from "react";

export function useChatGPT() {
  const session = useRef("");
  const popup = useRef<Window | null>(null);
  const [authUrl, setAuthUrl] = useState("");
  function revoke() {
    const handle = session.current;
    session.current = "";
    if (handle)
      void fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Snap-Agent": "1" },
        body: JSON.stringify({ provider: "codex", action: "disconnect", session: handle }),
        keepalive: true,
      }).catch(() => {});
    if (popup.current && !popup.current.closed) popup.current.close();
    popup.current = null;
  }
  useEffect(() => {
    window.addEventListener("pagehide", revoke);
    return () => {
      window.removeEventListener("pagehide", revoke);
      revoke();
    };
  }, []);
  async function login(signal: AbortSignal) {
    const tab = window.open("about:blank", "_blank");
    if (tab) {
      tab.opener = null;
      tab.document.title = "Connecting to ChatGPT";
      tab.document.body.textContent = "Opening secure ChatGPT sign-in...";
    }
    popup.current = tab;
    async function post(action: string) {
      const response = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Snap-Agent": "1" },
        body: JSON.stringify({ provider: "codex", action, session: session.current }),
        signal,
        cache: "no-store",
      });
      const data = await response.json();
      signal.throwIfAborted();
      if (!response.ok || data.error) throw Error(data.error || "ChatGPT sign-in unavailable.");
      return data;
    }
    const start = await post("login");
    if (!start.session || !["https://auth.openai.com", "https://chatgpt.com"].includes(new URL(start.url).origin))
      throw Error("Invalid sign-in link.");
    session.current = start.session;
    if (tab && !tab.closed) tab.location.replace(start.url);
    else setAuthUrl(start.url);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      signal.throwIfAborted();
      const result = await post("status");
      if (result.expired) throw Error("Sign-in cancelled or expired. Try again.");
      if (result.ready === true) {
        popup.current = null;
        setAuthUrl("");
        return;
      }
    }
  }
  return {
    session,
    authUrl,
    login,
    disconnect: () => {
      revoke();
      setAuthUrl("");
    },
  };
}
