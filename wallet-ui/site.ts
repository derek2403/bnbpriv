// Where SNAP! is hosted. One domain names every address the apps use: the web app at DOMAIN (and www.DOMAIN), the
// mobile app at m.DOMAIN and the backend at api.DOMAIN. To move the apps, build with SNAP_DOMAIN set (see
// docs/SWITCH-DOMAIN.md): the Next apps inline it (apps/web and apps/mobile next.config.ts `env`), the extension too
// (apps/ext/wxt.config.ts vite `define`), and node (tests, scripts, e2e) reads it from the environment.
//
// Not derived from this: the extension's EIP-6963 reverse DNS (wallet-ui/connect/identity.ts WALLET_RDNS) is a
// permanent wallet identifier and stays the same whatever the domain.

/** The domain when SNAP_DOMAIN isn't set. The only place the code names it (compose.yaml has the server's default). */
export const DEFAULT_SITE_DOMAIN = "snapwallet.xyz";

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * A SNAP_DOMAIN value as a bare domain: blank means the default; a scheme, a trailing slash and upper case are
 * dropped ("https://Example.com/" is "example.com"). Anything that still isn't a domain name throws, so a typo fails
 * the build instead of shipping apps that talk to nowhere.
 */
export function siteDomain(raw: string | undefined): string {
  const domain = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (!domain) return DEFAULT_SITE_DOMAIN;
  if (!HOSTNAME.test(domain)) throw new Error(`SNAP_DOMAIN must be a domain name like example.com, not "${raw}"`);
  return domain;
}

export interface SiteAddresses {
  /** The bare domain, e.g. snapwallet.xyz. */
  SITE_DOMAIN: string;
  /** The web app (desktop). */
  WEB_HOST: string;
  WEB_ORIGIN: string;
  /** The mobile app (the installable PWA). */
  MOBILE_HOST: string;
  MOBILE_ORIGIN: string;
  /** The SNAP! backend. */
  API_HOST: string;
  API_ORIGIN: string;
}

/** Every address derived from one domain. */
export function siteAddresses(domain: string): SiteAddresses {
  const d = siteDomain(domain);
  return {
    SITE_DOMAIN: d,
    WEB_HOST: d,
    WEB_ORIGIN: `https://${d}`,
    MOBILE_HOST: `m.${d}`,
    MOBILE_ORIGIN: `https://m.${d}`,
    API_HOST: `api.${d}`,
    API_ORIGIN: `https://api.${d}`,
  };
}

/** True for the domain itself and any host under it (www., m., api.). */
export function isSiteHost(hostname: string, domain: string = SITE_DOMAIN): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return h === domain || h.endsWith(`.${domain}`);
}

/**
 * SNAP_DOMAIN at build time. The bundlers replace `process.env.SNAP_DOMAIN` with its value; in node it is read from
 * the environment. A browser has no `process`, so a bundle that didn't replace it reads nothing (the default).
 */
function buildTimeDomain(): string | undefined {
  try {
    return process.env.SNAP_DOMAIN;
  } catch {
    return undefined;
  }
}

export const { SITE_DOMAIN, WEB_HOST, WEB_ORIGIN, MOBILE_HOST, MOBILE_ORIGIN, API_HOST, API_ORIGIN } = siteAddresses(
  buildTimeDomain() ?? "",
);
