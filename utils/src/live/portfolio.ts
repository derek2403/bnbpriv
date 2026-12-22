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
}

export function createPortfolio(src: PortfolioSources): PortfolioApi {
  const allPositions = async () => {
    const lists = await Promise.all(src.positions.map((p) => p().catch(() => [] as Position[])));
    return lists.flat().sort((a, b) => b.risk - a.risk);
  };
  return {
    async summary(): Promise<PortfolioSummary> {
      const [priv, subs, listed] = await Promise.all([src.privateBalances(), src.subWalletBalances().catch(() => []), allPositions()]);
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
    async alerts(): Promise<Alert[]> {
      return (await allPositions())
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
