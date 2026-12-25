# Moving SNAP! to another domain

One domain names everything: the web app at `DOMAIN` (and `www.DOMAIN`), the mobile app at `m.DOMAIN` and the backend at `api.DOMAIN`. The default is `snapwallet.xyz`.

- **Server:** `WEB_DOMAIN` in the server's `.env` (`compose.yaml`). It sets the Traefik hosts and is built into the web and mobile images.
- **Code:** `SNAP_DOMAIN` at build time. `wallet-ui/site.ts` derives every address from it, and holds the default.
- **Not changed:** the extension's EIP-6963 id `xyz.snapwallet` (`wallet-ui/connect/identity.ts`). It is a permanent wallet id, and changing it would break existing website connections.

Below, `example.com` stands for the new domain.

## 1. Buy the domain

Buy it on Cloudflare (Domain Registration). It is then in the same Cloudflare account as the tunnel, so no nameserver change is needed.

Turn off the Cloudflare analytics beacon (RUM) for the new domain in its Configuration Rules, as was done for snapwallet.xyz. The page should load no `static.cloudflareinsights.com` script.

## 2. Route the hostnames through the tunnel

Go to Cloudflare Zero Trust, Networks, Tunnels, the server's tunnel, Public hostnames (Routes). Add four hostnames, each with the service `http://localhost:8080` (Traefik on the server):

| Hostname | Serves |
|---|---|
| `example.com` | web app |
| `www.example.com` | web app (optional) |
| `m.example.com` | mobile app |
| `api.example.com` | backend |

The tunnel creates the DNS records itself.

## 3. Switch the server

In `/srv/projects/snap`. Never print or copy `.env`.

**Set the domain.** In `.env`, set `WEB_DOMAIN=example.com` and delete the `API_DOMAIN` line (the backend's host then defaults to `api.WEB_DOMAIN`). A leftover `API_DOMAIN` wins silently: the backend would stay on the old host while the rebuilt apps call `api.example.com`, and every API call would get a 404. Keep `API_DOMAIN` only if the backend must live somewhere other than `api.WEB_DOMAIN`, and then set it to that host.

**Check what Compose will use** before rebuilding anything:

```sh
cd /srv/projects/snap
git pull --ff-only
docker compose config | grep -E 'routers\..*\.rule|SNAP_DOMAIN'
```

The output must show `api.example.com` (backend), `example.com` and `www.example.com` (web), `m.example.com` (mobile), and `SNAP_DOMAIN: example.com` twice (web and mobile). If a host is missing or still the old domain, fix `.env` first. Keep the `grep`: the full `docker compose config` output contains the keeper key. (Run this check once with today's `.env` too, before any move: it should show the snapwallet.xyz hosts.)

**Rebuild the backend, then check it.** Rebuild one service at a time and wait until each is `healthy` in `docker compose ps`:

```sh
docker compose up -d --build backend
curl -sS https://api.example.com/health
```

If the backend doesn't answer on `api.example.com`, stop here and fix it (tunnel hostname, `.env`) before rebuilding the apps. From this point the old site's apps can't reach the backend until they are rebuilt (a few minutes). That doesn't matter while the old domain is down; for a planned move between two working domains, expect that short outage on the old site.

**Rebuild the apps:**

```sh
docker compose up -d --build web
docker compose up -d --build mobile
docker compose ps
```

The web and mobile images inline the domain when they are built. Rebuilding them is what moves the apps to the new backend; restarting them is not enough. Never run `docker compose down -v`: it deletes the gas book volume. Don't run a bare `up --build` either, because it restarts everything at once.

**Check the four hostnames:**

```sh
scripts/check-domain.sh example.com
```

## 4. Rebuild the extension

```sh
SNAP_DOMAIN=example.com npm run zip -w @snap/ext
```

(or `SNAP_DOMAIN=example.com npm run build -w @snap/ext` for an unpacked build). A build without `SNAP_DOMAIN` uses the default domain. A value that isn't a domain name fails the build.

The local apps and tests follow the same variable. Examples: `SNAP_DOMAIN=example.com npm run dev`, or `SNAP_DOMAIN=example.com npm run test:e2e:live`.

## 5. What users notice

- **Wallets on the web and mobile apps.** The browser keeps a wallet per site, so on `example.com` the wallet isn't there yet. Each user restores it once with their 12-word recovery phrase and picks a passcode. Their accounts come back from the phrase. Saved contacts, spending limits and settings stay behind on the old site.
- **Funds** are on chain and are not affected.
- **The extension** keeps its wallet, because that lives in the extension, not on a site. It needs the rebuilt version (step 4) to reach the new backend.
- **Payment links and shared market links** made on the old domain open the old site. Once that site is gone, they stop opening the page. Ask for a new link.
- **Websites connected to the extension** stay connected: the extension's EIP-6963 id doesn't change.
- **The installed mobile app** (Home Screen) is tied to the old address. Users open `m.example.com` and add it to the Home Screen again.
- **WalletConnect:** the wallet now names `https://example.com` to the apps it connects to. If the Reown project lists allowed domains, add the new one.

## 6. Afterwards

Update the live addresses in the docs (`README.md`, `docs/`, `e2e/README.md`). To find them:

```sh
rg -n "snapwallet\.xyz" -g '!node_modules'
```

If the new domain becomes the long-term home, change `DEFAULT_SITE_DOMAIN` in `wallet-ui/site.ts` and the `snapwallet.xyz` defaults in `compose.yaml` together. A unit test checks that the two agree.

Coming back to snapwallet.xyz works the same way: set `WEB_DOMAIN=snapwallet.xyz` (or remove it) and repeat steps 3 and 4.
