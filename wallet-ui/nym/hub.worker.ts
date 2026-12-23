// One Nym tunnel for every tab of this site: a SharedWorker (started by nym/hubOpener.ts) that runs the tunnel's keeper
// (nym/hostCore.ts) with its Nym clients in this worker's own thread (nym/smolmix.ts inThreadClient). Each tab talks
// to it over its port (nym/relay.ts). The worker lives while any tab of the site is open, so a reload or a new tab
// finds the tunnel already connected. Its fetches go only where the Nym client goes (the Nym directory, the entry
// gateway); every request through the tunnel comes from a page, already routed and classified there.
import { createTunnelHost, type HostConfig, type HostMemory } from "./hostCore";
import { createRelay, type PortLike } from "./relay";
import { claimIdentity, forgetIdentity, inThreadClient, loadFactory, type BaseSetup } from "./smolmix";

declare const self: { onconnect: ((ev: { ports: readonly PortLike[] }) => void) | null; name?: string };

/**
 * With no tab of the site left (every page said bye), the keeper stops after this long: its Nym clients close, and no
 * keepalive or retry goes out while the site is closed. Long enough that a reload, or reopening the site soon after,
 * still finds the tunnel connected (the browser may end the worker sooner by itself).
 */
const IDLE_STOP_MS = 120_000;

/** The setup options every client gets; the page sends the same (nym/tunnel.ts SETUP_OPTIONS) in its hello. */
let base: BaseSetup = {};
let idleTimer: ReturnType<typeof setTimeout> | undefined;

const relay = createRelay(
  ({ memory, config }: { memory: HostMemory; config: HostConfig & { setup?: BaseSetup; debug?: boolean } }) => {
    base = config.setup ?? {};
    const debug = !!config.debug;
    const host = createTunnelHost(
      {
        createClient: async () => inThreadClient(await loadFactory(), base, debug),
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
  },
  true,
  {
    onClients(n) {
      clearTimeout(idleTimer);
      idleTimer = n === 0 ? setTimeout(() => relay.clients() === 0 && relay.drop(), IDLE_STOP_MS) : undefined;
    },
  },
);

self.onconnect = (ev) => {
  const port = ev.ports[0];
  if (port) relay.connect(port);
};
