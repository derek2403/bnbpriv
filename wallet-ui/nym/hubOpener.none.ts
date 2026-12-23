// The extension's stand-in for hubOpener.ts (aliased in apps/ext/wxt.config.ts): no shared hub, so the side panel runs
// its own tunnel in the page (nym/hostClient.ts).
export const HUB_NAME = "snap-nym";

export function openHub(): { port: MessagePort; worker: SharedWorker } | undefined {
  return undefined;
}
