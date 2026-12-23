// The background service worker. Clicking the toolbar icon opens the wallet in the browser's side panel, full height
// beside the page, instead of a popup.
//
// It also relays website requests (window.ethereum, see wallet-ui/connect/protocol.ts) between each tab's content
// script and the side panel, where the keys and the Nym tunnel live. A site's requests name its account, so the
// panel sends them on the account route: through Nym in Balanced and Maximum (wallet-ui/nym, utils/src/routing.ts),
// direct only in Fast. It answers the chain id and eth_accounts itself;
// everything else goes to the side panel, which is connected only while the wallet is open and unlocked. While it
// isn't, reads fail at once and requests the user must answer wait for it a little while, with a badge on the icon.
import {
  CHAIN_ID_HEX,
  ERR,
  INTERACTIVE,
  NET_VERSION,
  PAGE_PORT,
  PANEL_PORT,
  WALLET_CLOSED,
  WRONG_CHAIN,
  type PageReply,
  type PageRequest,
  type PanelInbound,
  type PanelOutbound,
} from '../../../wallet-ui/connect/protocol';

/** How long a connect or signing request waits for the wallet to be opened and unlocked. */
const WAIT_FOR_PANEL_MS = 120_000;
/**
 * Requests one website may have open at once (waiting for the panel or with it), over all its tabs. Every read goes
 * through the wallet's one Nym tunnel (outside Fast): without a cap a page could queue thousands and starve the
 * wallet's own account requests.
 */
const MAX_OPEN_PER_SITE = 32;
/** Of those, requests waiting for the wallet to open (the request sheet takes 5 per site at a time anyway). */
const MAX_WAITING_PER_SITE = 5;
/** A request's params, as JSON: a site can't hand the panel a message too big to show. */
const MAX_PARAMS_CHARS = 1_000_000;
/** Origin → sub-wallet address, as the side panel last said; in storage.session (memory only, gone with the browser). */
const CONNECTIONS_KEY = 'snap-dapp-connections';

type Port = Browser.runtime.Port;
interface Page {
  port: Port;
  origin: string;
  tabId?: number;
  /** The accounts this page last heard of (JSON), to send accountsChanged only on a change. */
  accounts: string;
}

