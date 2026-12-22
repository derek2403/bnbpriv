// An error in plain words, for every screen. viem errors put the whole request (calldata, arguments) in `message`;
// show their short message instead, or the cause underneath a generic network failure ("The mixnet exit isn't
// forwarding traffic..."), never more than one line.
const FALLBACK = "Something went wrong. Try again.";

export function errorText(e: unknown, fallback = FALLBACK): string {
  if (typeof e === "string") return e.trim() || fallback;
  if (!(e instanceof Error)) return fallback;
  const x = e as Error & { shortMessage?: string; details?: string };
  let text = x.shortMessage || x.message;
  // A failed HTTP request says little by itself; the routed fetch's reason (mixnet down, timeout) is in details.
  if (x.details && (!x.shortMessage || /HTTP request failed|request failed|timed out/i.test(x.shortMessage))) text = x.details;
  text = (text ?? "").split("\n")[0]!.trim();
  if (!text) return fallback;
  return text.length > 240 ? `${text.slice(0, 237)}…` : text;
}
