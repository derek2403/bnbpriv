// Small, pure guards the API and the jobs share: number parsing for request fields, a rolling spending budget,
// and a cap on how many requests are being checked at once. Nothing here touches the chain or the keeper's key,
// so scripts/guards-dry-run.ts can run it with a fake clock.
import { RequestError } from './errors.ts';

export const MAX_UINT256 = 2n ** 256n - 1n;
export const MAX_UINT64 = 2n ** 64n - 1n;

/**
 * Reads an unsigned integer from a request field (a decimal or 0x string, or a safe integer number), refusing
 * with a 400 anything else, or anything above `max`.
 */
export function parseUint(v: unknown, what: string, max = MAX_UINT256): bigint {
  let n: bigint;
  if (typeof v === 'number' && Number.isSafeInteger(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^(0|[1-9][0-9]{0,77}|0x[0-9a-fA-F]{1,64})$/.test(v)) n = BigInt(v);
  else throw new RequestError(`Malformed ${what}`);
  if (n < 0n || n > max) throw new RequestError(`Malformed ${what}`);
  return n;
}

/** Decrements a per-key count, forgetting the key at zero (keys come from requests: the map must not grow). */
export function giveBackCount<K>(map: Map<K, number>, key: K) {
  const n = (map.get(key) ?? 1) - 1;
  if (n > 0) map.set(key, n);
  else map.delete(key);
}

/** What was spent in the last `windowMs`, so a job can cap its spending per day (or any window). */
export class RollingBudget {
  private readonly spent: { at: number; amount: number }[] = [];
  private readonly windowMs: number;
  private readonly limit: number;
  private readonly now: () => number;

  constructor(windowMs: number, limit: number, now: () => number = Date.now) {
    this.windowMs = windowMs;
    this.limit = limit;
    this.now = now;
  }

  /** What may still be spent now (never below 0). */
  room(): number {
    const now = this.now();
    while (this.spent.length && now - this.spent[0]!.at >= this.windowMs) this.spent.shift();
    const used = this.spent.reduce((sum, s) => sum + s.amount, 0);
    return Math.max(0, this.limit - used);
  }

  spend(amount: number) {
    if (amount > 0) this.spent.push({ at: this.now(), amount });
  }
}

/**
 * Caps how many requests are being checked at once (each check costs several RPC reads, and a refused request
 * gives back its rate-limit slot, so without this anyone could make the backend hammer its RPC node, which then
 * rate-limits the price posts too). `enter` throws a 429 when full; the release it returns may be called twice.
 */
export class Gate {
  private open = 0;
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  get inside() {
    return this.open;
  }

  enter(): () => void {
    if (this.open >= this.max) throw new RequestError('The backend is busy, try again in a minute', 429, { code: 'busy', retryAt: Date.now() + 5_000 });
    this.open++;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.open--;
    };
  }
}
