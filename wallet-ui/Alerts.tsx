"use client";
// Alerts on Home: positions near liquidation (from the core's portfolio.alerts()) and what liquidation protection
// did. Each account's alerts switch, in its settings on Profile, decides whether its positions show here. Nothing
// shows while there is nothing to say.
import { X } from "lucide-react";
import { useEffect } from "react";

import { dismissAlert, requestAlertPermission, startProtection, useProtection } from "./protection";
import TxLink from "./TxLink";

const when = (ms: number) => {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
};

export default function Alerts() {
  // Starts the watcher too, in case it isn't already running; it runs once however many start it.
  useEffect(() => startProtection(), []);
  const { alerts, permission } = useProtection();
  if (!alerts.length) return null;
  return (
    <section className="dkCard alCard" aria-label="Alerts">
      <div className="alHead">
        <span className="dkLabel">Alerts</span>
        {permission === "default" && (
          <button className="key sm alNotify" onClick={() => void requestAlertPermission()}>
            Notify me in this browser
          </button>
        )}
      </div>
      <ul className="alList">
        {alerts.map((a) => (
          <li key={a.id} className={`alItem ${a.level}`}>
            <span className="alDot" aria-hidden />
            <span className="alText">
              <span>{a.message}</span>
              <small>
                {when(a.at)}
                <TxLink hash={a.hash} before=" · " />
              </small>
            </span>
            <button className="key icon sm alDismiss" aria-label="Dismiss alert" title="Dismiss" onClick={() => dismissAlert(a.id)}>
              <X size={16} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
