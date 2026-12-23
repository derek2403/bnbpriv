// Finalizes unwraps: unshields by users and public relay payouts to sub-wallets. An unwrap burns confidential
// tokens and makes the burned amount publicly decryptable; finalizing sends the public tokens. Anyone may
// finalize, so the backend does it for everyone. For relay payouts with a gas allowance, it then claims the gas
// for the sub-wallet. Unwraps that belong to swap batches are left to the batch job. There is one relay per token
// (relays.ts): the unwraps followed are those of the assets and of every relay's token, and a gas claim is looked
// for only at the relays of the unwrapped token.
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, isAddressEqual, type Address, type Hex } from 'viem';

import { contracts, fhevm, publicClient } from '../config.ts';
import { follow } from '../events.ts';
import { relayTokens } from '../relays.ts';
import { log, reason, send } from '../tx.ts';

const batchers = new Set(contracts.batchers.map((b) => b.batcher));
/** Each relay and its token, read when the job first runs (a relay whose token can't be read has none). */
let relays: { address: Address; token: Address | null }[] | undefined;
let requested: ReturnType<typeof follow> | undefined;

async function start() {
  const found = await relayTokens();
  for (const { relay, token } of found) if (!token) log(`relay ${relay.symbol} ${relay.address.slice(0, 10)}…: its token can't be read; its gas claims are checked on every unwrap`);
  relays = found.map(({ relay, token }) => ({ address: relay.address, token }));
  const tokens = new Map<string, Address>();
  for (const t of [...contracts.tokens.map((t) => t.address), ...found.flatMap((f) => (f.token ? [f.token] : []))]) tokens.set(t.toLowerCase(), getAddress(t));
  return follow([...tokens.values()], confidentialAssetAbi, 'UnwrapRequested');
}
const ZERO = '0x0000000000000000000000000000000000000000';

/**
 * Gas limit of a gas claim. It sends BNB to the payout's recipient, whose code (a 7702 delegation) could burn
 * whatever gas it is given; the limit is simulated under too, so such a claim is refused before it costs gas.
 * A real claim used 253k-287k gas in the contract tests (the KMS signature check is most of it; testnet may have
 * more signers), so 200k would refuse every claim: the limit leaves room for that and little more.
 */
const CLAIM_GAS = BigInt(process.env.CLAIM_GAS_LIMIT || 500_000);
/**
 * Failed attempts before an unwrap (or its gas claim) is given up. Right after a request the decryption service
 * may not know the amount yet, so attempts back off, but not for long: a payout to an account (and so a transfer's
 * "done") waits on this. 5 s, 10 s, 20 s, 40 s, then every 60 s: the first four retries take 75 s, and all of them
 * together still span about twenty minutes (a failed attempt is a decryption request or a refused simulation, no
 * gas).
 */
const MAX_FAILURES = 24;
const backoff = (failures: number) => Math.min(5_000 * 2 ** (failures - 1), 60_000);

const pending = new Map<Hex, { token: Address; receiver: Address; handle: Hex; failures: number; retryAt: number }>();
const busy = new Set<Hex>();

export async function runUnwraps() {
  requested ??= await start();
  for (const l of await requested.poll()) {
    const { receiver, unwrapRequestId, amount } = (l as unknown as { args: { receiver: Address; unwrapRequestId: Hex; amount: Hex } }).args;
    if (batchers.has(getAddress(receiver))) continue;
    if (pending.has(unwrapRequestId)) continue;
    pending.set(unwrapRequestId, { token: getAddress(l.address), receiver: getAddress(receiver), handle: amount, failures: 0, retryAt: 0 });
  }
  for (const [id, u] of pending) {
    if (busy.has(id) || Date.now() < u.retryAt) continue;
    busy.add(id);
    void finalize(id, u)
      .then(() => pending.delete(id))
      .catch((error: unknown) => {
        u.failures++;
        if (u.failures >= MAX_FAILURES) {
          pending.delete(id);
          log(`unwrap ${id.slice(0, 10)}: given up after ${u.failures} failed attempts (${reason(error)})`);
        } else {
          u.retryAt = Date.now() + backoff(u.failures);
          if (u.failures === 1) log(`unwrap ${id.slice(0, 10)}: ${reason(error)}; retrying`);
        }
      })
      .finally(() => busy.delete(id));
  }
}

async function finalize(id: Hex, u: { token: Address; receiver: Address; handle: Hex }) {
  const token = { address: u.token, abi: confidentialAssetAbi } as const;
  const requester = (await publicClient.readContract({ ...token, functionName: 'unwrapRequester', args: [id] }).catch(() => ZERO)) as Address;
  if (requester !== ZERO) {
    const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [u.handle] });
    const amount = clearValues[0]!.value as bigint;
    await send({ ...token, functionName: 'finalizeUnwrap', args: [id, amount, checkSignaturesArgs.decryptionProof] }, 'routine');
    log(`unwrap ${id.slice(0, 10)}: ${amount} sent to ${u.receiver.slice(0, 8)}…`);
  }
  // The relays paying out in this token (and any whose token is unknown).
  for (const relay of relays ?? []) if (!relay.token || isAddressEqual(relay.token, u.token)) await claimGas(relay.address, id);
}

async function claimGas(relay: Address, id: Hex) {
  const r = { address: relay, abi: snapRelayAbi } as const;
  const [recipient, payout] = (await publicClient.readContract({ ...r, functionName: 'gasClaims', args: [id] })) as unknown as readonly [Address, Hex];
  if (recipient === ZERO) return;
  const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [payout] });
  await send({ ...r, functionName: 'claimGas', args: [id, clearValues[0]!.value, checkSignaturesArgs.decryptionProof], gas: CLAIM_GAS }, 'routine');
  log(`gas claim for ${recipient.slice(0, 8)}… settled (payout ${clearValues[0]!.value})`);
}
