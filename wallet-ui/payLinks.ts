// Payment links as web addresses. The core's link (`snap:pay?r=…`, or `snap://pay/…` in demo mode) goes in the URL
// fragment, after the #: browsers never send the fragment to the server, so the site never sees who asks whom for
// what. Opening such a URL unlocks the wallet and goes straight to paying the request.

import { WEB_ORIGIN } from "./site.ts";

/** The web page for a core payment link: this site's address, or the web app's (site.ts) from the extension. */
export function payUrl(link: string): string {
  const origin = typeof location !== "undefined" && /^https?:$/.test(location.protocol) ? location.origin : WEB_ORIGIN;
  return `${origin}/#${link}`;
}

/** The core payment link in pasted text: the link itself or a web address carrying it. `null` if there is none. */
export function linkFrom(text: string): string | null {
  const t = text.trim();
  if (/^snap:/i.test(t)) return t;
  try {
    const hash = decodeURIComponent(new URL(t).hash.slice(1));
    return /^snap:/i.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

/** A payment link the page was opened with, taken out of the address bar so a reload doesn't pay twice. */
export function takeLinkFromLocation(): string | null {
  if (typeof location === "undefined" || !location.hash) return null;
  const link = linkFrom(location.href);
  if (link) history.replaceState(null, "", location.pathname + location.search);
  return link;
}
