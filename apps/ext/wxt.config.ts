import { defineConfig } from 'wxt';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  manifest: { name: 'Snap Wallet', action: { default_title: 'Open Snap Wallet' }, host_permissions: ['https://data-api.binance.vision/*', 'https://query1.finance.yahoo.com/*'] },
  modules: ['@wxt-dev/module-react'],
});
