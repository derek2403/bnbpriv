// Runs in every website's own JavaScript world: the EIP-1193 provider websites talk to (window.ethereum, and
// announced through EIP-6963 so a site can pick Snap Wallet beside other wallets). Every request goes to the
// content script (content.ts), then the background, then the side panel; nothing here touches the network.
import { CHAIN_ID_HEX, ERR, NET_VERSION, TO_PAGE, TO_WALLET } from '../../../wallet-ui/connect/protocol';

const ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#8b306f"/><path d="M41 22c-2-3-5-4-9-4-6 0-10 3-10 8 0 11 20 6 20 15 0 4-4 7-10 7-4 0-8-2-10-5" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"/></svg>',
  );

type Listener = (...args: unknown[]) => void;

class ProviderRpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown,
  ) {
    super(message);
  }
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  runAt: 'document_start',
  // WXT would otherwise post a 'content script started' message the page can read.
  noScriptStartedPostMessage: true,
  world: 'MAIN',
  main() {
    const prefix = `snap-${Math.random().toString(36).slice(2)}-`;
    let seq = 0;
    const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
    const listeners = new Map<string, Set<Listener>>();

    const emit = (event: string, ...args: unknown[]) => {
      for (const l of [...(listeners.get(event) ?? [])]) {
        try {
          l(...args);
        } catch (e) {
          console.error(e);
        }
      }
    };

    let accounts: string[] = [];
    function setAccounts(next: string[]) {
      if (JSON.stringify(next) === JSON.stringify(accounts)) return;
      accounts = next;
      provider.selectedAddress = next[0] ?? null;
      emit('accountsChanged', next);
    }

    window.addEventListener('message', (e: MessageEvent) => {
      if (e.source !== window || e.data?.channel !== TO_PAGE) return;
      const data = e.data as { id?: string; result?: unknown; error?: { code: number; message: string; data?: unknown }; event?: string; data?: unknown };
      if (data.event === 'accountsChanged' && Array.isArray(data.data)) return setAccounts(data.data as string[]);
      if (data.event === 'chainChanged') return emit('chainChanged', data.data);
      const call = data.id ? pending.get(data.id) : undefined;
      if (!call) return;
      pending.delete(data.id!);
      if (data.error) return call.reject(new ProviderRpcError(data.error.code, data.error.message, data.error.data));
      if ((call.method === 'eth_requestAccounts' || call.method === 'eth_accounts') && Array.isArray(data.result)) setAccounts(data.result as string[]);
      call.resolve(data.result);
    });

    const provider = {
      isSnapWallet: true,
      chainId: CHAIN_ID_HEX,
      networkVersion: NET_VERSION,
      selectedAddress: null as string | null,
      isConnected: () => true,

      request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown> {
        if (!args || typeof args.method !== 'string') return Promise.reject(new ProviderRpcError(ERR.invalidParams, 'request() needs a method'));
        let params: unknown[];
        try {
          // Through postMessage and the extension's ports only JSON survives.
          const p = args.params === undefined ? [] : JSON.parse(JSON.stringify(args.params));
          params = Array.isArray(p) ? p : [p];
        } catch {
          return Promise.reject(new ProviderRpcError(ERR.invalidParams, 'The params must be plain JSON'));
        }
        const id = prefix + ++seq;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject, method: args.method });
          window.postMessage({ channel: TO_WALLET, id, method: args.method, params }, location.origin);
        });
      },

      on(event: string, listener: Listener) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(listener);
        return provider;
      },
      once(event: string, listener: Listener) {
        const wrapped: Listener = (...args) => {
          provider.removeListener(event, wrapped);
          listener(...args);
        };
        return provider.on(event, wrapped);
      },
      removeListener(event: string, listener: Listener) {
        listeners.get(event)?.delete(listener);
        return provider;
      },
      off(event: string, listener: Listener) {
        return provider.removeListener(event, listener);
      },
      removeAllListeners(event?: string) {
        if (event) listeners.delete(event);
        else listeners.clear();
        return provider;
      },
      listenerCount: (event: string) => listeners.get(event)?.size ?? 0,

      /** Legacy: what older sites call before request() existed. */
      enable: () => provider.request({ method: 'eth_requestAccounts' }),
      sendAsync(payload: { id?: unknown; jsonrpc?: string; method: string; params?: unknown[] }, callback: (error: Error | null, response?: unknown) => void) {
        provider.request(payload).then(
          (result) => callback(null, { id: payload.id, jsonrpc: payload.jsonrpc ?? '2.0', result }),
          (error: Error) => callback(error, { id: payload.id, jsonrpc: payload.jsonrpc ?? '2.0', error }),
        );
      },
    };

    // Another wallet may already own window.ethereum: leave it, sites that use EIP-6963 still find this one.
    const w = window as unknown as { ethereum?: unknown };
    if (!w.ethereum) {
      w.ethereum = provider;
      window.dispatchEvent(new Event('ethereum#initialized'));
    }

    const info = Object.freeze({ uuid: crypto.randomUUID(), name: 'Snap Wallet', icon: ICON, rdns: 'xyz.snapwallet' });
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
    window.addEventListener('eip6963:requestProvider', announce);
    announce();

    queueMicrotask(() => emit('connect', { chainId: CHAIN_ID_HEX }));
  },
});
