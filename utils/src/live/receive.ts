import { concat, createWalletClient, getAddress, parseEventLogs, parseGwei, type HDAccount } from 'viem';
import { bscTestnet } from 'viem/chains';

import type { ActionOptions, Address, AssetSymbol, Hex, ReceiveAddress, SubWalletRule, TxResult } from '../api.ts';
import { ASSETS, CHAIN_ID, CONTRACTS, assetOf, relayOf } from '../chain.ts';
import { fundingAmountText } from '../funding.ts';
import { PLACEHOLDER_HANDLE } from '../confirm.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { priceFeedAbi, snapRelayAbi, snapRulesAbi, snapSubAccountAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';
import { holdingsOf } from './holdings.ts';
import { bindingOf, depositIn, relayInfo, relayLater, relayTickets, wrapRate, type StoredTicket } from './relay.ts';
import type { Zama } from './zama.ts';

/**
 * Private receive sweeps and secret sub-wallet rules, live (docs/ARCHITECTURE.md, sections 5 and 5.1).
 *
 * Sweep: a one-time receive address has no BNB. It signs an EIP-7702 authorization (delegating to SnapSubAccount)
 * and an EIP-712 sweep order; the SNAP! backend sends both in one transaction and takes the fee the order caps.
 * The funds go into the relay as a new voucher locked to the main account, and the relay ticket recorded here is
 * brought home by the existing relayStatus(), like any sub-wallet return.
 *
 * Rules: a sub-wallet delegates to SnapSubAccount itself (it has the 0.001 BNB the relay sends with a payout),
 * then creates an encrypted stop in SnapRules and registers the one call the keeper may make when it fires.
 */

const SUB_ACCOUNT = getAddress(deployment.subAccount);
/** Earlier SnapSubAccount code an address may still run: its sweep and rule entry points are unchanged, so it still works. */
const SUB_ACCOUNT_CODES = [SUB_ACCOUNT, ...((deployment as { subAccountPrevious?: string[] }).subAccountPrevious ?? []).map((a) => getAddress(a))].map((a) =>
  concat(['0xef0100', a]).toLowerCase(),
);
const RULES = getAddress(deployment.rules);
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
/**
 * The most the backend may take for sending a USDC sweep, in confidential units (0.3 USDC). The backend takes the
 * whole cap, so nothing is left behind at the one-time address; it refuses caps below its own minimum.
 */
export const SWEEP_FEE = 300_000n;

/**
 * The sweep fee cap for `asset`, in its confidential units: SWEEP_FEE for USDC, 3/10 of the relay's fee for any
 * other asset (each relay's fee is worth about 1 USD, so this is about the same 0.3 USD; the backend wants at least
 * a fifth of the relay fee, backend/src/relays.ts minSweepFee). 0 when the relay has no fee: the backend refuses
 * to sponsor those sweeps.
 */
export function sweepFeeOf(asset: AssetSymbol, relayFee: bigint): bigint {
  if (asset === 'USDC') return SWEEP_FEE;
  return relayFee > 0n ? (relayFee * 3n + 9n) / 10n : 0n;
}

/** The sweep fee cap from the deployed relay fee (no chain read): for status checks, not for an order. */
const listedSweepFee = (asset: AssetSymbol) => sweepFeeOf(asset, relayOf(asset)?.fee ?? 0n);
/** How long a signed sweep order stays valid. */
const ORDER_SECONDS = 3_600;
/** BNB testnet nodes refuse a tip below 0.1 gwei (contracts/scripts/check-7702.ts). */
const MIN_TIP = parseGwei('0.2');
/** A self-sent type-4 transaction to itself: 21,000 + 25,000 per authorization + the delegate's empty receive(). */
const DELEGATE_GAS = 100_000n;
const PRICE_DECIMALS = 1e8; // PriceFeed prices have 8 decimals

