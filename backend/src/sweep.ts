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
import { RequestError } from './relay.ts';
import { log, send } from './tx.ts';

const CHAIN_ID = 97;
const ZERO_HANDLE = `0x${'0'.repeat(64)}`;
/** The least fee the backend sweeps for, in the relay token's units (0.2 USDC): its gas, with some margin. */
const MIN_FEE = BigInt(process.env.SWEEP_MIN_FEE || 200_000);
/** Gas limit when the node can't estimate a sweep: only gas used is paid, so a generous limit costs nothing. */
const FALLBACK_GAS = 5_000_000n;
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

const uint = (v: unknown, what: string) => {
  try {
    const n = BigInt(v as string);
    if (n < 0n) throw new Error();
    return n;
  } catch {
    throw new RequestError(`Malformed ${what}`);
  }
};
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
    amount: uint(s.amount, 'amount'),
    encryptedAmount: s.encryptedAmount,
    encryptedLock: s.encryptedLock,
    maxFee: uint(s.maxFee, 'fee cap'),
    nonce: uint(s.nonce, 'nonce'),
    deadline: uint(s.deadline, 'deadline'),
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

  // Rate limits, as for relayed withdrawals (relay.ts). The address is reserved before the first await, so two
  // requests for it at once can't both pass the checks and send two transactions (the second paying gas for
  // nothing, or carrying an authorization that no longer applies).
  if (inFlight.has(address)) throw new RequestError('A sweep for this address is already in flight', 429);
  if ((perAddress.get(address) ?? 0) >= MAX_PER_ADDRESS) throw new RequestError('This address has had all the sweeps it can', 429);
  const now = Date.now();
  while (recent.length && now - recent[0]! > 3_600_000) recent.shift();
  if (recent.length >= MAX_PER_HOUR) throw new RequestError('Too many sweeps, try again later', 429);
  inFlight.add(address);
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

    // Delegation: already ours, or a valid authorization to SnapSubAccount for the address's current nonce.
    const code = (await publicClient.getCode({ address })) ?? '0x';
    const designator = concat(['0xef0100', delegate]).toLowerCase();
    const delegated = code.toLowerCase() === designator;
    let authorization: SignedAuthorization | undefined;
    if (!delegated) {
      if (code !== '0x' && !code.toLowerCase().startsWith('0xef0100')) throw new RequestError('The address is a contract');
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
        throw new RequestError(`The sweep would fail: ${(error as { shortMessage?: string }).shortMessage ?? String(error)}`);
      }
    } else {
      log(`sweep for ${address.slice(0, 8)}…: this RPC ignores state overrides, sending without a simulation`);
    }
    let gas: bigint | undefined;
    if (authorization) {
      // Estimates can't be trusted here (see above), and only gas used is paid: a generous limit costs nothing.
      const estimate = overrideWorks ? await publicClient.estimateContractGas({ ...call, account, stateOverride }).catch(() => undefined) : undefined;
      gas = estimate && estimate > 500_000n ? (estimate * 13n) / 10n + AUTH_GAS : FALLBACK_GAS;
    }

    recent.push(now);
    perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
    const receipt = await send({ ...call, authorizationList: authorization ? [authorization] : undefined, gas });
    // A call to an address whose authorization did not apply (its nonce moved meanwhile) reaches no code and
    // "succeeds" doing nothing: only a Swept event from the address itself means the funds moved.
    const swept = parseEventLogs({ abi: snapSubAccountAbi, eventName: 'Swept', logs: receipt.logs }).some((l) => isAddressEqual(l.address, address));
    if (!swept) throw new RequestError(`The sweep did not run (no Swept event in ${receipt.transactionHash}); sign a new authorization and try again`, 409);
    log(`swept ${address.slice(0, 8)}… into the relay (${order.wrap ? 'public, wrapped' : 'confidential'}${authorization ? ', delegated' : ''}), fee ${fee}`);
    return { hash: receipt.transactionHash };
  } finally {
    inFlight.delete(address);
  }
}
