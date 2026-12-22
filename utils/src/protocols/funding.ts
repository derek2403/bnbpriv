import type { AssetSymbol, SignIntent } from '../api.ts';
import { relayOf } from '../chain.ts';
import { fundingAmountText, type FundingPlan } from '../funding.ts';
import { MAIN_ACCOUNT, type EnsureFunds, type FundingDeps, type PlanFunding } from './types.ts';

/** The sheet for an on-demand top-up, when the screen gives none. */
export function fundingIntent(plan: FundingPlan, subWallet: number): SignIntent {
  const u = (x: bigint) => `${fundingAmountText(plan.asset, x, plan.fee)} ${plan.asset}`;
  return {
    title: `Top up sub-wallet ${subWallet + 1} privately with ${u(plan.deposit)}`,
    rows: [
      { label: 'Needed', value: u(plan.need) },
      { label: 'In the sub-wallet', value: u(plan.have) },
      { label: 'Moving', value: `${u(plan.deposit)} from your private balance` },
      ...(plan.fee > 0n ? [{ label: 'Relay fee', value: `${u(plan.fee)}, taken from the amount` }] : []),
    ],
    private: ['That this sub-wallet is yours: the relay unlinks it from your main account', 'The amount you deposit'],
    public: ['The amount the sub-wallet receives, at its address'],
    feePayer: 'Your main account, in BNB',
    steps: [
      { label: 'Deposit into the relay', functionName: 'deposit', contract: relayOf(plan.asset)?.address },
      { label: 'Allow the relay', functionName: 'setOperator', optional: true },
    ],
  };
}

/** planFunding and ensureFunds over the core's relay (live) or the demo's (both modes share this). */
export function createFunding(f: FundingDeps): { planFunding: PlanFunding; ensureFunds: EnsureFunds } {
  const check = (i: number) => {
    if (i === MAIN_ACCOUNT) throw new Error('The main account is used as it is: unshield or receive tokens to it instead');
    if (!Number.isInteger(i) || i < 0) throw new Error('No such sub-wallet');
  };
  /** Any asset with a relay can be topped up privately; each relay's own fee and minimum apply (read on-chain). */
  const checkAsset = (asset: AssetSymbol) => {
    if (!relayOf(asset)) throw new Error(`${asset} can't be topped up privately yet: it has no relay`);
  };
  return {
    async planFunding(i, asset, amount) {
      check(i);
      checkAsset(asset);
      return f.planFunding(i, asset, amount);
    },
    async ensureFunds(i, asset, amount, opts) {
      check(i);
      checkAsset(asset);
      const plan = await f.planFunding(i, asset, amount);
      if (plan.deposit === 0n) return { funded: false, plan };
      const { ticket } = await f.fundAndWait(i, asset, plan.deposit, { ...opts, intent: opts?.intent ?? fundingIntent(plan, i) });
      return { funded: true, plan, ticket };
    },
  };
}
