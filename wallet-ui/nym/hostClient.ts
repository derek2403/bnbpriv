// The page's way to the tunnel's keeper (nym/hostCore.ts). Where the browser has SharedWorker (desktop browsers, and
// Safari since 16), every tab of the site shares one keeper and so one Nym tunnel (nym/hub.worker.ts): a reload while
// another tab is open, or a second tab, finds it connected. Elsewhere (no SharedWorker, a hub that doesn't answer, the
// extension's side panel) the page runs its own keeper, with each Nym client in its own dedicated Web Worker
// (nym/smolmix.ts workerClient). Either way the page talks to it over a port with the same messages (nym/relay.ts).
import { createTunnelHost, type HostMemory } from "./hostCore";
import { openHub } from "./hubOpener";
import { canShare, createPortClient, createRelay, type HelloConfig, type PortClient, type PortClientEvents } from "./relay";
import { claimIdentity, forgetIdentity, workerClient, type BaseSetup } from "./smolmix";

export { canShare };

export type HostKind = "shared" | "page";

/** How long a SharedWorker hub gets to answer the page's hello before the page runs its own keeper. */
export const HUB_WELCOME_MS = 10_000;
/**
 * A SharedWorker that dies (its process killed) says nothing to its tabs: each tab pings it this often, and treats it
 * as gone once a ping has gone unanswered for HUB_LOST_MS (nym/relay.ts createPortClient). The tab then opens the
 * tunnel again (a fresh hub, or its own), sending its cut-off reads once more there (nym/tunnel.ts).
 */
export const HUB_PING_MS = 10_000;
export const HUB_LOST_MS = 40_000;

function defaultEnv() {
  let forcePage = false;
  try {
    // A test switch: "page" runs this page's own tunnel even where the site could share one.
    forcePage = localStorage.getItem("snap-nym-host") === "page";
  } catch {}
  return { SharedWorker: (globalThis as { SharedWorker?: unknown }).SharedWorker, protocol: globalThis.location?.protocol, forcePage };
}

export interface OpenedHost {
  kind: HostKind;
  client: PortClient;
}

/** A keeper in this page, on the other end of a MessageChannel. */
export function pageHost(hello: { memory: HostMemory; config: HelloConfig }, on: PortClientEvents): PortClient {
  const setup = (hello.config.setup ?? {}) as BaseSetup;
  const debug = !!hello.config.debug;
  const relay = createRelay(({ memory, config }) => {
    const host = createTunnelHost(
      {
        createClient: () => workerClient(setup, debug),
        newId: () => `snap-nym-${crypto.randomUUID().slice(0, 8)}`,
        claim: claimIdentity,
        forget: forgetIdentity,
        onState: (s) => relay.state(s),
        onMemory: (m) => relay.memory(m),
        onOwnRequest: (e) => relay.own(e),
      },
      config,
    );
    host.setMemory(memory);
    return host;
  }, false);
  const { port1, port2 } = new MessageChannel();
  relay.connect(port2);
  return createPortClient(port1, hello, on);
}

/**
 * Connects to the site's shared keeper if it can, else starts one in this page. Resolves once the keeper has answered.
 */
export async function openTunnelHost(hello: { memory: HostMemory; config: HelloConfig }, on: PortClientEvents, env = defaultEnv()): Promise<OpenedHost> {
  if (canShare(env)) {
    try {
      const hub = openHub();
      if (hub) {
        let failed!: (e: unknown) => void;
        const refused = new Promise<never>((_, reject) => (failed = reject));
        refused.catch(() => {});
        hub.worker.addEventListener("error", (e) => failed(new Error(`The shared Nym tunnel didn't start: ${(e as ErrorEvent).message ?? "error"}`)));
        // Its events count only once it has answered in time (a late hub is ignored: this page runs its own then).
        let live = true;
        const gated: PortClientEvents = {
          state: (st, n) => live && on.state?.(st, n),
          memory: (m) => live && on.memory?.(m),
          own: (e) => live && on.own?.(e),
          lost: () => live && on.lost?.(),
        };
        const client = createPortClient(hub.port, hello, gated, { heartbeatMs: HUB_PING_MS, lostMs: HUB_LOST_MS });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("The shared Nym tunnel didn't answer.")), HUB_WELCOME_MS)));
        try {
          await Promise.race([client.welcome, refused, late]).catch((e: unknown) => {
            live = false;
            client.bye();
            throw e;
          });
          addEventListener("pagehide", (ev) => {
            // Leaving for good (not into the back/forward cache): its waiting requests are dropped there.
            if (!(ev as PageTransitionEvent).persisted) client.bye();
          });
          return { kind: "shared", client };
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (e) {
      console.warn("[nym] running this tab's own tunnel:", e instanceof Error ? e.message : e);
    }
  }
  const client = pageHost(hello, on);
  await client.welcome;
  return { kind: "page", client };
}
