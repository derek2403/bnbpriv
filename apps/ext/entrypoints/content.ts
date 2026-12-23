// Runs in every website's top frame, in the extension's isolated world: carries the page's window.ethereum requests
// (inpage.content.ts) to the background service worker and its answers and events back. It reads nothing from the
// page and adds nothing to it.
import { WALLET_NAME } from '../../../wallet-ui/connect/identity';
import { CONNECTIONS_CHANGED, ERR, PAGE_PORT, TO_PAGE, TO_WALLET, type PageReply } from '../../../wallet-ui/connect/protocol';

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  runAt: 'document_start',
  // WXT would otherwise post a 'content script started' message the page can read.
  noScriptStartedPostMessage: true,
  main() {
    let port: Browser.runtime.Port | undefined;
    /** This page has talked to the wallet: only then does it need to hear about its accounts. */
    let used = false;
    const open = new Set<string>();
    const toPage = (message: PageReply) => window.postMessage({ channel: TO_PAGE, ...message }, location.origin);

    function connect(): Browser.runtime.Port {
      const p = browser.runtime.connect({ name: PAGE_PORT });
      p.onMessage.addListener((m) => {
        const message = m as PageReply;
        if ('id' in message) open.delete(message.id);
        toPage(message);
      });
      p.onDisconnect.addListener(() => {
        // Mark a refused connection as handled (the background was restarting); the page gets an error below.
        void browser.runtime.lastError;
        port = undefined;
        // The service worker restarted (or the extension was updated): requests in flight have no answer coming.
        for (const id of open) toPage({ id, error: { code: ERR.disconnected, message: `${WALLET_NAME} restarted. Try again.` } });
        open.clear();
      });
      return p;
    }

    // The port drops when Chrome stops the idle background. Connecting again brings the page's accounts as they are now.
    browser.runtime.onMessage.addListener((message) => {
      if (message !== CONNECTIONS_CHANGED || !used || port) return;
      try {
        port = connect();
      } catch {
        // The extension was reloaded or removed: this page's script is orphaned.
      }
    });

    window.addEventListener('message', (e: MessageEvent) => {
      if (e.source !== window || e.data?.channel !== TO_WALLET) return;
      const { id, method, params } = e.data as { id?: unknown; method?: unknown; params?: unknown };
      if (typeof id !== 'string' || typeof method !== 'string' || !Array.isArray(params)) return;
      try {
        port ??= connect();
        used = true;
        open.add(id);
        port.postMessage({ id, method, params });
      } catch {
        // The extension was reloaded or removed: this page's script is orphaned.
        open.delete(id);
        toPage({ id, error: { code: ERR.disconnected, message: `${WALLET_NAME} is not available. Reload the page.` } });
      }
    });
  },
});
