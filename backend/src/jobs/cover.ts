// Cover deposits (docs/ARCHITECTURE.md, section 4.3). A relay bucket can only be withdrawn from once it is full.
// When a bucket has been partly filled for a while, the backend fills it with deposits of an encrypted zero, so
// nobody's funds wait forever. On-chain they look like any other deposit. The backend knows they are its own,
// so from its point of view a bucket's crowd is smaller: the app spreads funds across buckets for that reason.
import { createZama, type Address } from '@snap/utils';
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, type Hex, type PublicClient } from 'viem';

import { account, publicClient, snapDeployment } from '../config.ts';
import { log, send } from '../tx.ts';

const COVER_AFTER_MS = Number(process.env.COVER_AFTER_MS || 60_000);
const relays = Object.entries(snapDeployment?.relay ?? {}).map(([asset, r]) => ({ asset, address: getAddress(r.address), size: BigInt(r.bucketSize) }));
let zama: ReturnType<typeof createZama> | undefined;
const seen = new Map<Address, { count: bigint; since: number }>();
const operatorSet = new Set<Address>();

export async function runCover() {
  for (const r of relays) {
    const count = await publicClient.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'depositCount' });
    const last = seen.get(r.address);
    if (!last || last.count !== count) {
      seen.set(r.address, { count, since: Date.now() });
      continue;
    }
    const missing = count % r.size === 0n ? 0n : r.size - (count % r.size);
    if (missing === 0n || Date.now() - last.since < COVER_AFTER_MS) continue;
    await fill(r, missing);
    seen.set(r.address, { count: count + missing, since: Date.now() });
  }
}

async function fill(r: { asset: string; address: Address }, missing: bigint) {
  const token = (await publicClient.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'token' })) as Address;
  if (!operatorSet.has(token)) {
    const ok = await publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, r.address] });
    if (!ok) await send({ address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [r.address, Math.floor(Date.now() / 1000) + 365 * 86_400] });
    operatorSet.add(token);
  }
  zama ??= createZama(publicClient as PublicClient, () => [token]);
  for (let i = 0n; i < missing; i++) {
    const lock = BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);
    const { handles, inputProof } = await zama.encrypt(r.address, account.address, [0n, lock]);
    await send({ address: r.address, abi: snapRelayAbi, functionName: 'deposit', args: [handles[0] as Hex, handles[1] as Hex, inputProof] }, 'routine');
  }
  log(`relay ${r.asset}: filled the bucket with ${missing} cover deposits`);
}
