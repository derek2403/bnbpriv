// Sends sweeps that one-time receive addresses signed (docs/ARCHITECTURE.md, section 5.1). A receive address has
// no BNB, so it signs an EIP-7702 authorization (delegating to SnapSubAccount) and an EIP-712 sweep order, and the
// backend sends both in one sponsored type-4 transaction calling `sweepToRelay`. The order moves the funds into a
// SnapRelay as a new voucher locked to the owner's main account; the backend takes the fee the order capped. The
// backend learns which receive addresses it swept, never whose they are or which relay withdrawal follows.
import { confidentialAssetAbi, snapRelayAbi, snapSubAccountAbi } from '@snap/utils/generated/abis';
import {
  concat,
  erc20Abi,
  getAddress,
  isAddress,
  isAddressEqual,
  isHex,
  parseEventLogs,
  recoverTypedDataAddress,
  zeroAddress,
  type Address,
  type Hex,
  type SignedAuthorization,
} from 'viem';
import { recoverAuthorizationAddress } from 'viem/utils';

import { account, publicClient, snapDeployment } from './config.ts';
import { giveBackCount, MAX_UINT64, parseUint } from './guards.ts';
import { checking, checkUserBacklog, RequestError, unreserve, USER_TAG } from './relay.ts';
import { keepReserve, log, neverSent, Reverted, send } from './tx.ts';

const CHAIN_ID = 97;
const ZERO_HANDLE = `0x${'0'.repeat(64)}`;
/** The least fee the backend sweeps for, in the relay token's units (0.2 USDC): its gas, with some margin. */
const MIN_FEE = BigInt(process.env.SWEEP_MIN_FEE || 200_000);
/**
 * Gas limit of a first sweep (the one carrying the authorization), whose estimate can't always be trusted (see
 * below). Only gas used is paid, but a cap keeps a bad estimate from costing more than a real sweep could. A
 * sweep used up to 1.95M gas in the contract tests (the wrapping kind), so 2M would leave no margin at all.
 */
const MAX_FIRST_GAS = BigInt(process.env.SWEEP_FIRST_GAS || 3_000_000);
/** Intrinsic gas of one authorization (EIP-7702), which estimates under a state override don't include. */
const AUTH_GAS = 25_000n;

/** Addresses with a sweep in flight, sweeps in the last hour, and sweeps per address since the backend started. */
const inFlight = new Set<Address>();
const recent: number[] = [];
const perAddress = new Map<Address, number>();
const MAX_PER_HOUR = 60;
/**
 * A one-time address needs a sweep or two. A sweep of confidential funds pays its fee as a confidential transfer,
 * which moves zero if the address is short, so the backend can't check it before paying gas: it caps them.
 */
const MAX_PER_ADDRESS = 4;
/**
 * Addresses not served again: a sweep of theirs ran without moving anything (no Swept event) or paid no fee. The
 * backend paid gas for nothing once; it doesn't twice.
 */
const refused = new Set<Address>();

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

/** What the app posts to /receive/sweep. Numbers are decimal strings. */
export interface SignedSweep {
  /** The receive address (the EOA that signed). */
  address: Address;
  /** Its EIP-7702 authorization to SnapSubAccount; omitted once the address is delegated. */
  authorization?: { address: Address; chainId: number | string; nonce: number | string; r: Hex; s: Hex; yParity: number | string };
  sweep: {
    relay: Address;
    submitter: Address;
    wrap: boolean;
    amount: string;
    encryptedAmount: Hex;
    encryptedLock: Hex;
    maxFee: string;
    nonce: string;
    deadline: string;
  };
  inputProof: Hex;
  signature: Hex;
}

const isBytes32 = (v: unknown): v is Hex => isHex(v) && v.length === 66;

/** Underlying ERC-20 of each relay's token, and its wrap rate (underlying units per token unit), read once. */
const underlyings = new Map<Address, { token: Address; underlying: Address; rate: bigint }>();
async function relayTokens(relay: Address) {
  let t = underlyings.get(relay);
  if (!t) {
    const token = getAddress(await publicClient.readContract({ address: relay, abi: snapRelayAbi, functionName: 'token' }));
    const [underlying, rate] = await Promise.all([
      publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'underlying' }),
      publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'rate' }),
    ]);
    t = { token, underlying: getAddress(underlying), rate: BigInt(rate) };
    underlyings.set(relay, t);
  }
  return t;
}

/** The delegate's runtime code, read once: used to simulate a sweep as if the address were already delegated. */
let delegateCode: Hex | undefined;

