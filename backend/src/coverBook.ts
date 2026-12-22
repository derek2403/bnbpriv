// The cover deposits' budget across relays (docs/ARCHITECTURE.md, section 4.3). Each cover deposit costs the
// keeper gas, and anyone can start a bucket with one deposit, so with one relay per token the total must stay
// bounded, not just each relay's share: a cap per relay per hour, a cap for all relays per hour and per day, and
// a cap on fills running at once. When the budget is short, the bucket that has waited longest goes first.
// Nothing here touches the chain or the keeper's key, so scripts/relays-dry-run.ts runs it with a fake clock.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface CoverLimits {
  /** Cover deposits per relay per rolling hour (a relay may set its own, lower or higher). */
  perRelayPerHour: number;
  /** Cover deposits of all relays together per rolling hour. */
  totalPerHour: number;
  /** Cover deposits of all relays together per rolling day. */
  totalPerDay: number;
  /** Fills (a relay's run of deposits) in flight at once. */
  maxConcurrent: number;
}

const env = (name: string, fallback: number) => {
  const v = Number(process.env[name] || fallback);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
};

/**
 * The caps, from the environment. `fast` (the relay's fast profile, config.ts relayProfile: testnet) has higher
 * defaults: there each transfer gets its cover at once, so a bucket that hits a cap would wait up to an hour, far
 * longer than anything the fast profile saves. A cover deposit cost about 0.00012 tBNB in a live run (testnet,
 * 0.2 gwei), so the day's cap is about 0.12 tBNB. The private profile keeps the original caps.
 */
export const coverLimitsFromEnv = (fast = false): CoverLimits => ({
  perRelayPerHour: env('COVER_MAX_PER_HOUR', fast ? 56 : 24),
  totalPerHour: env('COVER_MAX_PER_HOUR_TOTAL', fast ? 160 : 48),
  totalPerDay: env('COVER_MAX_PER_DAY_TOTAL', fast ? 960 : 240),
  maxConcurrent: Math.max(1, env('COVER_MAX_CONCURRENT', fast ? 4 : 2)),
});

/** A reservation of cover deposits for one relay. `done(used)` gives back what was reserved but not sent. */
export interface CoverGrant {
  relay: string;
  n: number;
  done(used: number): void;
}

export class CoverBudget {
  /** When each cover deposit of a relay was reserved, last hour only. */
  private readonly perRelay = new Map<string, number[]>();
  /** When each cover deposit of any relay was reserved, last day. */
  private readonly all: number[] = [];
  private running = 0;
  readonly limits: CoverLimits;
  private readonly now: () => number;

  constructor(limits: CoverLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  private prune() {
    const now = this.now();
    while (this.all.length && now - this.all[0]! >= DAY) this.all.shift();
    for (const [relay, list] of this.perRelay) {
      while (list.length && now - list[0]! >= HOUR) list.shift();
      if (list.length === 0) this.perRelay.delete(relay);
    }
  }

  /** Cover deposits sent (or reserved) in the last hour: all relays, or one. */
  usedHour(relay?: string): number {
    this.prune();
    if (relay !== undefined) return this.perRelay.get(relay)?.length ?? 0;
    const now = this.now();
    return this.all.filter((t) => now - t < HOUR).length;
  }

  usedDay(): number {
    this.prune();
    return this.all.length;
  }

  get inFlight() {
    return this.running;
  }

  /** What `relay` may still send now, under every cap but the concurrency one. */
  room(relay: string, cap: number = this.limits.perRelayPerHour): number {
    return Math.max(0, Math.min(cap - this.usedHour(relay), this.limits.totalPerHour - this.usedHour(), this.limits.totalPerDay - this.usedDay()));
  }

  /** Which cap is binding for `relay` right now, for the log (or null when there is room). */
  blockedBy(relay: string, cap: number = this.limits.perRelayPerHour): string | null {
    if (this.usedDay() >= this.limits.totalPerDay) return `${this.limits.totalPerDay} cover deposits of all relays in the last day`;
    if (this.usedHour() >= this.limits.totalPerHour) return `${this.limits.totalPerHour} cover deposits of all relays in the last hour`;
    if (this.usedHour(relay) >= cap) return `${cap} cover deposits of this relay in the last hour`;
    return null;
  }

  /**
   * Reserves up to `want` deposits for `relay` and one fill slot. Synchronous, so fills planned together can't
   * overrun the caps. Null when nothing can be granted.
   */
  reserve(relay: string, want: number, cap: number = this.limits.perRelayPerHour): CoverGrant | null {
    if (this.running >= this.limits.maxConcurrent) return null;
    const n = Math.min(Math.max(0, Math.floor(want)), this.room(relay, cap));
    if (n <= 0) return null;
    const at = this.now();
    const list = this.perRelay.get(relay) ?? [];
    for (let i = 0; i < n; i++) {
      list.push(at);
      this.all.push(at);
    }
    this.perRelay.set(relay, list);
    this.running++;
    let finished = false;
    return {
      relay,
      n,
      done: (used: number) => {
        if (finished) return;
        finished = true;
        this.running--;
        // Unused reservations are given back (they cost nothing); the newest entries are this grant's, or later
        // ones with a later time: removing those instead only makes the caps stricter for a while.
        const unused = Math.max(0, n - Math.max(0, Math.floor(used)));
        for (let i = 0; i < unused; i++) {
          const mine = this.perRelay.get(relay);
          const j = mine?.lastIndexOf(at) ?? -1;
          if (j >= 0) mine!.splice(j, 1);
          const k = this.all.lastIndexOf(at);
          if (k >= 0) this.all.splice(k, 1);
        }
      },
    };
  }
}

export interface CoverCandidate {
  /** The relay (its address). */
  relay: string;
  /** Deposits that would fill its bucket. */
  missing: number;
  /** Since when the bucket has sat partly filled (ms). */
  waitingSince: number;
  /** The relay's own hourly cap, if it has one. */
  cap?: number;
}

/**
 * Picks which buckets get cover now: the longest-waiting first, each as much as the caps allow, until the
 * budget or the fill slots run out. Returns the grants (already reserved).
 */
export function planCover(candidates: CoverCandidate[], budget: CoverBudget): CoverGrant[] {
  const grants: CoverGrant[] = [];
  const order = [...candidates].sort((a, b) => a.waitingSince - b.waitingSince || a.relay.localeCompare(b.relay));
  for (const c of order) {
    if (budget.inFlight >= budget.limits.maxConcurrent) break;
    const grant = budget.reserve(c.relay, c.missing, c.cap);
    if (grant) grants.push(grant);
  }
  return grants;
}
