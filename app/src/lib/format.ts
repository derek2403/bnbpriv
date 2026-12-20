export function formatUsd(value: bigint, digits = 2): string {
  const sign = value < 0n ? "−" : "";
  const number = Number(value < 0n ? -value : value) / 1e6;
  return `${sign}$${number.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatSignedUsd(value: bigint): string {
  return value > 0n ? `+${formatUsd(value)}` : formatUsd(value);
}

export function formatPrice(value: bigint): string {
  const number = Number(value) / 1e8;
  const digits = number >= 1000 ? 1 : number >= 1 ? 2 : 4;
  return number.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export const shortHex = (hex: string) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;

/** Parses a decimal typed by a person. Returns null for anything that is not a plain positive number. */
export function parseDecimal(text: string, decimals: number): bigint | null {
  const match = /^(\d{1,12})?(?:\.(\d*))?$/.exec(text.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const fraction = (match[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(match[1] ?? "0") * 10n ** BigInt(decimals) + BigInt(fraction || "0");
}

export function formatTime(seconds: bigint): string {
  return new Date(Number(seconds) * 1000).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}
