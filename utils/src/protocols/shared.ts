import { BaseError, ContractFunctionRevertedError, erc20Abi, formatUnits, getAddress, maxUint256, type Hex, type PublicClient } from 'viem';

import type { ActionOptions, Address, PlannedSignature, SignIntent } from '../api.ts';
import { readBalancesOnce } from '../live/quickList.ts';
import { testTokenAbi } from './abis.ts';
import { MAIN_ACCOUNT, type ActionResult, type CallSpend, type ProtocolContext, type SendCallsOpts, type SubWalletCall, type TokenAmount } from './types.ts';

/** Helpers every live adapter can use. All reads go through ctx.client (unbatched): they name a sub-wallet. */

// ------------------------------------------------------------------ sending: one action, one transaction

/** What one token of an action spends (ctx.sendCalls `spends`). */
export type TokenSpend = CallSpend;

/** BNB a self-paying account keeps back when it spends native BNB (the demo's and older callers' fallback). */
export const SELF_PAID_BNB_KEEP = 300_000_000_000_000n; // 0.0003 BNB

/**
 * Sends every call of one action as ONE transaction (one sheet, one fee: ctx.sendCalls, which SNAP!'s sponsor pays and
 * the account pays back in USDC or WBNB). Returns the transaction hashes: one, unless the core had to split a batch
 * over the sponsor's limits (or MAIN_ACCOUNT, whose calls the core sends one by one from the main key).
 */
export async function sendAll(ctx: ProtocolContext, subWallet: number, calls: SubWalletCall[], opts?: SendCallsOpts): Promise<Hex[]> {
  if (!calls.length) return [];
  try {
    const r = await ctx.sendCalls(subWallet, calls, opts);
    return r.hashes?.length ? [...new Set(r.hashes)] : [r.hash];
  } catch (e) {
    // The sponsor's simulation names the call and the contract's reason: keep the reason, for the adapters' mappers.
    if (e instanceof Error && /^The batch would fail: /i.test(e.message)) e.message = unbatched(e.message);
    throw e;
  }
}

/** True when this account's network fees need none of its BNB (SNAP! pays them, or the gas account does). */
export const gasless = (ctx: ProtocolContext, subWallet: number): boolean => ctx.gasless(subWallet);

/**
 * The "Low on BNB" alert for an account SNAP! can't pay fees for right now (ctx.gasless false). The main account
 * never uses the sponsor: it pays in BNB, or from the gas account with "Cover network fees automatically" on (that
 * is what gasless means for it). For another account it means the sponsor didn't answer, so USDC can't pay either:
 * only its own BNB can.
 */
export function lowGasAlert(subWallet: number, bnb: bigint): string {
  return subWallet === MAIN_ACCOUNT
    ? `Low on BNB for network fees (${fmt(bnb, 18, 6)} BNB): add BNB to your main address, or turn on Cover network fees automatically in Profile.`
    : `Low on BNB for network fees (${fmt(bnb, 18, 6)} BNB), and SNAP! can't send for this account right now: try again in a minute, or add BNB to it.`;
}

/** How much of `token` a "Max" should leave for the network fee: 0 unless it is the only way this account can pay. */
export const feeReserve = (ctx: ProtocolContext, subWallet: number, token: Address | 'native' = 'native'): Promise<bigint> => ctx.feeReserve(subWallet, token);

/**
 * Errors an adapter must not rewrite into its own words: a cancel, a locked wallet, and the core's "nobody can pay the
 * network fee" (the panel shows its own buttons for it, by name).
 */
export const passThrough = (e: unknown) => e instanceof Error && ['UserRejectedError', 'AbortError', 'LockedError', 'NoFeePayerError'].includes(e.name);

/** An exact (or unlimited) ERC-20 approval, as a call to put in an action's batch. */
export const approveCall = (token: Address, spender: Address, amount: bigint): SubWalletCall => ({ address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] });

/**
 * What a batch spends, read off its calls: each exact approval's amount (the spender takes it in the same transaction)
 * and the BNB the calls send. Unlimited approvals say nothing. Good enough for the core's fee choice (spec §1.3).
 */
