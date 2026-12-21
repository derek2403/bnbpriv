import { formatUnits, parseUnits } from 'viem';

/** Formats an amount for display: `formatAmount(1234500000n, 6)` gives "1,234.5". */
export function formatAmount(amount: bigint, decimals = 6, maxFractionDigits = 6): string {
  const [whole, fraction = ''] = formatUnits(amount, decimals).split('.');
  const grouped = BigInt(whole!).toLocaleString('en-US');
  const trimmed = fraction.slice(0, maxFractionDigits).replace(/0+$/, '');
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

/** Parses user input ("1,234.5") into an amount. Throws on anything that is not a plain number. */
export function parseAmount(input: string, decimals = 6): bigint {
  const clean = input.replace(/,/g, '').trim();
  if (!/^\d*\.?\d*$/.test(clean) || clean === '' || clean === '.') throw new Error('Enter a number');
  const [, fraction = ''] = clean.split('.');
  if (fraction.length > decimals) throw new Error(`At most ${decimals} decimal places`);
  return parseUnits(clean, decimals);
}