export async function submitSweep(body: unknown): Promise<{ hash: Hex }> {
  const delegate = snapDeployment?.subAccount ? getAddress(snapDeployment.subAccount) : undefined;
  if (!delegate) throw new RequestError('Private receive is not deployed yet', 503);
  const b = body as Partial<SignedSweep> | null;
  const s = b?.sweep;
  if (!b || !s || !isAddress(String(b.address)) || !isAddress(String(s.relay)) || !isAddress(String(s.submitter))) {
    throw new RequestError('Malformed sweep');
  }
  if (!isBytes32(s.encryptedAmount) || !isBytes32(s.encryptedLock) || !isHex(b.inputProof) || !isHex(b.signature)) {
    throw new RequestError('Malformed sweep');
  }
  const address = getAddress(b.address!);
  const order = {
    relay: getAddress(s.relay),
    submitter: getAddress(s.submitter),
    wrap: s.wrap === true,
    amount: parseUint(s.amount, 'amount'),
    encryptedAmount: s.encryptedAmount,
    encryptedLock: s.encryptedLock,
    // A confidential sweep pays its fee as a 64-bit confidential amount: a larger cap could only revert.
    maxFee: parseUint(s.maxFee, 'fee cap', s.wrap === true ? undefined : MAX_UINT64),
    nonce: parseUint(s.nonce, 'nonce'),
    deadline: parseUint(s.deadline, 'deadline'),
  };

  // The order: one of our relays, for us (or anyone) to send, not about to expire.
  if (!Object.values(snapDeployment?.relay ?? {}).some((r) => isAddressEqual(r.address, order.relay))) {
    throw new RequestError('Not a SNAP! relay');
  }
  if (order.submitter !== zeroAddress && !isAddressEqual(order.submitter, account.address)) {
    throw new RequestError('The order names another submitter');
  }
  if (order.deadline < BigInt(Math.floor(Date.now() / 1000)) + 60n) throw new RequestError('Deadline too soon');
  // The backend takes the whole cap it was offered, so no dust is left behind at the one-time address.
  const fee = order.maxFee;
  if (order.wrap && order.amount === 0n) throw new RequestError('Nothing to sweep');

  // Rate limits, as for relayed withdrawals (relay.ts). Every slot is reserved before the first await, so
  // requests arriving together can't all pass the checks (two sweeps for one address would pay gas for nothing,
  // or carry an authorization that no longer applies). They are given back if the request is refused before
  // anything is sent.
  if (refused.has(address)) throw new RequestError('This address is no longer served: an earlier sweep of it moved nothing or paid no fee', 403);
  checkUserBacklog();
  await keepReserve('urgent');
  if (inFlight.has(address)) throw new RequestError('A sweep for this address is already in flight', 429);
  if ((perAddress.get(address) ?? 0) >= MAX_PER_ADDRESS) throw new RequestError('This address has had all the sweeps it can', 429);
  const now = Date.now();
  while (recent.length && now - recent[0]! > 3_600_000) recent.shift();
  if (recent.length >= MAX_PER_HOUR) throw new RequestError('Too many sweeps, try again later', 429);
  const leave = checking.enter();
  inFlight.add(address);
  recent.push(now);
  perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
  let sent = false;
  try {
    // A fee worth the gas. MIN_FEE is in token units; a wrapping order caps its fee in underlying units.
    const { token, underlying, rate } = await relayTokens(order.relay);
    const minFee = order.wrap ? MIN_FEE * rate : MIN_FEE;
    if (fee < minFee) throw new RequestError(`The fee cap must be at least ${minFee} (${order.wrap ? 'underlying' : 'token'} units)`);

    const signer = await recoverTypedDataAddress({
      domain: { name: 'SnapSubAccount', version: '1', chainId: CHAIN_ID, verifyingContract: address },
      types: sweepTypes,
      primaryType: 'Sweep',
      message: order,
      signature: b.signature!,
    }).catch(() => zeroAddress);
    if (!isAddressEqual(signer, address)) throw new RequestError('The sweep is not signed by the receive address');

    // Delegation: exactly ours already, or none yet and a valid authorization to SnapSubAccount for the address's
    // current nonce. An address delegated to other code is refused: that code, not ours, would run the sweep.
    const code = ((await publicClient.getCode({ address })) ?? '0x').toLowerCase();
    const designator = concat(['0xef0100', delegate]).toLowerCase();
    const delegated = code === designator;
    let authorization: SignedAuthorization | undefined;
    if (!delegated) {
      if (code.startsWith('0xef0100')) throw new RequestError('The address is delegated to other code than SnapSubAccount');
      if (code !== '0x') throw new RequestError('The address is a contract');
      const a = b.authorization;
      if (!a || !isAddress(String(a.address)) || !isBytes32(a.r) || !isBytes32(a.s)) {
        throw new RequestError('The address is not delegated yet: an EIP-7702 authorization is required');
      }
      authorization = {
        address: getAddress(a.address),
        chainId: Number(a.chainId),
        nonce: Number(a.nonce),
        r: a.r,
        s: a.s,
        yParity: Number(a.yParity),
      };
      if (authorization.chainId !== CHAIN_ID) throw new RequestError('The authorization is for another chain');
      if (!isAddressEqual(authorization.address, delegate)) throw new RequestError('The authorization delegates to the wrong code');
      if (authorization.yParity !== 0 && authorization.yParity !== 1) throw new RequestError('Malformed authorization');
      const nonce = await publicClient.getTransactionCount({ address });
      if (authorization.nonce !== nonce) throw new RequestError(`The authorization is for nonce ${authorization.nonce}, the address is at ${nonce}`);
      const authSigner = await recoverAuthorizationAddress({ authorization }).catch(() => zeroAddress);
      if (!isAddressEqual(authSigner, address)) throw new RequestError('The authorization is not signed by the receive address');
    }

    // The funds: public tokens covering the wrap and the fee, or a confidential balance at all.
    if (order.wrap) {
      const held = await publicClient.readContract({ address: underlying, abi: erc20Abi, functionName: 'balanceOf', args: [address] });
      if (held < order.amount + fee) throw new RequestError('The address holds less than the order sweeps');
    } else {
      const handle = await publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [address] });
      if (handle === ZERO_HANDLE) throw new RequestError('The address holds no confidential tokens');
    }

    // Simulate first, so a bad order costs no gas. An address not yet delegated is simulated with the delegate's
    // code in place, which is what the authorization does.
    const call = { address, abi: snapSubAccountAbi, functionName: 'sweepToRelay', args: [order, fee, b.inputProof!, b.signature!] } as const;
    delegateCode ??= await publicClient.getCode({ address: delegate });
    const stateOverride = delegated ? undefined : [{ address, code: delegateCode }];
    // Some public nodes ignore state overrides: a call to a not-yet-delegated address then reaches an empty
    // account and "succeeds" doing nothing, and its gas estimate is just the calldata. Check the override took
    // effect (a view of the delegate code answers) before trusting the simulation.
    const overrideWorks = delegated
      ? true
      : await publicClient
          .readContract({ address, abi: snapSubAccountAbi, functionName: 'nonceUsed', args: [0n], stateOverride })
          .then(() => true, () => false);
    if (overrideWorks) {
      try {
        await publicClient.simulateContract({ ...call, account, stateOverride });
      } catch (error) {
        throw new RequestError(`The sweep would fail: ${(error as { shortMessage?: string }).shortMessage ?? 'simulation failed'}`);
      }
    } else {
      log(`sweep for ${address.slice(0, 8)}…: this RPC ignores state overrides, sending without a simulation`);
    }
    let gas: bigint | undefined;
    if (authorization) {
      // Estimates can't be trusted here (see above), and only gas used is paid: the cap, unless a trusted
      // estimate (one well above the bare calldata) says less is enough.
      const estimate = overrideWorks ? await publicClient.estimateContractGas({ ...call, account, stateOverride }).catch(() => undefined) : undefined;
      if (estimate && estimate + AUTH_GAS > MAX_FIRST_GAS) throw new RequestError('This sweep would cost more gas than the backend sponsors');
      const padded = estimate && estimate > 500_000n ? (estimate * 13n) / 10n + AUTH_GAS : MAX_FIRST_GAS;
      gas = padded < MAX_FIRST_GAS ? padded : MAX_FIRST_GAS;
    }

    leave(); // the checks are done: sending waits in the queue, not here
    sent = true;
    const receipt = await send({ ...call, authorizationList: authorization ? [authorization] : undefined, gas }, 'urgent', USER_TAG);
    // A call to an address whose authorization did not apply (its nonce moved meanwhile) reaches no code and
    // "succeeds" doing nothing: only a Swept event from the address itself means the funds moved. Its fee is
    // what the order let us take; zero means the sweep paid for nothing.
    const swept = parseEventLogs({ abi: snapSubAccountAbi, eventName: 'Swept', logs: receipt.logs }).find((l) => isAddressEqual(l.address, address));
    if (!swept) {
      refused.add(address);
      throw new RequestError(`The sweep did not run (no Swept event in ${receipt.transactionHash}); this address is no longer served`, 409);
    }
    if (swept.args.fee === 0n) {
      refused.add(address);
      log(`sweep for ${address.slice(0, 8)}… paid no fee: the address is no longer served`);
    }
    log(`swept ${address.slice(0, 8)}… into the relay (${order.wrap ? 'public, wrapped' : 'confidential'}${authorization ? ', delegated' : ''}), fee ${swept.args.fee}`);
    return { hash: receipt.transactionHash };
  } catch (error) {
    // Refused before anything reached the network: it cost nothing, so it doesn't count against the limits.
    if (!sent || neverSent(error)) {
      unreserve(recent, now);
      giveBackCount(perAddress, address);
    }
    // Reverted on-chain (sent without a simulation, or the state moved): it cost gas, so never again.
    if (error instanceof Reverted) refused.add(address);
    throw error;
  } finally {
    leave();
    inFlight.delete(address);
  }
}
