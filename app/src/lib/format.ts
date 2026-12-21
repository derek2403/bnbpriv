const usdFormat = (digits: number) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** 6-decimal amount as dollars. */
export function formatUsd(value: bigint, digits = 2): string {
  const negative = value < 0n;
  const text = usdFormat(digits).format(Number(negative ? -value : value) / 1e6);
  return `${negative ? "−" : ""}$${text}`;
}

export const formatSignedUsd = (value: bigint) => (value > 0n ? `+${formatUsd(value)}` : formatUsd(value));

export function priceDigits(value: number): number {
  return value >= 1000 ? 1 : value >= 10 ? 2 : value >= 1 ? 3 : 5;
}

/** 8-decimal price. */
export function formatPrice(value: bigint | number): string {
  const number = typeof value === "bigint" ? Number(value) / 1e8 : value;
  return usdFormat(priceDigits(number)).format(number);
}

export function formatPercent(value: number, signed = true): string {
  const text = `${Math.abs(value).toFixed(2)}%`;
  if (!signed) return text;
  return value > 0 ? `+${text}` : value < 0 ? `−${text}` : text;
}

export const shortHex = (hex: string) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;

/** Parses a decimal typed by a person. Returns null for anything that is not a plain positive number. */
export function parseDecimal(text: string, decimals: number): bigint | null {
  const match = /^(\d{1,12})?(?:\.(\d*))?$/.exec(text.trim().replaceAll(",", ""));
  if (!match || (!match[1] && !match[2])) return null;
  const fraction = (match[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(match[1] ?? "0") * 10n ** BigInt(decimals) + BigInt(fraction || "0");
}

export function formatTime(seconds: bigint | number, withDate = true): string {
  const date = new Date(Number(seconds) * 1000);
  const time = date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  if (!withDate) return time;
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

export function formatAge(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}
