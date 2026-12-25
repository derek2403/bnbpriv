import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { defineConfig } from 'wxt';

import { WALLET_NAME } from '../../wallet-ui/connect/identity';
import { siteDomain } from '../../wallet-ui/site';
import { syncSharedPublic } from '../shared/sync-public.mjs';

const appDir = import.meta.dirname;
// Logos and other files every app serves live once in apps/shared/public; copy them into public/ (git ignores the copies).
syncSharedPublic(appDir);
/** Zama's public key and CRS are refreshed at most this often (a key rotation shows up within a day). */
const MIRROR_MAX_AGE_MS = 12 * 3_600_000;

/**
 * Zama's ~4.6 MB public key and CRS, mirrored into public/zama-keys/ (shipped inside the extension) by the same
 * script the web and mobile apps run at build time. wallet-ui/snap.ts reads /zama-keys/manifest.json from its own
 * origin, chrome-extension://<id>/, which the side panel may fetch: the meta connect-src allows 'self'. Without the
 * mirror the first encryption waits for the key from Zama's bucket (direct in Balanced, through the mixnet in Maximum). SNAP_ZAMA_MIRROR=refresh downloads it again,
 * =skip leaves it out.
 */
function mirrorZamaKeys() {
  const mode = process.env.SNAP_ZAMA_MIRROR;
  if (mode === 'skip') return console.warn('[zama-keys] SNAP_ZAMA_MIRROR=skip: the extension ships without the key mirror');
  const manifest = path.join(appDir, 'public', 'zama-keys', 'manifest.json');
  if (mode !== 'refresh' && existsSync(manifest)) {
    try {
      const m = JSON.parse(readFileSync(manifest, 'utf8')) as { paths: string[]; fetchedAt: string };
      const complete = m.paths.every((p) => existsSync(path.join(appDir, 'public', 'zama-keys', p)));
      if (complete && Date.now() - Date.parse(m.fetchedAt) < MIRROR_MAX_AGE_MS) return;
    } catch {}
  }
  try {
    execFileSync(process.execPath, [path.join(appDir, '..', 'web', 'scripts', 'mirror-zama-keys.mjs'), appDir], { stdio: 'inherit' });
  } catch {
    // Offline, or Zama's bucket is down: keep an older mirror if there is one (the SDK checks it against the on-chain
    // digests, and a rotated key isn't in it, so it goes through the mixnet), else build without it.
    console.warn(
      existsSync(manifest)
        ? '[zama-keys] could not refresh the Zama key mirror; shipping the older copy'
        : '[zama-keys] could not mirror the Zama keys; the extension will fetch them through the mixnet',
    );
  }
}

/** The domain the web app and backend live on (wallet-ui/site.ts): SNAP_DOMAIN=example.com npm run zip -w @snap/ext. */
const SNAP_DOMAIN = siteDomain(process.env.SNAP_DOMAIN);

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  // Match Next's public build-time substitution without exposing the rest of process.env.
  vite: () => ({
    define: {
      'process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID': JSON.stringify(
        process.env.WXT_WALLETCONNECT_PROJECT_ID ?? process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? '',
      ),
      'process.env.SNAP_DOMAIN': JSON.stringify(SNAP_DOMAIN),
    },
    // The side panel keeps its own Nym tunnel (in the page, wallet-ui/nym/hostClient.ts): the web app's shared
    // SharedWorker hub isn't built into the extension.
    resolve: { alias: [{ find: /^\.\/hubOpener$/, replacement: path.join(appDir, '..', '..', 'wallet-ui', 'nym', 'hubOpener.none.ts') }] },
  }),
  manifest: {
    name: WALLET_NAME,
    action: { default_title: `Open ${WALLET_NAME}` },
    // Zama's SDK and the Nym client compile WebAssembly, which MV3 blocks unless allowed; isolation lets Zama encrypt
    // multi-threaded. Both start their workers from blob: URLs, which Chrome allows here: a blob:chrome-extension://
    // URL is exempt from the extension's script-src and worker-src. There is deliberately no connect-src here. Live
    // mode adds `connect-src 'self' … https://validator.nymtech.net wss:` as a meta tag for the network mode, with
    // the direct hosts in Balanced and nothing in Fast (installPolicy in wallet-ui/snap.ts), and Chrome enforces it on
    // this page and on the blob: workers it starts. A connect-src in the manifest would apply in every mode: it would
    // block the direct price requests in demo mode and Fast, and Balanced's direct hosts. It would cover nothing
    // more: none of the page's workers loads from a packaged file.
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    cross_origin_embedder_policy: { value: 'credentialless' },
    cross_origin_opener_policy: { value: 'same-origin' },
    host_permissions: ['https://data-api.binance.vision/*', 'https://query1.finance.yahoo.com/*'],
    // storage: the background keeps which website is connected to which sub-wallet address in storage.session
    // (memory only, gone when the browser closes), so eth_accounts answers while the side panel is closed.
    permissions: ['sidePanel', 'storage'],
  },
  modules: ['@wxt-dev/module-react'],
  hooks: {
    'build:before': mirrorZamaKeys,
  },
});
