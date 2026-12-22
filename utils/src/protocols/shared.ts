import { BaseError, ContractFunctionRevertedError, erc20Abi, formatUnits, getAddress, maxUint256, type PublicClient } from 'viem';

import type { ActionOptions, Address, PlannedSignature, SignIntent } from '../api.ts';
import { readBalancesOnce } from '../live/quickList.ts';
import { testTokenAbi } from './abis.ts';
import type { ActionResult, ProtocolContext, TokenAmount } from './types.ts';

/** Helpers every live adapter can use. All reads go through ctx.client (unbatched): they name a sub-wallet. */

/** A token an adapter shows or moves. `address` undefined means native BNB. */
export interface TokenInfo {
  symbol: string;
  address?: Address;
  decimals: number;
  /** A test token from a protocol's own faucet (worthless, not returnable through the relay). */
  testOnly?: boolean;
}

export const NATIVE_BNB: TokenInfo = { symbol: 'BNB', decimals: 18 };

/** "12.34" from raw units, trimmed to `max` decimals. */
export function fmt(amount: bigint, decimals: number, max = 4): string {
  const s = formatUnits(amount, decimals);
  const [whole, frac = ''] = s.split('.');
  const f = frac.slice(0, max).replace(/0+$/, '');
  return `${BigInt(whole!).toLocaleString('en-US')}${f ? `.${f}` : ''}`;
}

/**
 * Balances of `tokens` at `owner` (address undefined: native BNB, through Multicall3's getEthBalance) in one eth_call.
 * Pass the unbatched client (ctx.client): the multicall then names this one address and nothing else, so it links
 * nothing for the RPC provider, and twenty tokens cost one round trip through the mixnet instead of twenty.
 * A token whose balanceOf reverts (a broken pasted token) reads as 0 rather than failing the rest.
 */
export async function balancesAt(client: PublicClient, owner: Address, tokens: readonly { address?: Address }[]): Promise<bigint[]> {
  const multicall = client.chain?.contracts?.multicall3?.address as Address | undefined;
  const raw = await readBalancesOnce(client, owner, tokens.map((t) => t.address), multicall);
  return raw.map((r) => r ?? 0n);
}

/** Balances of `tokens` at the sub-wallet, one unbatched read each. */
export async function readTokens(ctx: ProtocolContext, subWallet: number, tokens: readonly TokenInfo[], usd?: (t: TokenInfo, amount: bigint) => number | null): Promise<TokenAmount[]> {
  const owner = ctx.address(subWallet);
  return Promise.all(
    tokens.map(async (t): Promise<TokenAmount> => {
      const amount = t.address
        ? await ctx.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
        : await ctx.client.getBalance({ address: owner });
      return { symbol: t.symbol, token: t.address, decimals: t.decimals, amount, usd: usd ? usd(t, amount) : null, testOnly: t.testOnly };
    }),
  );
}

/** The planned step for an approval that is skipped when the allowance is already enough. */
export const approveStep = (token: Address, label = 'Allow'): PlannedSignature => ({ label, functionName: 'approve', contract: token, optional: true });

/**
 * Approves `spender` for exactly `amount` (not unlimited) when the sub-wallet's allowance is below it. Returns the
 * hash when it sent one. Pass the same opts (intent) as the action, with approveStep(token) in its steps.
 */
export async function ensureAllowance(ctx: ProtocolContext, subWallet: number, token: Address, spender: Address, amount: bigint, opts?: ActionOptions): Promise<`0x${string}` | undefined> {
  const owner = ctx.address(subWallet);
  const allowance = await ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] });
  if (allowance >= amount) return undefined;
  const { hash } = await ctx.send(subWallet, { address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount === maxUint256 ? maxUint256 : amount] }, opts);
  return hash;
}

/** A protocol's public test-token faucet on the token itself (testnet only). */
export interface TestTokenFaucet extends TokenInfo {
  address: Address;
  /** `allocateTo(to, amount)` (Venus, Predict.fun mocks) or `mint(to, amount)` (TestAsset, USDCMock). */
  method: 'allocateTo' | 'mint';
  /** Whose faucet, for the sheet, e.g. "Venus". */
  protocol: string;
}

/** The sheet for claiming free test tokens: what it is, and that it is public and worthless. */
export function testTokenIntent(f: TestTokenFaucet, amount: bigint, wallet: { label?: string; address: Address }): SignIntent {
  const what = `${fmt(amount, f.decimals)} ${f.symbol}`;
  return {
    title: `Get ${what} of test tokens from ${f.protocol}`,
    rows: [
      { label: 'Token', value: `${f.symbol} · ${getAddress(f.address)}` },
      { label: 'Amount', value: what },
      { label: 'To', value: wallet.label ? `${wallet.label} · ${wallet.address}` : wallet.address },
    ],
    private: ['Any link to you: the sub-wallet mints them itself, from a public faucet anyone can call'],
    public: [`That this sub-wallet minted ${what} from ${f.protocol}'s test faucet`],
    feePayer: 'Paid by the sub-wallet, in BNB',
    steps: [{ label: 'Get test tokens', functionName: f.method, contract: f.address }],
  };
}

/** Mints `amount` of a protocol's test token to the sub-wallet from its public faucet. */
export async function claimTestToken(ctx: ProtocolContext, subWallet: number, f: TestTokenFaucet, amount: bigint, opts?: ActionOptions): Promise<ActionResult> {
  const to = ctx.address(subWallet);
  const o: ActionOptions = { ...opts, intent: opts?.intent ?? testTokenIntent(f, amount, { address: to }) };
  const { hash } = await ctx.send(subWallet, { address: f.address, abi: testTokenAbi, functionName: f.method, args: [to, amount] }, o);
  return { hashes: [hash], detail: `Got ${fmt(amount, f.decimals)} ${f.symbol} (test tokens)` };
}

/** A unix deadline `seconds` from now. */
export const deadline = (seconds = 600) => BigInt(Math.floor(Date.now() / 1000) + seconds);

/** The least acceptable output for `slippageBps` (100 = 1%). */
export const minOut = (amount: bigint, slippageBps: number) => (amount * BigInt(10_000 - Math.round(slippageBps))) / 10_000n;

/** A revert or RPC error in plain words (the contract's reason when there is one). */
export function plainError(e: unknown): string {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (revert?.reason) return revert.reason;
    if (revert?.data?.errorName) return revert.data.errorName;
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Checksums an address typed in any case (addresses copied from docs are often all lower case). */
export const addr = (a: string): Address => getAddress(a.toLowerCase());

/** A state with the sub-wallet's balances of `tokens` and no positions: where each adapter's state() starts. */
export async function basicState(ctx: ProtocolContext, subWallet: number, tokens: readonly TokenInfo[]) {
  return { subWallet, address: ctx.address(subWallet), balances: await readTokens(ctx, subWallet, tokens), positions: [], at: Date.now() };
}
