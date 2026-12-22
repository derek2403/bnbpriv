import { concat, createWalletClient, erc20Abi, getAddress, parseEventLogs, parseGwei, type HDAccount } from 'viem';
import { bscTestnet } from 'viem/chains';

import type { ActionOptions, Address, AssetSymbol, Hex, ReceiveAddress, SubWalletRule, TxResult } from '../api.ts';
import { ASSETS, CHAIN_ID, CONTRACTS } from '../chain.ts';
import { PLACEHOLDER_HANDLE } from '../confirm.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, priceFeedAbi, snapRelayAbi, snapRulesAbi, snapSubAccountAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';
import { bindingOf, depositIn, relayInfo, relayLater, relayTickets, type StoredTicket } from './relay.ts';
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
const RULES = getAddress(deployment.rules);
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
/** Only USDC has a relay so far. */
const ASSET: AssetSymbol = 'USDC';
/**
 * The most the backend may take for sending a sweep, in confidential units (0.3 USDC). The backend takes the
 * whole cap, so nothing is left behind at the one-time address; it refuses caps below its own minimum.
 */
export const SWEEP_FEE = 300_000n;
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

/** Whether `address` runs SnapSubAccount; throws if it runs other code. */
async function isDelegated(d: LiveModuleDeps, address: Address) {
  const code = ((await d.soloClient.getCode({ address })) ?? '0x').toLowerCase();
  if (code === '0x') return false;
  if (code === concat(['0xef0100', SUB_ACCOUNT]).toLowerCase()) return true;
  throw new Error(`${address} already runs other code; SNAP! won't replace it`);
}

export function createReceive(d: LiveModuleDeps) {
  const tickets = relayTickets(d);
  const a = ASSETS[ASSET];
  const rate = 10n ** BigInt(a.underlyingDecimals - a.decimals);
  const isReceive = (t: StoredTicket, index?: number): t is ReceiveTicket => t.receive !== undefined && (index === undefined || t.receive === index);

  /**
   * What a receive address holds: public underlying units and (decrypted, it reads its own) confidential units.
   * Every read naming a receive address goes unbatched (deps.ts soloClient), so no request names two of them.
   */
  async function holdings(account: HDAccount) {
    const [pub, handle] = await Promise.all([
      d.soloClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
      d.soloClient.readContract({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [account.address] }) as Promise<Hex>,
    ]);
    const confidential = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(account, a.confidential, [handle]))[0]!;
    return { pub, confidential };
  }

  /** The other assets a receive address holds (public or confidential): they have no relay, so a sweep can't move them. */
  async function otherHoldings(account: HDAccount): Promise<AssetSymbol[]> {
    const out: AssetSymbol[] = [];
    for (const other of Object.values(ASSETS)) {
      if (other.symbol === ASSET) continue;
      const [pub, handle] = await Promise.all([
        d.soloClient.readContract({ address: other.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
        d.soloClient.readContract({ address: other.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [account.address] }) as Promise<Hex>,
      ]);
      const confidential = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(account, other.confidential, [handle]))[0]!;
      if (pub > 0n || confidential > 0n) out.push(other.symbol);
    }
    return out;
  }

  /** One sweep of the address's public funds (wrapped on the way) or of its confidential funds. */
  async function sweepOne(index: number, account: HDAccount, wrap: boolean, held: bigint, opts?: ActionOptions): Promise<TxResult> {
    const relay = relayInfo(ASSET).address;
    const main = d.session().main.address;
    // The contract wraps `amount` (public units) after paying the fee, or deposits confidential funds as they
    // are after a confidential fee; the deposit must not exceed what is left, or it moves zero.
    const maxFee = wrap ? SWEEP_FEE * rate : SWEEP_FEE;
    const wrapAmount = wrap ? ((held - maxFee) / rate) * rate : 0n;
    const deposit = wrap ? wrapAmount / rate : held - SWEEP_FEE;
    if (deposit <= 0n) throw new Error('Too little to sweep: the amount does not cover the fee');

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
      notes: [`The SNAP! server sends this order and pays its network fee; it takes ${Number(SWEEP_FEE) / 10 ** a.decimals} USDC from the funds for that.`],
    });
    const voucher = await tickets.nextVoucher();
    const lock = d.session().voucherSecret(voucher) ^ bindingOf(relay, main);
    opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount and the voucher' });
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
      id: `relay-${voucher}`, direction: 'to-main', receive: index, asset: ASSET, amount: deposit.toString(), createdAt: Date.now(),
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
    opts?.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the bucket to fill and a random delay' });
    return { hash: body.hash };
  }

  return {
    /**
     * Moves what receive address `index` holds into the relay, locked to the main account: public USDC (wrapped
     * on the way) and confidential cUSDC, one sweep each. Resolves when the last sweep is confirmed; the relay
     * ticket (see subWallets.transfers / relayStatus) then brings the funds to the private balance.
     * Only USDC has a relay: other assets at the address are left where they are.
     */
    async sweep(index: number, opts?: ActionOptions): Promise<TxResult> {
      const account = d.session().receive(index);
      opts?.onProgress?.({ step: 'decrypting', detail: 'Reading what the address received' });
      const { pub, confidential } = await holdings(account);
      const others = await otherHoldings(account);
      const kinds: [boolean, bigint][] = [];
      if (pub > SWEEP_FEE * rate) kinds.push([true, pub]);
      if (confidential > SWEEP_FEE) kinds.push([false, confidential]);
      if (kinds.length === 0) {
        if (others.length > 0) {
          throw new Error(`This address received ${others.join(' and ')}, which private receive can't move yet: only USDC goes through the relay so far`);
        }
        throw new Error(pub + confidential > 0n ? 'Too little to sweep: the amount does not cover the fee' : 'Nothing has arrived at this address yet');
      }
      if (others.length > 0) {
        opts?.onProgress?.({ step: 'decrypting', detail: `Moving the USDC only: ${others.join(' and ')} can't go through the relay yet` });
      }
      let last: TxResult | undefined;
      for (const [wrap, held] of kinds) last = await sweepOne(index, account, wrap, held, opts);
      return last!;
    },

    /** waiting: nothing yet. paid: funds to sweep. moving: in the relay. arrived: withdrawn to the main account. */
    async statusOf(index: number): Promise<ReceiveAddress['status']> {
      const mine = (await tickets.all()).filter((t) => isReceive(t, index));
      const { pub, confidential } = await holdings(d.session().receive(index));
      const left = pub / rate + confidential;
      if (mine.length === 0) return left > 0n ? 'paid' : 'waiting';
      if (mine.some((t) => !t.done && !t.error)) return 'moving';
      return left > SWEEP_FEE ? 'paid' : 'arrived';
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
