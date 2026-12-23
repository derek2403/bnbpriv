// What an address's code is, for the sponsored EIP-7702 paths (sweep.ts, sponsor.ts, jobs/rules.ts), and the
// checks on an EIP-7702 authorization an address signs for the backend to carry. SnapSubAccount was redeployed
// (contracts/scripts/deploy-subaccount.ts): addresses delegated to an earlier one keep its storage (the same ERC-7201
// namespace) and its sweep and rule entry points, so they still count as SnapSubAccount for those; the sponsored
// batch entry point is new, so they move to the current code with a new authorization.
import { concat, getAddress, isAddress, isAddressEqual, isHex, zeroAddress, type Address, type Hex, type SignedAuthorization } from 'viem';
import { recoverAuthorizationAddress } from 'viem/utils';

import { publicClient, snapDeployment } from './config.ts';
import { RequestError } from './errors.ts';

const CHAIN_ID = 97;

/** The current SnapSubAccount code, if deployed. */
export const currentDelegate: Address | undefined = snapDeployment?.subAccount ? getAddress(snapDeployment.subAccount) : undefined;
/** Earlier SnapSubAccount code addresses. */
export const previousDelegates: Address[] = (snapDeployment?.subAccountPrevious ?? []).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a));

const designator = (code: Address) => concat(['0xef0100', code]).toLowerCase();

/**
 * none: a plain account. current / previous: delegated to the current or an earlier SnapSubAccount. other: delegated
 * to other code. contract: real contract code.
 */
export type Delegation = 'none' | 'current' | 'previous' | 'other' | 'contract';

export function classifyCode(code: Hex | undefined): Delegation {
  const c = (code ?? '0x').toLowerCase();
  if (c === '0x') return 'none';
  if (currentDelegate && c === designator(currentDelegate)) return 'current';
  if (previousDelegates.some((p) => c === designator(p))) return 'previous';
  return c.startsWith('0xef0100') && c.length === 48 ? 'other' : 'contract';
}

export async function delegationOf(address: Address): Promise<Delegation> {
  return classifyCode(await publicClient.getCode({ address }));
}

/** Whether the address runs any SnapSubAccount (rules and sweeps work on all of them). */
export const runsSnapSubAccount = (d: Delegation) => d === 'current' || d === 'previous';

/** What an app posts as an authorization. Numbers may be strings. */
export interface AuthorizationBody {
  address: Address;
  chainId: number | string;
  nonce: number | string;
  r: Hex;
  s: Hex;
  yParity: number | string;
}

const isBytes32 = (v: unknown): v is Hex => isHex(v) && v.length === 66;

/**
 * Checks an EIP-7702 authorization `address` signed for the backend to carry: to the current SnapSubAccount, on
 * BNB testnet, for the address's current nonce (the backend sends the transaction, so the address's nonce doesn't
 * move first), signed by the address. Returns it ready for a type-4 transaction.
 */
export async function checkAuthorization(a: unknown, address: Address): Promise<SignedAuthorization> {
  if (!currentDelegate) throw new RequestError('SnapSubAccount is not deployed', 503);
  const b = a as Partial<AuthorizationBody> | null;
  if (!b || typeof b !== 'object' || !isAddress(String(b.address)) || !isBytes32(b.r) || !isBytes32(b.s)) {
    throw new RequestError('An EIP-7702 authorization to SnapSubAccount is required');
  }
  const n = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v)) ? Number(v) : NaN);
  const authorization: SignedAuthorization = {
    address: getAddress(b.address!),
    chainId: n(b.chainId),
    nonce: n(b.nonce),
    r: b.r!,
    s: b.s!,
    yParity: n(b.yParity),
  };
  if (!Number.isSafeInteger(authorization.nonce) || !Number.isSafeInteger(authorization.chainId)) throw new RequestError('Malformed authorization');
  if (authorization.chainId !== CHAIN_ID) throw new RequestError('The authorization is for another chain');
  if (!isAddressEqual(authorization.address, currentDelegate)) {
    throw new RequestError(`The authorization delegates to the wrong code (SnapSubAccount is ${currentDelegate})`);
  }
  if (authorization.yParity !== 0 && authorization.yParity !== 1) throw new RequestError('Malformed authorization');
  const nonce = await publicClient.getTransactionCount({ address });
  if (authorization.nonce !== nonce) {
    // Machine-readable: the app signs the authorization again for the nonce the address is at now.
    throw new RequestError(`The authorization is for nonce ${authorization.nonce}, the address is at ${nonce}`, 400, { code: 'authorization-nonce', nonce });
  }
  const signer = await recoverAuthorizationAddress({ authorization }).catch(() => zeroAddress);
  if (!isAddressEqual(signer, address)) throw new RequestError('The authorization is not signed by this address');
  return authorization;
}