const sweepTypes = {
  Sweep: [
    { name: 'relay', type: 'address' },
    { name: 'submitter', type: 'address' },
    { name: 'wrap', type: 'bool' },
    { name: 'amount', type: 'uint256' },
    { name: 'encryptedAmount', type: 'bytes32' },
    { name: 'encryptedLock', type: 'bytes32' },
    { name: 'maxFee', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/**
 * A relay ticket for a sweep: relay.ts's StoredTicket (same list, `snap:relay:<main>`, same format), so
 * relayStatus() and transfers() handle it unchanged: direction 'to-main', withdrawn by the main account with the
 * voucher's secret. It has `receive` (the receive address index) where a sub-wallet return has `subWallet`.
 */
export type ReceiveTicket = StoredTicket & { direction: 'to-main'; receive: number };

export type { SubWalletRule } from '../api.ts';

interface StoredRule {
  ruleId: string;
  subWallet: number;
  marketId: number;
  price: number;
  below: boolean;
  target: Address;
  data: Hex;
  createdAt: number;
  hash: Hex;
}

/** Zama with typed inputs (a rule needs an ebool); see the note in createSubWalletRules. */
type TypedZama = Zama & {
  encryptTyped?: (
    contract: Address,
    user: Address,
    values: { type: 'euint64' | 'ebool'; value: bigint | boolean }[],
  ) => Promise<{ handles: Hex[]; inputProof: Hex }>;
};
/** Zama.encrypt taking booleans as ebool, as live/perps.ts needs too (see live/zama.ts). */
type MixedEncrypt = (contract: Address, user: Address, values: (bigint | boolean)[]) => Promise<{ handles: Hex[]; inputProof: Hex }>;

/** Signs an EIP-7702 authorization to SnapSubAccount. Local (HD) accounts always can. */
function authorize(account: HDAccount, nonce: number) {
  if (!account.signAuthorization) throw new Error('This account cannot sign EIP-7702 authorizations');
  return account.signAuthorization({ chainId: CHAIN_ID, contractAddress: SUB_ACCOUNT, nonce });
}

const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
const randomNonce = () => crypto.getRandomValues(new BigUint64Array(1))[0]!;

/** Whether `address` runs SnapSubAccount (the current code or an earlier one); throws if it runs other code. */
async function isDelegated(d: LiveModuleDeps, address: Address) {
  const code = ((await d.soloClient.getCode({ address })) ?? '0x').toLowerCase();
  if (code === '0x') return false;
  if (SUB_ACCOUNT_CODES.includes(code)) return true;
  throw new Error(`${address} already runs other code; SNAP! won't replace it`);
}

export function createReceive(d: LiveModuleDeps) {
  const tickets = relayTickets(d);
  const isReceive = (t: StoredTicket, index?: number): t is ReceiveTicket => t.receive !== undefined && (index === undefined || t.receive === index);

  /**
   * What a receive address holds of every asset: public underlying units and (decrypted, it reads its own)
   * confidential units. One eth_call naming this address alone (unbatched), then one decryption pass
   * (live/holdings.ts), however many assets there are.
   */
  function holdings(account: HDAccount) {
    return holdingsOf(d, account, Object.values(ASSETS));
  }

  /** One sweep of the address's public funds (wrapped on the way) or of its confidential funds. */
  /** The sweep fee cap of `asset` from its relay's fee on-chain (reads name only the relay). */
  async function sweepFee(asset: AssetSymbol): Promise<bigint> {
    if (asset === 'USDC') return SWEEP_FEE;
    const fee = await d.publicClient.readContract({ address: relayInfo(asset).address, abi: snapRelayAbi, functionName: 'relayFee' });
    return sweepFeeOf(asset, fee);
  }

  async function sweepOne(index: number, account: HDAccount, asset: AssetSymbol, fee: bigint, wrap: boolean, held: bigint, opts?: ActionOptions): Promise<TxResult> {
    const relay = relayInfo(asset).address;
    const a = assetOf(asset);
    const rate = wrapRate(asset);
    const main = d.session().main.address;
    // The contract wraps `amount` (public units) after paying the fee, or deposits confidential funds as they
    // are after a confidential fee; the deposit must not exceed what is left, or it moves zero.
    const maxFee = wrap ? fee * rate : fee;
    const wrapAmount = wrap ? ((held - maxFee) / rate) * rate : 0n;
    const deposit = wrap ? wrapAmount / rate : held - fee;
    if (deposit <= 0n) throw new Error(`Too little ${asset} to sweep: the amount does not cover the fee`);

    const submitter = (await d.publicClient.readContract({ address: relay, abi: snapRelayAbi, functionName: 'submitter' })) as Address;
    const terms = { relay, submitter: getAddress(submitter), wrap, amount: wrapAmount, maxFee, nonce: randomNonce(), deadline: BigInt(Math.floor(Date.now() / 1000) + ORDER_SECONDS) };
    const typed = (encryptedAmount: Hex, encryptedLock: Hex) => ({
      domain: { name: 'SnapSubAccount', version: '1', chainId: CHAIN_ID, verifyingContract: account.address },
      types: sweepTypes,
      primaryType: 'Sweep' as const,
      message: { ...terms, encryptedAmount, encryptedLock },
    });
    // Asked before the slow encryption: the encrypted fields read "hidden" either way.
    await d.gate.typedData(account, typed(PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE), opts, {
      later: relayLater('to-main'),
      notes: [`The SNAP! server sends this order and pays its network fee; it takes ${fundingAmountText(asset, fee)} ${a.symbol} from the funds for that.`],
    });
    const voucher = await tickets.nextVoucher();
    const lock = d.session().voucherSecret(voucher) ^ bindingOf(relay, main);
    opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount' });
    const { handles, inputProof } = await d.zama.encrypt(relay, account.address, [deposit, lock]);

    opts?.onProgress?.({ step: 'signing' });
    let authorization;
    if (!(await isDelegated(d, account.address))) {
      // Once per address: it lets the address run SnapSubAccount, which only takes signed orders like this one.
      await d.gate.authorization(account, SUB_ACCOUNT, opts);
      // The backend sends and pays (it is not the signer), so the authorization uses the address's own nonce.
      const nonce = await d.soloClient.getTransactionCount({ address: account.address });
      authorization = await authorize(account, nonce);
    }
    const order = { ...terms, encryptedAmount: handles[0]!, encryptedLock: handles[1]! };
    const signature = await account.signTypedData(typed(order.encryptedAmount, order.encryptedLock));

    // Recorded before the backend sends it: if its answer is lost, relayStatus finds the deposit from this record.
    const fromBlock = await d.publicClient.getBlockNumber();
    const t: ReceiveTicket = {
      id: `relay-${voucher}`, direction: 'to-main', receive: index, asset, amount: deposit.toString(), createdAt: Date.now(),
      relay, recipient: main, voucher, depositor: account.address, fromBlock: fromBlock.toString(),
    };
    await tickets.add(t);

    opts?.onProgress?.({ step: 'sending', detail: 'The SNAP! backend sends the sweep and pays its gas' });
    const res = await d.fetch(`${d.backendUrl}/receive/sweep`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: json({ address: account.address, authorization, sweep: order, inputProof, signature }),
    });
    const body = (await res.json().catch(() => ({}))) as { hash?: Hex; error?: string };
    if (!res.ok || !body.hash) {
      // A 4xx is the backend refusing the order, so nothing was sent. Otherwise it may have been: relayStatus finds out.
      if (res.status >= 400 && res.status < 500) await tickets.remove(t.id);
      throw new Error(body.error ?? `The backend answered ${res.status}`);
    }
    await tickets.patch(t.id, { hash: body.hash });

    opts?.onProgress?.({ step: 'confirming' });
    const receipt = await d.soloClient.waitForTransactionReceipt({ hash: body.hash });
    if (receipt.status !== 'success') throw new Error(`The sweep failed: ${body.hash}`);
    const ev = depositIn(receipt.logs, t);
    if (!ev) throw new Error('The sweep did not record a relay deposit');
    await tickets.patch(t.id, { depositIndex: ev.args.index.toString(), depositBlock: receipt.blockNumber.toString() });
    opts?.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
    return { hash: body.hash };
  }

  return {
    /**
     * Moves what receive address `index` holds into the relays, locked to the main account: for each asset with a
     * relay, its public tokens (wrapped on the way) and its confidential ones, one sweep each (USDC first).
     * Resolves when the last sweep is confirmed; the relay tickets (see subWallets.transfers / relayStatus) then
     * bring the funds to the private balance. An asset without a relay, or too little to cover its sweep fee,
     * stays where it is.
     */
    async sweep(index: number, opts?: ActionOptions): Promise<TxResult> {
      const account = d.session().receive(index);
      opts?.onProgress?.({ step: 'decrypting', detail: 'Reading what the address received' });
      const held = (await holdings(account)).filter((h) => h.pub > 0n || h.confidential > 0n);
      const kinds: { asset: AssetSymbol; fee: bigint; wrap: boolean; held: bigint }[] = [];
      const noRelay: AssetSymbol[] = [];
      const tooLittle: AssetSymbol[] = [];
      const fees = await Promise.all(held.map((h) => (relayOf(h.asset.symbol) ? sweepFee(h.asset.symbol) : Promise.resolve(0n))));
      held.forEach((h, i) => {
        const asset = h.asset.symbol;
        const fee = fees[i]!;
        if (!relayOf(asset) || fee === 0n) return void noRelay.push(asset);
        const rate = wrapRate(asset);
        const before = kinds.length;
        // At least one whole unit must be left to deposit once the fee is paid.
        if (h.pub >= (fee + 1n) * rate) kinds.push({ asset, fee, wrap: true, held: h.pub });
        if (h.confidential > fee) kinds.push({ asset, fee, wrap: false, held: h.confidential });
        if (kinds.length === before) tooLittle.push(asset);
      });
      if (kinds.length === 0) {
        if (noRelay.length > 0) throw new Error(`This address received ${noRelay.join(' and ')}, which private receive can't move yet: it has no relay`);
        throw new Error(tooLittle.length > 0 ? 'Too little to sweep: the amount does not cover the fee' : 'Nothing has arrived at this address yet');
      }
      const left = [...noRelay, ...tooLittle];
      if (left.length > 0) {
        opts?.onProgress?.({ step: 'decrypting', detail: `Leaving ${left.join(' and ')} where it is: ${noRelay.length ? "it can't go through a relay yet" : 'too little to cover the fee'}` });
      }
      // USDC first: the backend sends a few sweeps per address, so the most common asset goes before the rest.
      kinds.sort((x, y) => Number(y.asset === 'USDC') - Number(x.asset === 'USDC'));
      let last: TxResult | undefined;
      for (const k of kinds) last = await sweepOne(index, account, k.asset, k.fee, k.wrap, k.held, opts);
      return last!;
    },

    /** waiting: nothing yet. paid: funds to sweep. moving: in the relay. arrived: withdrawn to the main account. */
    async statusOf(index: number): Promise<ReceiveAddress['status']> {
      const mine = (await tickets.all()).filter((t) => isReceive(t, index));
      const held = (await holdings(d.session().receive(index))).filter((h) => relayOf(h.asset.symbol));
      const left = (min: (asset: AssetSymbol) => bigint) => held.some((h) => h.pub / wrapRate(h.asset.symbol) + h.confidential > min(h.asset.symbol));
      if (mine.length === 0) return left(() => 0n) ? 'paid' : 'waiting';
      if (mine.some((t) => !t.done && !t.error)) return 'moving';
      return left(listedSweepFee) ? 'paid' : 'arrived';
    },

    /** The relay tickets of receive address `index` (all of them when omitted). */
    async tickets(index?: number): Promise<ReceiveTicket[]> {
      return (await tickets.all()).filter((t) => isReceive(t, index));
    },
  };
}

/**
 * Secret stops for positions a sub-wallet holds on public protocols.
 *
 * Needs encryption of an ebool (the direction): `Zama.encryptTyped` if present, else `Zama.encrypt` taking booleans
 * as ebool (the same change live/perps.ts needs). Without either, createRule fails in simulation and nothing is sent.
 */
export function createSubWalletRules(d: LiveModuleDeps) {

  /** Delegates sub-wallet `sub` to SnapSubAccount with its own type-4 transaction (it pays: a few cents of BNB). */
  async function ensureDelegated(sub: HDAccount, opts?: ActionOptions) {
    if (await isDelegated(d, sub.address)) return;
    const gasPrice = (await d.publicClient.getGasPrice()) * 2n;
    const fees = { maxFeePerGas: gasPrice > MIN_TIP ? gasPrice : MIN_TIP, maxPriorityFeePerGas: MIN_TIP };
    const balance = await d.soloClient.getBalance({ address: sub.address });
    if (balance < DELEGATE_GAS * fees.maxFeePerGas) {
      throw new Error('The sub-wallet needs a little BNB for gas first: fund it through the relay (the payout brings 0.001 BNB)');
    }
    opts?.onProgress?.({ step: 'signing', detail: 'Turning on rules for this sub-wallet' });
    await d.gate.authorization(sub, SUB_ACCOUNT, opts, {
      fee: DELEGATE_GAS * fees.maxFeePerGas,
      notes: ['The sub-wallet sends this itself, to itself, and pays the network fee in BNB.'],
    });
    // The sub-wallet sends the transaction itself, so its nonce goes up before the authorization is checked.
    const nonce = await d.soloClient.getTransactionCount({ address: sub.address, blockTag: 'pending' });
    const authorization = await authorize(sub, nonce + 1);
    const wallet = createWalletClient({ chain: bscTestnet, transport: d.soloTransport, account: sub });
    opts?.onProgress?.({ step: 'sending' });
    const hash = await wallet.sendTransaction({ authorizationList: [authorization], to: sub.address, gas: DELEGATE_GAS, nonce, ...fees });
    opts?.onProgress?.({ step: 'confirming' });
    const receipt = await d.soloClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !(await isDelegated(d, sub.address))) throw new Error(`Turning on rules failed: ${hash}`);
  }

  return {
    /**
     * Creates a secret stop on sub-wallet `subWalletIndex`: when PriceFeed market `marketId` reaches `price` (USD;
     * at or below it if `below`, at or above it otherwise), the keeper may make one call as the sub-wallet,
     * `action.target` with `action.data` (typically: close the position and send the proceeds back). The price
     * and direction stay encrypted; only "fired" becomes public, when it fires.
     */
    async setStopLoss(
      subWalletIndex: number,
      marketId: number,
      price: number,
      below: boolean,
      action: { target: Address; data: Hex },
      opts?: ActionOptions,
    ): Promise<{ ruleId: bigint } & TxResult> {
      const z = d.zama as TypedZama;
      if (!Number.isFinite(price) || price <= 0) throw new Error('The stop price must be a positive number');
      const threshold = BigInt(Math.round(price * PRICE_DECIMALS));
      if (threshold >= 1n << 64n) throw new Error('The stop price is too large');
      // PriceFeed.latest reverts (RoundNotPosted) for a market it has never priced.
      const known = await d.publicClient
        .readContract({ address: CONTRACTS.priceFeed, abi: priceFeedAbi, functionName: 'latest', args: [BigInt(marketId)] })
        .then(() => true, () => false);
      if (!known) throw new Error(`No price feed for market ${marketId}`);

      const sub = d.session().subWallet(subWalletIndex);
      await ensureDelegated(sub, opts);
      opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the stop price and direction' });
      // [threshold euint64, below ebool], one proof for (SnapRules, the sub-wallet). Typed encryption if this build
      // has it, else Zama.encrypt with a boolean (encrypted as ebool, as perps needs). If neither handles booleans
      // the input proof won't match an ebool and createRule fails in simulation, before anything is sent.
      const { handles, inputProof } = z.encryptTyped
        ? await z.encryptTyped(RULES, sub.address, [
            { type: 'euint64', value: threshold },
            { type: 'ebool', value: below },
          ])
        : await (d.zama.encrypt.bind(d.zama) as MixedEncrypt)(RULES, sub.address, [threshold, below]);
      // A call to itself from its own key: SnapSubAccount creates the rule and registers the action under its id.
      const { hash } = await d.write(sub, {
        address: sub.address,
        abi: snapSubAccountAbi,
        functionName: 'createRule',
        args: [BigInt(marketId), handles[0], handles[1], inputProof, getAddress(action.target), action.data],
      }, opts);
      const receipt = await d.soloClient.getTransactionReceipt({ hash });
      const ev = parseEventLogs({ abi: snapRulesAbi, eventName: 'RuleCreated', logs: receipt.logs }).find(
        (l) => getAddress(l.address) === RULES && getAddress(l.args.subAccount) === sub.address,
      );
      if (!ev) throw new Error('The rule was not recorded');
      const ruleId = ev.args.ruleId;
      const stored: StoredRule = {
        ruleId: ruleId.toString(), subWallet: subWalletIndex, marketId, price, below, target: getAddress(action.target), data: action.data,
        createdAt: Date.now(), hash,
      };
      await d.records.update<StoredRule[]>('subrules', [], (list) => [stored, ...list]);
      return { ruleId, hash };
    },

    /** Rules this wallet created on sub-wallet `subWalletIndex`, newest first, with their state on-chain. */
    async listRules(subWalletIndex: number): Promise<SubWalletRule[]> {
      const sub = d.session().subWallet(subWalletIndex).address;
      const mine = (await d.records.load<StoredRule[]>('subrules', [])).filter((r) => r.subWallet === subWalletIndex);
      return Promise.all(
        mine.map(async (r): Promise<SubWalletRule> => {
          const ruleId = BigInt(r.ruleId);
          const [onChain, action] = await Promise.all([
            d.soloClient.readContract({ address: RULES, abi: snapRulesAbi, functionName: 'rule', args: [ruleId] }),
            d.soloClient.readContract({ address: sub, abi: snapSubAccountAbi, functionName: 'ruleAction', args: [ruleId] }),
          ]);
          // Firing uses up the action; cancelling leaves it registered (it can never run again).
          const state = onChain.active ? 'active' : action.target === ZERO_ADDRESS ? 'fired' : 'cancelled';
          return {
            ruleId, subWallet: r.subWallet, marketId: r.marketId, price: r.price, below: r.below, target: r.target, state,
            createdAt: r.createdAt, hash: r.hash,
          };
        }),
      );
    },

    /** Ends a rule before it fires. The sub-wallet pays the gas. */
    async cancelRule(subWalletIndex: number, ruleId: bigint, opts?: ActionOptions): Promise<TxResult> {
      const sub = d.session().subWallet(subWalletIndex);
      return d.write(sub, { address: RULES, abi: snapRulesAbi, functionName: 'cancel', args: [ruleId] }, opts);
    },
  };
}
