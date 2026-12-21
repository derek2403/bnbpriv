import { defineConfig } from 'wxt';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  manifest: {
    name: 'Snap Wallet',
    action: { default_title: 'Open Snap Wallet' },
    // Zama's SDK and the Nym client compile WebAssembly, which MV3 blocks unless allowed; isolation lets Zama encrypt
    // multi-threaded. Both start their workers from blob: URLs, which Chrome allows here: a blob:chrome-extension://
    // URL is exempt from the extension's script-src and worker-src. There is deliberately no connect-src here. Live
    // mode adds `connect-src 'self' … https://validator.nymtech.net wss:` as a meta tag when the Nym mixnet is on
    // (lockToMixnet in wallet-ui/snap.ts), and Chrome enforces it on this page and on the blob: workers it starts.
    // A connect-src in the manifest would apply in every mode: it would block the direct price requests in demo mode
    // and with the mixnet off, and the relayer in fast mode. It would cover nothing more: none of the page's workers
    // loads from a packaged file.
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    cross_origin_embedder_policy: { value: 'credentialless' },
    cross_origin_opener_policy: { value: 'same-origin' },
    host_permissions: ['https://data-api.binance.vision/*', 'https://query1.finance.yahoo.com/*'],
  },
  modules: ['@wxt-dev/module-react'],
});
