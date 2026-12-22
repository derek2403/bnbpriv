import type { Alert, Balance, PortfolioApi, PortfolioSummary, Position } from '../api.ts';

/**
 * The portfolio, live: the private balance, the sub-wallets' balances and every native position (perps and
 * prediction markets), valued at oracle prices. The integrated platforms' positions are added on top by
 * withProtocolPositions (protocols/positions.ts). A position marked testOnly (a platform's faucet money) is listed but
 * never counted in a total.
 */
export interface PortfolioSources {
  privateBalances: () => Promise<Balance[]>;
  subWalletBalances: () => Promise<Balance[]>;
  positions: (() => Promise<Position[]>)[];
  /** The unlocked wallet (its main address; undefined while locked): a read is shared and kept for that wallet only. */
  owner?: () => string | undefined;
}

/** How long alerts() and summary() may reuse the positions a positions() call just read (protection asks for both). */
const REUSE_MS = 10_000;

export function createPortfolio(src: PortfolioSources): PortfolioApi {
  const readPositions = async () => {
    const lists = await Promise.all(src.positions.map((p) => p().catch(() => [] as Position[])));
    return lists.flat().sort((a, b) => b.risk - a.risk);
  };
  // One read in flight, shared by everyone who asks meanwhile (Home and the protection watcher ask together at
  // start-up; each read is several reads and decryptions through the mixnet). positions() never gets a finished read
  // again; alerts() and summary() may take one from the last REUSE_MS.
  const ownerOf = () => {
    try {
      return src.owner?.();
    } catch {
      return undefined;
    }
  };
  let running: { owner: string | undefined; p: Promise<Position[]> } | null = null;
  let last: { owner: string | undefined; at: number; list: Position[] } | null = null;
  let generation = 0;
  const allPositions = (): Promise<Position[]> => {
    const owner = ownerOf();
    if (running && running.owner === owner) return running.p;
    const mine = generation;
    const p = readPositions()
      .then((list) => {
        if (mine === generation && ownerOf() === owner) last = { owner, at: Date.now(), list };
        return list;
      })
      .finally(() => {
        if (running?.p === p) running = null;
      });
    running = { owner, p };
    return p;
  };
  const recentPositions = () => {
    const owner = ownerOf();
    return last && last.owner === owner && Date.now() - last.at < REUSE_MS && !running ? Promise.resolve(last.list) : allPositions();
  };
  return {
    async summary(): Promise<PortfolioSummary> {
      const [priv, subs, listed] = await Promise.all([src.privateBalances(), src.subWalletBalances().catch(() => []), recentPositions()]);
      const positions = listed.filter((p) => !p.testOnly);
      const sum = (bs: Balance[]) => bs.reduce((t, b) => t + (b.usd ?? 0), 0);
      const privateUsd = sum(priv);
      const subWalletsUsd = sum(subs);
      const positionsUsd = positions.reduce((t, p) => t + (p.marginUsd ?? p.sizeUsd) + p.pnlUsd, 0);
      const exposure = new Map<string, number>();
      for (const b of [...priv, ...subs]) exposure.set(b.asset, (exposure.get(b.asset) ?? 0) + (b.usd ?? 0));
      for (const p of positions) {
        if (p.kind !== 'perp') continue;
        exposure.set(p.market, (exposure.get(p.market) ?? 0) + (p.side === 'short' ? -p.sizeUsd : p.sizeUsd));
      }
      return {
        totalUsd: privateUsd + subWalletsUsd + positionsUsd,
        privateUsd,
        subWalletsUsd,
        positionsUsd,
        pnlUsd: positions.reduce((t, p) => t + p.pnlUsd, 0),
        exposure: [...exposure].map(([asset, usd]) => ({ asset, usd })).filter((e) => e.usd !== 0).sort((a, b) => Math.abs(b.usd) - Math.abs(a.usd)),
      };
    },
    positions: allPositions,
    /** After an action: the next read is fresh, and a read already running is neither shared nor kept. */
    refreshPlatforms() {
      generation++;
      running = null;
      last = null;
    },
    async alerts(): Promise<Alert[]> {
      return (await recentPositions())
        .filter((p) => p.risk >= 0.6)
        .map((p) => ({
          id: `risk-${p.id}`,
          level: p.risk >= 0.85 ? 'danger' : 'warning',
          message: `${p.market} ${p.side ?? ''} is ${Math.round(p.risk * 100)}% of the way to liquidation${p.liquidationPrice ? ` (${p.liquidationPrice.toFixed(2)})` : ''}`,
          positionId: p.id,
          at: Date.now(),
        }));
    },
  };
}
