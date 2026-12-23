// Starts (or joins) the SharedWorker that holds the one Nym tunnel for every tab of this site (nym/hub.worker.ts). The
// bundler builds the worker from this `new URL(…, import.meta.url)`; the same URL and name in every tab of the same
// deployment reach the same worker. The extension's build replaces this file with hubOpener.none.ts (apps/ext
// wxt.config.ts): its side panel keeps its own tunnel, and the hub's bundle would only add weight to the package.
export const HUB_NAME = "snap-nym";

/**
 * The hub's port, or undefined where SharedWorker is missing. Throws if the browser refuses to start it.
 * `extendedLifetime` (Chrome 148 keeps such a worker running for a while after its last tab is gone; measured: still
 * there after 70 s with no tab) lets even the only tab's reload find the tunnel connected. Browsers that don't know the
 * option ignore it, and the hub then ends with the last tab.
 */
export function openHub(): { port: MessagePort; worker: SharedWorker } | undefined {
  if (typeof SharedWorker !== "function") return undefined;
  const options = { name: HUB_NAME, extendedLifetime: true } as WorkerOptions;
  const worker = new SharedWorker(new URL("./hub.worker.ts", import.meta.url), options);
  return { port: worker.port, worker };
}
