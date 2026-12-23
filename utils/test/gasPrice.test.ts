// The gas price the wallet offers (fix c of the Balanced round): what recent blocks took x 1.1, at least 0.2 gwei, at
// most eth_gasPrice, never twice it; kept 15 s per client; one retry at the node's price when it refuses as underpriced.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Hex, PublicClient } from 'viem';

import { MIN_OFFER_WEI, OFFER_TTL_MS, isUnderpriced, offerFrom, offerGasPrice, readGasPrices, withUnderpricedRetry } from '../src/live/gasPrice.ts';

const GWEI = 1_000_000_000n;

/** A client answering eth_gasPrice and eth_feeHistory (rewards per block, or a failure), counting reads. */
function client(o: { quoted: bigint; rewards?: bigint[] | 'fails'; baseFee?: bigint }) {
  const reads: string[] = [];
  const c = {
    getGasPrice: async () => (reads.push('gasPrice'), o.quoted),
    getFeeHistory: async (q: { blockCount: number; rewardPercentiles: number[] }) => {
      reads.push(`feeHistory(${q.blockCount},${q.rewardPercentiles.join()})`);
      if (o.rewards === 'fails') throw new Error('the method eth_feeHistory does not exist');
      const rewards = o.rewards ?? [];
      return { reward: rewards.map((r) => [r]), baseFeePerGas: Array(rewards.length + 1).fill(o.baseFee ?? 0n), gasUsedRatio: [], oldestBlock: 1n };
    },
  } as unknown as PublicClient;
  return { c, reads };
}

void describe('offerGasPrice', () => {
  void it('offers the median of the last 20 blocks x 1.1 (was 2x eth_gasPrice: 2 gwei while blocks took 0.2)', async () => {
    const { c, reads } = client({ quoted: GWEI, rewards: [GWEI / 5n, GWEI / 5n, GWEI / 4n, GWEI / 5n, 3n * GWEI] });
    assert.equal(await offerGasPrice(c, 0), 220_000_000n);
    assert.deepEqual(reads.sort(), ['feeHistory(20,50)', 'gasPrice']);
  });

  void it('never below 0.2 gwei, never above eth_gasPrice (unless that is under the floor), empty blocks skipped', () => {
    assert.equal(offerFrom(GWEI, [GWEI / 100n]), MIN_OFFER_WEI, 'the floor');
    assert.equal(offerFrom(GWEI / 2n, [GWEI]), GWEI / 2n, 'capped at eth_gasPrice');
    assert.equal(offerFrom(GWEI / 10n, [GWEI]), MIN_OFFER_WEI, 'a quoted price under the floor: the floor');
    assert.equal(offerFrom(GWEI, [0n, 0n, GWEI / 5n]), 220_000_000n, 'empty blocks (reward 0) do not drag it down');
    assert.equal(offerFrom(GWEI, [0n, 0n]), GWEI, 'only empty blocks: the quoted price itself');
  });

  void it('falls back to eth_gasPrice x 1 when eth_feeHistory fails, or the client has none', async () => {
    assert.equal(await offerGasPrice(client({ quoted: 300_000_000n, rewards: 'fails' }).c, 0), 300_000_000n);
    const bare = { getGasPrice: async () => 400_000_000n } as unknown as PublicClient;
    assert.equal(await offerGasPrice(bare, 0), 400_000_000n);
  });

  void it('adds a base fee when a chain has one', async () => {
    assert.equal(await offerGasPrice(client({ quoted: GWEI, rewards: [GWEI / 10n], baseFee: GWEI / 10n }).c, 0), 220_000_000n);
  });

  void it('keeps an offer 15 s per client', async () => {
    const { c, reads } = client({ quoted: GWEI, rewards: [GWEI / 5n] });
    await readGasPrices(c, 1_000);
    await readGasPrices(c, 1_000 + OFFER_TTL_MS - 1);
    assert.equal(reads.length, 2, 'one read of each, kept');
    const again = await readGasPrices(c, 1_000 + OFFER_TTL_MS);
    assert.equal(reads.length, 4, 'read again after 15 s');
    assert.deepEqual(again, { quoted: GWEI, offer: 220_000_000n });
    const other = client({ quoted: GWEI, rewards: [GWEI / 2n] });
    assert.equal(await offerGasPrice(other.c, 1_000), 550_000_000n, 'each client its own');
  });

  void it('asks eth_gasPrice alone when the batch carrying eth_feeHistory failed as a whole', async () => {
    let calls = 0;
    const c = {
      getGasPrice: async () => {
        calls++;
        if (calls === 1) throw new Error('HTTP request failed');
        return GWEI;
      },
      getFeeHistory: async () => Promise.reject(new Error('HTTP request failed')),
    } as unknown as PublicClient;
    assert.equal(await offerGasPrice(c, 0), GWEI);
    assert.equal(calls, 2);
  });
});

void describe('withUnderpricedRetry', () => {
  const HASH = `0x${'ab'.repeat(32)}` as Hex;

  void it('sends once at the offer; refused as underpriced, once more at eth_gasPrice (at least 1.25x)', async () => {
    const tried: bigint[] = [];
    const { c } = client({ quoted: GWEI });
    const hash = await withUnderpricedRetry(c, 220_000_000n, async (p) => {
      tried.push(p);
      if (tried.length === 1) throw Object.assign(new Error('transaction underpriced'), { details: 'transaction underpriced' });
      return HASH;
    });
    assert.equal(hash, HASH);
    assert.deepEqual(tried, [220_000_000n, GWEI]);
    const low = client({ quoted: 100_000_000n });
    const again: bigint[] = [];
    await withUnderpricedRetry(low.c, 200_000_000n, async (p) => {
      again.push(p);
      if (again.length === 1) throw new Error('gas price too low');
      return HASH;
    });
    assert.deepEqual(again, [200_000_000n, 250_000_000n], 'never the same price twice');
  });

  void it('any other refusal is not retried', async () => {
    let n = 0;
    const { c } = client({ quoted: GWEI });
    await assert.rejects(withUnderpricedRetry(c, GWEI, async () => (n++, Promise.reject(new Error('insufficient funds for gas * price + value')))), /insufficient funds/);
    assert.equal(n, 1);
    assert.equal(isUnderpriced(new Error('x', { cause: { details: 'replacement transaction underpriced' } })), true);
    assert.equal(isUnderpriced(new Error('nonce too low')), false);
  });
});
