// Relays for every asset: the relay list (which relay an asset or a stored transfer uses), the live core moving a
// token other than USDC to a sub-wallet and back through its own relay, on-demand funding of any token with that
// relay's fee and minimum, and the sweep fee each asset's private receive pays. No network: fake clients.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { encodeEventTopics, getAddress, type Hex, type PublicClient } from 'viem';

import type { RelayTicket } from '../src/api.ts';
import { ASSETS, RELAY_ASSETS, RELAY_LIST, relayAt, relayOf, relaysFrom } from '../src/chain.ts';
import { fundingAmountText, fundingDeposit, fundingStep } from '../src/funding.ts';
import deployment from '../src/generated/deployment-97.json' with { type: 'json' };
import relaysFile from '../src/generated/relays-97.json' with { type: 'json' };
import { snapRelayAbi } from '../src/generated/abis.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { SWEEP_FEE, sweepFeeOf } from '../src/live/receive.ts';
import { createRelay, relayInfo, ticketRelay, wrapRate, type StoredTicket } from '../src/live/relay.ts';
import { createFunding, fundingIntent } from '../src/protocols/funding.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const KEEPER = '0x92c7aa46DBF0CC9C6D77782C579f8c2f77E41028';
const A = '0x1111111111111111111111111111111111111111';
const B = '0x2222222222222222222222222222222222222222';
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const HANDLE = `0x${'cd'.repeat(32)}` as Hex;