export default defineBackground(() => {
  void browser.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true });

  const pages = new Set<Page>();
  /** Open side panels (one per window), newest last. */
  const panels: Port[] = [];
  let connected: Record<string, string> = {};
  const loaded = browser.storage.session
    .get(CONNECTIONS_KEY)
    .then((r) => {
      connected = (r[CONNECTIONS_KEY] as Record<string, string> | undefined) ?? {};
    })
    .catch(() => {});
  let seq = 0;
  /** Requests handed to a side panel, by the id the panel knows them by. */
  const forwarded = new Map<string, { page: Page; id: string; panel: Port }>();
  /** Requests waiting for the side panel to open. */
  const waiting: { page: Page; request: PageRequest; timer: ReturnType<typeof setTimeout> }[] = [];

  const accountsOf = (origin: string) => (connected[origin] ? [connected[origin]] : []);
  const post = (port: Port, message: PageReply | PanelInbound) => {
    try {
      port.postMessage(message);
    } catch {
      // The tab or panel went away meanwhile; its disconnect handler cleans up.
    }
  };
  const reply = (page: Page, id: string, result: unknown) => post(page.port, { id, result });
  const fail = (page: Page, id: string, code: number, message: string) => post(page.port, { id, error: { code, message } });

  // A service worker stops after 30 s without events; an extension API call keeps it up while requests are open.
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  function tick() {
    const busy = waiting.length > 0 || forwarded.size > 0;
    if (busy && !keepAlive) keepAlive = setInterval(() => void browser.runtime.getPlatformInfo(), 20_000);
    if (!busy && keepAlive) {
      clearInterval(keepAlive);
      keepAlive = undefined;
    }
    void browser.action.setBadgeText({ text: waiting.length ? String(waiting.length) : '' });
  }
  void browser.action.setBadgeBackgroundColor({ color: '#8b306f' });

  function forward(page: Page, request: PageRequest, panel: Port) {
    const key = String(++seq);
    forwarded.set(key, { page, id: request.id, panel });
    post(panel, { type: 'request', id: key, origin: page.origin, method: request.method, params: request.params });
    tick();
  }

  async function handle(page: Page, request: PageRequest) {
    await loaded;
    const { id, method, params } = request;
    switch (method) {
      case 'eth_chainId':
        return reply(page, id, CHAIN_ID_HEX);
      case 'net_version':
        return reply(page, id, NET_VERSION);
      case 'eth_accounts':
        return reply(page, id, accountsOf(page.origin));
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain': {
        const chainId = (params[0] as { chainId?: unknown } | undefined)?.chainId;
        if (Number(chainId) === Number(CHAIN_ID_HEX)) return reply(page, id, null);
        return fail(page, id, method === 'wallet_switchEthereumChain' ? ERR.unknownChain : ERR.unsupported, WRONG_CHAIN);
      }
      case 'eth_requestAccounts':
        // Already connected: no need to ask, or even to have the wallet open.
        if (connected[page.origin]) return reply(page, id, accountsOf(page.origin));
    }
    let size = 0;
    try {
      size = JSON.stringify(params).length;
    } catch {}
    if (size > MAX_PARAMS_CHARS) return fail(page, id, ERR.invalidParams, 'This request is too large for Snap Wallet.');
    const waitingHere = waiting.filter((w) => w.page.origin === page.origin).length;
    let open = waitingHere;
    for (const f of forwarded.values()) if (f.page.origin === page.origin) open++;
    if (open >= MAX_OPEN_PER_SITE) return fail(page, id, ERR.limit, 'This site has too many requests open in Snap Wallet. Try again in a moment.');
    const panel = panels.at(-1);
    if (panel) return forward(page, request, panel);
    if (!INTERACTIVE.has(method)) return fail(page, id, ERR.unauthorized, WALLET_CLOSED);
    if (waitingHere >= MAX_WAITING_PER_SITE) return fail(page, id, ERR.pending, 'This site already has requests waiting for Snap Wallet. Open it and answer those first.');
    const entry = {
      page,
      request,
      timer: setTimeout(() => {
        const i = waiting.indexOf(entry);
        if (i >= 0) waiting.splice(i, 1);
        tick();
        fail(page, id, ERR.unauthorized, WALLET_CLOSED);
      }, WAIT_FOR_PANEL_MS),
    };
    waiting.push(entry);
    tick();
    // Chrome opens the side panel only in answer to a click on the extension, so this usually fails: the badge
    // on the toolbar icon is what asks the user to open the wallet.
    try {
      if (page.tabId !== undefined) await browser.sidePanel?.open({ tabId: page.tabId }).catch(() => {});
    } catch {}
  }

  function setConnections(list: { origin: string; address: string }[]) {
    connected = Object.fromEntries(list.map((c) => [c.origin, c.address]));
    void browser.storage.session.set({ [CONNECTIONS_KEY]: connected }).catch(() => {});
    for (const page of pages) {
      const accounts = accountsOf(page.origin);
      if (JSON.stringify(accounts) === page.accounts) continue;
      page.accounts = JSON.stringify(accounts);
      post(page.port, { event: 'accountsChanged', data: accounts });
    }
  }

  function onPanelMessage(panel: Port, message: PanelOutbound) {
    if (message?.type === 'connections' && Array.isArray(message.list)) return setConnections(message.list);
    if (message?.type !== 'response') return;
    const entry = forwarded.get(message.id);
    if (!entry || entry.panel !== panel) return;
    forwarded.delete(message.id);
    tick();
    post(entry.page.port, message.error ? { id: entry.id, error: message.error } : { id: entry.id, result: message.result });
  }

  browser.runtime.onConnect.addListener((port) => {
    const sender = port.sender;
    if (port.name === PANEL_PORT) {
      // Only the extension's own wallet page (the side panel, or the same page opened in a tab), never a content
      // script: a content script's sender URL is the website's.
      if (sender?.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL('/'))) return port.disconnect();
      panels.push(port);
      port.onMessage.addListener((m) => onPanelMessage(port, m as PanelOutbound));
      port.onDisconnect.addListener(() => {
        panels.splice(panels.indexOf(port), 1);
        for (const [key, entry] of forwarded) {
          if (entry.panel !== port) continue;
          forwarded.delete(key);
          fail(entry.page, entry.id, ERR.disconnected, 'Snap Wallet was closed or locked before answering. Open it and try again.');
        }
        tick();
      });
      // Requests that waited for the wallet to open.
      for (const w of waiting.splice(0)) {
        clearTimeout(w.timer);
        forward(w.page, w.request, port);
      }
      tick();
      return;
    }
    if (port.name !== PAGE_PORT) return port.disconnect();
    // A content script in a website's top frame. Its origin comes from the browser, never from the page.
    const origin = sender?.origin ?? (sender?.url ? new URL(sender.url).origin : '');
    if (!sender?.tab || sender.frameId !== 0 || !/^https?:\/\//.test(origin)) return port.disconnect();
    const page: Page = { port, origin, tabId: sender.tab.id, accounts: '' };
    // A page whose port dropped (the service worker stopped while idle) missed any accountsChanged meanwhile: tell it
    // where things stand (the provider ignores it when nothing changed).
    void loaded.then(() => {
      page.accounts = JSON.stringify(accountsOf(origin));
      post(port, { event: 'accountsChanged', data: accountsOf(origin) });
    });
    pages.add(page);
    port.onMessage.addListener((m) => {
      const r = m as Partial<PageRequest>;
      if (typeof r?.id !== 'string' || typeof r.method !== 'string' || !Array.isArray(r.params)) return;
      void handle(page, { id: r.id, method: r.method, params: r.params });
    });
    port.onDisconnect.addListener(() => {
      pages.delete(page);
      // The tab closed or navigated away: drop what it asked for.
      for (const [key, entry] of forwarded) {
        if (entry.page !== page) continue;
        forwarded.delete(key);
        post(entry.panel, { type: 'cancel', id: key });
      }
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i]!.page !== page) continue;
        clearTimeout(waiting[i]!.timer);
        waiting.splice(i, 1);
      }
      tick();
    });
  });
});
