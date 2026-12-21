// Finalizes unwraps: unshields by users and public relay payouts to sub-wallets. An unwrap burns confidential
// tokens and makes the burned amount publicly decryptable; finalizing sends the public tokens. Anyone may
// finalize, so the backend does it for everyone. For relay payouts with a gas allowance, it then claims the gas
// for the sub-wallet. Unwraps that belong to swap batches are left to the batch job.
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, type Address, type Hex } from 'viem';

import { contracts, fhevm, publicClient, snapDeployment } from '../config.ts';
import { follow } from '../events.ts';
import { log, reason, send } from '../tx.ts';

const tokens = contracts.tokens.map((t) => t.address);
const requested = follow(tokens, confidentialAssetAbi, 'UnwrapRequested');
const batchers = new Set(contracts.batchers.map((b) => b.batcher));
const relays = Object.values(snapDeployment?.relay ?? {}).map((r) => getAddress(r.address));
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
 * may not know the amount yet, so attempts back off: together they span about twenty minutes.
 */
const MAX_FAILURES = 10;
const backoff = (failures: number) => Math.min(failures * 30_000, 300_000);

const pending = new Map<Hex, { token: Address; receiver: Address; handle: Hex; failures: number; retryAt: number }>();
const busy = new Set<Hex>();

export async function runUnwraps() {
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
  for (const relay of relays) await claimGas(relay, id);
}

async function claimGas(relay: Address, id: Hex) {
  const r = { address: relay, abi: snapRelayAbi } as const;
  const [recipient, payout] = (await publicClient.readContract({ ...r, functionName: 'gasClaims', args: [id] })) as unknown as readonly [Address, Hex];
  if (recipient === ZERO) return;
  const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [payout] });
  await send({ ...r, functionName: 'claimGas', args: [id, clearValues[0]!.value, checkSignaturesArgs.decryptionProof], gas: CLAIM_GAS }, 'routine');
  log(`gas claim for ${recipient.slice(0, 8)}… settled (payout ${clearValues[0]!.value})`);
}
