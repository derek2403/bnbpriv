// Downloads Zama's current FHE public key and CRS (about 4.6 MB) into public/zama-keys/, so the wallet can load them
// from its own origin instead of through the Nym mixnet, where they take minutes. The Zama SDK still checks them
// against the on-chain digests. Run before `next build` (the Docker image does): node scripts/mirror-zama-keys.mjs
// If Zama rotates the key, the app falls back to the mixnet for any file not listed in manifest.json.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const RELAYER = "https://relayer.testnet.zama.org/v2/keyurl";
const out = path.join(import.meta.dirname, "..", "public", "zama-keys");

const info = await (await fetch(RELAYER)).json();
const urls = [
  ...info.response.fheKeyInfo.flatMap((k) => k.fhePublicKey.urls),
  ...Object.values(info.response.crs).flatMap((c) => c.urls),
].map((u) => new URL(u));
if (!urls.length || new Set(urls.map((u) => u.host)).size !== 1) throw new Error("Unexpected keyurl response");

const paths = [];
for (const url of urls) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const file = path.join(out, url.pathname);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
  paths.push(url.pathname);
  console.log(`mirrored ${url.pathname}`);
}
await writeFile(path.join(out, "manifest.json"), JSON.stringify({ host: urls[0].host, paths, fetchedAt: new Date().toISOString() }, null, 2));
