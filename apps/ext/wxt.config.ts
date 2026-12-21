import { defineConfig } from 'wxt';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  manifest: {
    name: 'Snap Wallet',
    action: { default_title: 'Open Snap Wallet' },
    // Zama's SDK compiles WebAssembly, which MV3 blocks unless allowed; isolation lets it encrypt multi-threaded.
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    cross_origin_embedder_policy: { value: 'credentialless' },
    cross_origin_opener_policy: { value: 'same-origin' },
    host_permissions: ['https://data-api.binance.vision/*', 'https://query1.finance.yahoo.com/*'],
  },
  modules: ['@wxt-dev/module-react'],
});