void describe('the relay list', () => {
  void it('has a current relay for every asset, each moving that asset\'s own confidential token', () => {
    assert.deepEqual(RELAY_ASSETS, Object.keys(ASSETS));
    for (const symbol of Object.keys(ASSETS)) {
      const r = relayOf(symbol)!;
      assert.ok(r, `${symbol} has a relay`);
      assert.equal(r.token.toLowerCase(), ASSETS[symbol]!.confidential.toLowerCase());
      assert.equal(r.retired, false);
      assert.equal(r.bucketSize, 8n);
      assert.equal(r.submitter, KEEPER);
    }
    assert.equal(new Set(RELAY_LIST.map((r) => r.address.toLowerCase())).size, RELAY_LIST.length, 'one entry per address');
    // The USDC relay of the first deployment is the same contract: listed once, not retired.
    assert.equal(relayOf('USDC')!.address.toLowerCase(), deployment.relay.USDC.address.toLowerCase());
    assert.equal(relayOf('BNB')!.address, relaysFile.relay.BNB.address);
    assert.equal(relayOf('BNB')!.fee, 2_300n);
    assert.equal(relayOf('BNB')!.minDeposit, 11_000n);
  });

  void it('merges like the backend: the multi-relay file wins, an older relay of the asset stays as retired', () => {
    const usdc = ASSETS.USDC!.confidential;
    const bnb = ASSETS.BNB!.confidential;
    const list = relaysFrom(
      [
        { relay: { USDC: { address: B, token: usdc, bucketSize: 8, submitter: KEEPER, fee: '1000000' }, BNB: { address: A, token: bnb, bucketSize: 16, submitter: KEEPER } } },
        { relay: { USDC: { address: A.replace('11', '33'), bucketSize: 8, submitter: KEEPER }, BNB: { address: A.toLowerCase(), bucketSize: 16, submitter: KEEPER } } },
      ],
      ASSETS,
    );
    assert.deepEqual(list.map((r) => [r.symbol, r.retired]), [['USDC', false], ['BNB', false], ['USDC', true]], 'same address twice counts once');
    assert.equal(list[0]!.fee, 1_000_000n);
    assert.equal(list[1]!.bucketSize, 16n);
  });

  void it('skips entries that could move the wrong money or break a bucket', () => {
    const ok = { address: A, bucketSize: 8, submitter: KEEPER };
    const list = relaysFrom(
      [
        {
          relay: {
            NOPE: ok, // not an asset
            USDC: { ...ok, token: ASSETS.BNB!.confidential }, // another asset's token
            BNB: { ...ok, bucketSize: 1 },
            NVDA: { ...ok, bucketSize: 41 },
            TSLA: { ...ok, address: '0x123' },
            AAPL: { ...ok, submitter: '0x0000000000000000000000000000000000000000' },
            __proto__: ok,
          },
        },
      ],
      ASSETS,
    );
    assert.deepEqual(list, []);
  });

  void it('relayInfo names the asset\'s relay; a stored transfer keeps the relay it went through', () => {
    const bnb = relayInfo('BNB');
    assert.equal(bnb.address, getAddress(relaysFile.relay.BNB.address));
    assert.equal(bnb.bucketSize, 8n);
    assert.equal(bnb.token, getAddress(ASSETS.BNB!.confidential));
    assert.throws(() => relayInfo('DOGE'), /DOGE can't move privately yet/);
    assert.equal(ticketRelay({ relay: relaysFile.relay.TSLA.address as Hex, asset: 'TSLA' }).address, getAddress(relaysFile.relay.TSLA.address));
    // An address that isn't a relay (an old record): the asset's current relay.
    assert.equal(ticketRelay({ relay: A, asset: 'NVDA' }).address, getAddress(relaysFile.relay.NVDA.address));
    assert.equal(relayAt(relaysFile.relay.MSTR.address.toLowerCase())?.symbol, 'MSTR');
    assert.equal(relayAt(A), undefined);
  });
});

void describe('fees and top-up sizes per asset', () => {
  void it('rounds a top-up to the order of the relay fee, so it is worth about the same whatever the token', () => {
    assert.equal(fundingStep('USDC', 1_000_000n), 1_000_000n);
    assert.equal(fundingStep('BNB', 2_300n), 1_000n);
    assert.equal(fundingStep('NFLX', 16_000n), 10_000n);
    // No fee read (the demo): the deployed fee of the asset's relay.
    assert.equal(fundingStep('BNB', 0n), 1_000n);

    // USDC is unchanged: 3.2 short + 0.5 buffer + 1 fee = 4.7, up to 5, raised to the relay's least of 6.
    assert.equal(fundingDeposit('USDC', 3_200_000n, 1_000_000n, 6_000_000n), 6_000_000n);
    assert.equal(fundingDeposit('USDC', 100_000_000n, 1_000_000n, 6_000_000n), 103_000_000n);
    // BNB: 0.05 short + 0.001 (2%) + 0.0023 fee = 0.0533, up to 0.054 BNB (not a whole BNB).
    assert.equal(fundingDeposit('BNB', 50_000n, 2_300n, 13_300n), 54_000n);
    // A small BNB top-up for a new sub-wallet: the fee plus the gas minimum (0.0023 + 0.011).
    assert.equal(fundingDeposit('BNB', 1_000n, 2_300n, 13_300n), 13_300n);
    // A stock: MSTR, fee 0.017, step 0.01.
    assert.equal(fundingDeposit('MSTR', 2_000_000n, 17_000n, 104_000n), 2_060_000n);
    assert.equal(fundingDeposit('BNB', 0n, 2_300n, 13_300n), 0n);
  });

  void it('shows each asset\'s amounts with the digits its step needs', () => {
    assert.equal(fundingAmountText('USDC', 51_000_000n), '51');
    assert.equal(fundingAmountText('USDC', 1_234_567n), '1.23');
    assert.equal(fundingAmountText('BNB', 2_300n, 2_300n), '0.0023');
    assert.equal(fundingAmountText('BNB', 54_000n, 2_300n), '0.054');
    assert.equal(fundingAmountText('NFLX', 16_000n, 16_000n), '0.016');
  });

  void it('caps each asset\'s sweep fee above what the backend asks (a fifth of the relay fee; 0.2 USDC)', () => {
    assert.equal(sweepFeeOf('USDC', 1_000_000n), SWEEP_FEE);
    assert.equal(sweepFeeOf('USDC', 0n), SWEEP_FEE);
    assert.equal(sweepFeeOf('BNB', 2_300n), 690n);
    assert.equal(sweepFeeOf('MSTR', 17_000n), 5_100n);
    assert.equal(sweepFeeOf('META', 1_401n), 421n, 'rounded up');
    assert.equal(sweepFeeOf('BNB', 0n), 0n, 'a relay without a fee takes no sponsored sweeps');
    for (const r of RELAY_LIST) if (r.fee) assert.ok(sweepFeeOf(r.symbol, r.fee) >= (r.symbol === 'USDC' ? 200_000n : r.fee / 5n), r.symbol);
  });
});

void describe('on-demand funding of any token', () => {
  const plan = { asset: 'BNB', have: 0n, need: 50_000n, shortfall: 50_000n, deposit: 54_000n, fee: 2_300n };

  void it('tops a sub-wallet up with BNB through the BNB relay, and refuses an asset without a relay', async () => {
    const funded: [number, string, bigint][] = [];
    const ticket = { id: 'relay-1' } as RelayTicket;
    const f = createFunding({
      planFunding: async (_i, asset, need) => ({ ...plan, asset, need }),
      fundAndWait: async (i, asset, amount) => (funded.push([i, asset, amount]), { ticket }),
    });
    const res = await f.ensureFunds(0, 'BNB', 50_000n);
    assert.equal(res.funded, true);
    assert.deepEqual(funded, [[0, 'BNB', 54_000n]]);
    await assert.rejects(f.ensureFunds(0, 'DOGE', 1n), /DOGE can't be topped up privately yet/);
    await assert.rejects(f.planFunding(0, 'DOGE', 1n), /no relay/);
    await assert.rejects(f.ensureFunds(-1, 'BNB', 1n), /main account/);
  });

  void it('the top-up sheet names the BNB relay and the fee in BNB', () => {
    const intent = fundingIntent(plan, 0);
    assert.equal(intent.title, 'Top up sub-wallet 1 privately with 0.054 BNB');
    assert.ok(intent.rows!.some((r) => r.label === 'Relay fee' && r.value.startsWith('0.0023 BNB')));
    assert.equal(intent.steps![0]!.contract, relaysFile.relay.BNB.address);
  });
});

/** The live relay module over fake clients that log every read. */
async function liveRelay(opts: { wbnb?: bigint; gasSent?: boolean; privateBnb?: bigint } = {}) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = keys.session();
  const sub = session.subWallet(0).address;
  const reads: string[] = [];
  const writes: { account: string; address: string; functionName: string; args: readonly unknown[] }[] = [];
  const store = new Map<string, unknown>([['subwallets', [{ index: 0, label: 'Venus', protocol: 'venus', createdAt: 1 }]]]);
  const records = {
    load: async <T>(name: string, fallback: T) => (store.has(name) ? (store.get(name) as T) : fallback),
    update: async <T>(name: string, fallback: T, change: (v: T) => T) => {
      const next = change(store.has(name) ? (store.get(name) as T) : fallback);
      store.set(name, next);
      return next;
    },
  };
  const read = (who: string) => async (c: { address: string; functionName: string; args?: readonly unknown[] }) => {
    reads.push(`${who}:${c.functionName}@${c.address.toLowerCase()}`);
    switch (c.functionName) {
      case 'relayFee':
        return BigInt(relaysFile.relay[symbolAt(c.address) as 'BNB']?.fee ?? 0);
      case 'minGasPayout':
        return BigInt(relaysFile.relay[symbolAt(c.address) as 'BNB']?.minDeposit ?? 0);
      case 'gasSent':
        return opts.gasSent ?? false;
      case 'balanceOf':
        return getAddress(c.address) === getAddress(ASSETS.BNB!.underlying) ? (opts.wbnb ?? 0n) : 0n;
      case 'allowance':
        return 0n;
      case 'isOperator':
        return true;
      case 'confidentialBalanceOf':
        return HANDLE;
      default:
        throw new Error(`unexpected read ${c.functionName}`);
    }
  };
  const depositIndex = 0n;
  /** Who sent the last write: the depositor the fake Deposited event names. */
  let sender: Hex = sub;
  const receipt = async () => ({
    status: 'success',
    blockNumber: 10n,
    transactionHash: HASH,
    logs: [
      {
        address: relaysFile.relay.BNB.address.toLowerCase(),
        topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Deposited', args: { index: depositIndex, depositor: sender } }),
        data: '0x',
        blockNumber: 10n, transactionHash: HASH, logIndex: 0, blockHash: HASH, transactionIndex: 0, removed: false,
      },
    ],
  });
  const multicall = async (p: { contracts: { address: string; functionName: string; args: readonly unknown[] }[] }) => {
    reads.push(`solo:multicall(${p.contracts.length})`);
    return p.contracts.map((c) => ({
      status: 'success',
      result: c.functionName === 'getEthBalance' ? 1_000_000_000_000_000n : getAddress(c.address) === getAddress(ASSETS.BNB!.underlying) ? (opts.wbnb ?? 0n) : 0n,
    }));
  };
  const client = (who: string) => ({ readContract: read(who), getBlockNumber: async () => 9n, getTransactionReceipt: receipt, multicall, chain: undefined }) as unknown as PublicClient;
  const deps = {
    session: () => session,
    ready: async () => {},
    records,
    publicClient: client('batched'),
    soloClient: client('solo'),
    gate: { isAhead: () => true, ahead: async (_a: unknown, _c: unknown, o: unknown) => o },
    zama: {
      encrypt: async (relay: string, user: string, values: bigint[]) => (reads.push(`encrypt@${relay.toLowerCase()} by ${user}: ${values[0]}`), { handles: [HANDLE, HANDLE], inputProof: '0x' }),
      decrypt: async () => [opts.privateBnb ?? 0n],
    },
    write: async (account: { address: string }, call: { address: string; functionName: string; args: readonly unknown[] }, _o: unknown, onHash?: (h: Hex) => unknown) => {
      writes.push({ account: account.address, address: call.address.toLowerCase(), functionName: call.functionName, args: call.args });
      sender = account.address as Hex;
      await onHash?.(HASH);
      return { hash: HASH };
    },
  } as unknown as LiveModuleDeps;
  return { relay: createRelay(deps), reads, writes, store, session, sub };
}

const symbolAt = (address: string) => RELAY_LIST.find((r) => r.address.toLowerCase() === address.toLowerCase())?.symbol;

void describe('the live core moves any token through its own relay', () => {
  const bnbRelay = relaysFile.relay.BNB.address.toLowerCase();

  void it('plans a BNB top-up with the BNB relay\'s fee and gas minimum, reading WBNB at 18 decimals', async () => {
    // 0.01 WBNB held (18 decimals) = 0.01 BNB in confidential units.
    const { relay, reads } = await liveRelay({ wbnb: 10_000_000_000_000_000n });
    const p = await relay.planFunding(0, 'BNB', 50_000n);
    assert.deepEqual([p.have, p.shortfall, p.fee], [10_000n, 40_000n, 2_300n]);
    // 0.04 + 0.0008 (2%) + 0.0023 = 0.0431, up to 0.044.
    assert.equal(p.deposit, 44_000n);
    assert.ok(reads.includes(`batched:relayFee@${bnbRelay}`));
    assert.ok(reads.includes(`batched:minGasPayout@${bnbRelay}`));
    assert.ok(reads.includes(`solo:gasSent@${bnbRelay}`), 'the read naming the sub-wallet goes alone');
    assert.ok(!reads.some((r) => r.includes(relaysFile.relay.USDC.address.toLowerCase())), 'never the USDC relay');
  });

  void it('a first BNB payout must reach the relay\'s gas minimum', async () => {
    const { relay } = await liveRelay({ privateBnb: 1_000_000n });
    await assert.rejects(relay.fund(0, 'BNB', 10_000n), /Send at least 0\.0133 BNB: the relay takes a 0\.0023 BNB fee, and a new sub-wallet needs at least 0\.011 BNB/);
  });

  void it('funds a sub-wallet with BNB: the deposit goes into the BNB relay, locked to the sub-wallet', async () => {
    const { relay, reads, writes, store } = await liveRelay({ privateBnb: 1_000_000n, gasSent: true });
    const t = await relay.fund(0, 'BNB', 20_000n);
    assert.equal(t.asset, 'BNB');
    assert.equal(t.amount, 20_000n);
    assert.deepEqual(writes.map((w) => [w.address, w.functionName]), [[bnbRelay, 'deposit']]);
    assert.ok(reads.some((r) => r.startsWith(`encrypt@${bnbRelay}`) && r.endsWith(': 20000')));
    const saved = (store.get('relay') as StoredTicket[])[0]!;
    assert.equal(saved.relay, getAddress(bnbRelay));
    assert.equal(saved.depositIndex, '0');
  });

  void it('returns BNB: wraps whole units of the sub-wallet\'s WBNB and deposits them into the BNB relay for the main account', async () => {
    // 0.0500004 WBNB: the 0.0000004 below one confidential unit stays behind.
    const { relay, writes, reads, session, sub } = await liveRelay({ wbnb: 50_000_400_000_000_000n });
    const t = await relay.returnFunds(0, 'BNB');
    assert.equal(t.direction, 'to-main');
    assert.equal(t.amount, 50_000n);
    assert.deepEqual(writes.map((w) => w.functionName), ['approve', 'wrap', 'deposit']);
    assert.ok(writes.every((w) => w.account === sub));
    assert.equal(writes[1]!.address, ASSETS.BNB!.confidential.toLowerCase());
    assert.deepEqual(writes[1]!.args, [sub, 50_000n * wrapRate('BNB')]);
    assert.equal(writes[2]!.address, bnbRelay);
    assert.ok(reads.some((r) => r.startsWith(`encrypt@${bnbRelay} by ${sub}: 50000`)));
    assert.notEqual(session.main.address, sub);
    await assert.rejects((await liveRelay({ wbnb: 0n })).relay.returnFunds(0, 'BNB'), /holds no BNB/);
    await assert.rejects((await liveRelay({ wbnb: 1_000n })).relay.returnFunds(0, 'BNB'), /too little BNB/);
    await assert.rejects((await liveRelay({ wbnb: 1n })).relay.returnFunds(3, 'BNB'), /No sub-wallet 3/);
  });

  void it('lists a sub-wallet\'s every token in one request naming it alone', async () => {
    const { relay, reads, sub } = await liveRelay({ wbnb: 2_000_000_000_000_000_000n });
    const [w] = await relay.list();
    assert.equal(w!.address, sub);
    assert.deepEqual(reads, [`solo:multicall(${Object.keys(ASSETS).length + 1})`]);
    assert.deepEqual(w!.balances.map((b) => [b.asset, b.amount]), [['USDC', 0n], ['BNB', 2_000_000n]]);
    assert.equal(w!.gas, 1_000_000_000_000_000n);
  });
});