export function spendsOf(calls: readonly SubWalletCall[]): TokenSpend[] {
  const by = new Map<string, bigint>();
  for (const c of calls) {
    const amount = (c.args as readonly unknown[] | undefined)?.[1];
    if (c.functionName === 'approve' && typeof amount === 'bigint' && amount > 0n && amount < maxUint256 / 2n) by.set(c.address, (by.get(c.address) ?? 0n) + amount);
    if (c.value && c.value > 0n) by.set('native', (by.get('native') ?? 0n) + c.value);
  }
  return [...by].map(([token, amount]) => ({ token: token as Address | 'native', amount }));
}

/** The approval to put first in a batch when the account's allowance is short (one read), or nothing. */
export async function approvalIfShort(ctx: ProtocolContext, subWallet: number, token: Address, spender: Address, amount: bigint): Promise<SubWalletCall[]> {
  const allowance = await ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [ctx.address(subWallet), spender] });
  return allowance >= amount ? [] : [approveCall(token, spender, amount === maxUint256 ? maxUint256 : amount)];
}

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

/** Balances of `tokens` at the account, in one unbatched multicall (one round trip through the mixnet). */
export async function readTokens(ctx: ProtocolContext, subWallet: number, tokens: readonly TokenInfo[], usd?: (t: TokenInfo, amount: bigint) => number | null): Promise<TokenAmount[]> {
  const owner = ctx.address(subWallet);
  const amounts = await balancesAt(ctx.client, owner, tokens);
  return tokens.map((t, i): TokenAmount => {
    const amount = amounts[i]!;
    return { symbol: t.symbol, token: t.address, decimals: t.decimals, amount, usd: usd ? usd(t, amount) : null, testOnly: t.testOnly };
  });
}

/** The planned step for an approval that is skipped when the allowance is already enough. */
export const approveStep = (token: Address, label = 'Allow'): PlannedSignature => ({ label, functionName: 'approve', contract: token, optional: true });

/**
 * Approves `spender` for exactly `amount` (not unlimited) when the account's allowance is below it, as a transaction
 * of its own. Returns the hash when it sent one. Prefer approvalIfShort + sendAll: the approval then rides in the
 * action's own transaction.
 */
export async function ensureAllowance(ctx: ProtocolContext, subWallet: number, token: Address, spender: Address, amount: bigint, opts?: ActionOptions): Promise<`0x${string}` | undefined> {
  const [hash] = await sendAll(ctx, subWallet, await approvalIfShort(ctx, subWallet, token, spender, amount), opts);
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
    private: ['Any link to you: the account mints them itself, from a public faucet anyone can call'],
    public: [`That this account minted ${what} from ${f.protocol}'s test faucet`],
    steps: [{ label: 'Get test tokens', functionName: f.method, contract: f.address }],
  };
}

/** Mints `amount` of a protocol's test token to the sub-wallet from its public faucet. */
export async function claimTestToken(ctx: ProtocolContext, subWallet: number, f: TestTokenFaucet, amount: bigint, opts?: ActionOptions): Promise<ActionResult> {
  const to = ctx.address(subWallet);
  const o: ActionOptions = { ...opts, intent: opts?.intent ?? testTokenIntent(f, amount, { address: to }) };
  const hashes = await sendAll(ctx, subWallet, [{ address: f.address, abi: testTokenAbi, functionName: f.method, args: [to, amount] }], o);
  return { hashes, detail: `Got ${fmt(amount, f.decimals)} ${f.symbol} (test tokens)` };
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
    return unbatched(e.shortMessage);
  }
  return unbatched(e instanceof Error ? e.message : String(e));
}

/** The reason inside the sponsor's "The batch would fail: call N reverted: <reason>" (the action itself would fail). */
export const unbatched = (message: string) => message.replace(/^The batch would fail: (?:call \d+ reverted: )?/i, '') || message;

/** Checksums an address typed in any case (addresses copied from docs are often all lower case). */
export const addr = (a: string): Address => getAddress(a.toLowerCase());

/** A state with the sub-wallet's balances of `tokens` and no positions: where each adapter's state() starts. */
export async function basicState(ctx: ProtocolContext, subWallet: number, tokens: readonly TokenInfo[]) {
  return { subWallet, address: ctx.address(subWallet), balances: await readTokens(ctx, subWallet, tokens), positions: [], at: Date.now() };
}
