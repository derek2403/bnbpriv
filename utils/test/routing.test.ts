// Network privacy rules (routing.ts): which route goes direct or through Nym in each mode, the own-RPC rule, the
// migration from the old Nym toggle, which switches need a reload, and how the Zama relayer's requests are classified
// (fixtures shaped like @fhevm/sdk 0.14.9's payloads). Pure, no network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_NETWORK_MODE,
  NETWORK_MODES,
  migrateNetworkMode,
  noteRelayerJob,
  ownRpcAllowed,
  relayerRoute,
  switchNeedsReload,
  viaFor,
  type NetworkMode,
  type RouteClass,
} from '../src/routing.ts';

const MAIN = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const ACCOUNT = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
const SUBMITTER = '0x0000000000000000000000000000000000005b1d';
const main = MAIN.toLowerCase();

/** POST bodies as @fhevm/sdk 0.14.9 builds them (only the fields that matter here, plus a few around them). */
const inputProof = (user: string) => ({
  path: '/v2/input-proof',
  method: 'POST',
  body: JSON.stringify({ ciphertextWithInputVerification: 'abcd', contractAddress: SUBMITTER, contractChainId: '0x61', extraData: '0x00', userAddress: user }),
});
const userDecryptV3 = (user: string) => ({
  path: '/v3/user-decrypt',
  method: 'POST',
  body: JSON.stringify({
    attestationType: 'eip712-unified-user-decrypt-v1',
    attestedPayload: { version: '2.0', type: 'user_decryption', handles: [{ ctHandle: '0x01', contractAddress: SUBMITTER, ownerAddress: user }], userAddress: user, allowedContracts: [SUBMITTER] },
    signature: '0x00',
  }),
});
const userDecryptV2 = (user: string) => ({
  path: '/v2/user-decrypt',
  method: 'POST',
  body: JSON.stringify({ handleContractPairs: [{ handle: '01', contractAddress: SUBMITTER }], contractAddresses: [SUBMITTER], userAddress: user, signature: '00', extraData: '0x00', publicKey: '00' }),
});
const delegated = (delegate: string, delegator: string) => ({
  path: '/v2/delegated-user-decrypt',
  method: 'POST',
  body: JSON.stringify({ handleContractPairs: [], contractAddresses: [SUBMITTER], delegatorAddress: delegator, delegateAddress: delegate, signature: '00' }),
});

describe('viaFor and the own RPC', () => {
  it('routes every (mode, route) pair as the table says', () => {
    const table: Record<NetworkMode, Record<RouteClass, 'direct' | 'nym'>> = {
      balanced: { public: 'direct', main: 'direct', account: 'nym' },
      maximum: { public: 'nym', main: 'nym', account: 'nym' },
      fast: { public: 'direct', main: 'direct', account: 'direct' },
    };
    for (const mode of NETWORK_MODES) for (const route of ['public', 'main', 'account'] as const) assert.equal(viaFor(mode, route), table[mode][route], `${mode}/${route}`);
    assert.equal(DEFAULT_NETWORK_MODE, 'balanced');
  });

  it("keeps an account's requests off the user's own RPC except in Fast", () => {
    for (const mode of NETWORK_MODES) {
      assert.equal(ownRpcAllowed(mode, 'public'), true);
      assert.equal(ownRpcAllowed(mode, 'main'), true);
      assert.equal(ownRpcAllowed(mode, 'account'), mode === 'fast', mode);
    }
  });
});

describe('migrateNetworkMode', () => {
  it('only an explicit Nym off becomes Fast; everyone else Balanced; a stored mode wins', () => {
    assert.equal(migrateNetworkMode({ mode: null, nym: 'off', fast: null }), 'fast');
    assert.equal(migrateNetworkMode({ mode: null, nym: 'on', fast: null }), 'balanced');
    assert.equal(migrateNetworkMode({}), 'balanced');
    assert.equal(migrateNetworkMode({ mode: null, nym: null, fast: '1' }), 'balanced');
    assert.equal(migrateNetworkMode({ mode: null, nym: 'on', fast: '1' }), 'balanced');
    assert.equal(migrateNetworkMode({ mode: 'maximum', nym: 'off' }), 'maximum');
    assert.equal(migrateNetworkMode({ mode: 'fast', nym: 'on' }), 'fast');
    assert.equal(migrateNetworkMode({ mode: 'turbo', nym: 'on' }), 'balanced', 'an unknown stored value is ignored');
  });
});

describe('switchNeedsReload', () => {
  it('matches the switching table', () => {
    const table: [NetworkMode, NetworkMode, boolean][] = [
      ['balanced', 'balanced', false],
      ['balanced', 'maximum', false],
      ['balanced', 'fast', true],
      ['maximum', 'balanced', true],
      ['maximum', 'maximum', false],
      ['maximum', 'fast', true],
      ['fast', 'balanced', false],
      ['fast', 'maximum', false],
      ['fast', 'fast', false],
    ];
    for (const [from, to, reload] of table) assert.equal(switchNeedsReload(from, to), reload, `${from} → ${to}`);
  });
});

describe('relayerRoute', () => {
  const jobs = () => new Map<string, RouteClass>();

  it("input proofs: the main account's → main; an account's or the relay submitter's → account", () => {
    assert.equal(relayerRoute(inputProof(MAIN), main, jobs()), 'main');
    assert.equal(relayerRoute(inputProof(MAIN.toLowerCase()), main, jobs()), 'main');
    assert.equal(relayerRoute(inputProof(ACCOUNT), main, jobs()), 'account');
    assert.equal(relayerRoute(inputProof(SUBMITTER), main, jobs()), 'account', "the submitter address used for an account's withdrawal secret");
  });

  it('user decryption (v3 attested and v2 flat): main → main, an account → account', () => {
    assert.equal(relayerRoute(userDecryptV3(MAIN), main, jobs()), 'main');
    assert.equal(relayerRoute(userDecryptV3(ACCOUNT), main, jobs()), 'account');
    assert.equal(relayerRoute(userDecryptV2(MAIN), main, jobs()), 'main');
    assert.equal(relayerRoute(userDecryptV2(ACCOUNT), main, jobs()), 'account');
  });

  it('delegated decryption goes by the delegate (the reader): main reading a third party → main', () => {
    assert.equal(relayerRoute(delegated(MAIN, '0x1111111111111111111111111111111111111111'), main, jobs()), 'main');
    assert.equal(relayerRoute(delegated(ACCOUNT, MAIN), main, jobs()), 'account', 'the delegator being main is not enough');
  });

  it('public decryption and the key endpoints name nobody', () => {
    assert.equal(relayerRoute({ path: '/v2/public-decrypt', method: 'POST', body: JSON.stringify({ ciphertextHandles: ['0x01'] }) }, main, jobs()), 'public');
    assert.equal(relayerRoute({ path: '/v2/keyurl', method: 'GET' }, main, jobs()), 'public');
    assert.equal(relayerRoute({ path: '/v1/keyurl', method: 'GET' }, undefined, jobs()), 'public');
  });

  it('a job poll goes the way its POST went; an unknown job, or a poll with no job, through Nym', () => {
    const j = jobs();
    noteRelayerJob(j, { status: 'queued', result: { jobId: 'job-main' } }, 'main');
    noteRelayerJob(j, { status: 'queued', result: { jobId: 'job-acct' } }, 'account');
    noteRelayerJob(j, { status: 'queued', result: { jobId: 'job-pub' } }, 'public');
    noteRelayerJob(j, { status: 'failed' }, 'main');
    noteRelayerJob(j, null, 'main');
    assert.equal(relayerRoute({ path: '/v2/input-proof/job-main', method: 'GET' }, main, j), 'main');
    assert.equal(relayerRoute({ path: '/v3/user-decrypt/job-acct', method: 'GET' }, main, j), 'account');
    assert.equal(relayerRoute({ path: '/v2/public-decrypt/job-pub', method: 'GET' }, main, j), 'public');
    assert.equal(relayerRoute({ path: '/v2/input-proof/job-unknown', method: 'GET' }, main, j), 'account');
    assert.equal(relayerRoute({ path: '/v2/user-decrypt', method: 'GET' }, main, j), 'account');
  });

  it('keeps at most 200 jobs', () => {
    const j = jobs();
    for (let i = 0; i < 250; i++) noteRelayerJob(j, { result: { jobId: `j${i}` } }, 'main');
    assert.equal(j.size, 200);
    assert.equal(j.has('j0'), false);
    assert.equal(j.get('j249'), 'main');
  });

  it('fails closed: bad JSON, no user, or a locked wallet → account', () => {
    assert.equal(relayerRoute({ path: '/v2/input-proof', method: 'POST', body: '{not json' }, main, jobs()), 'account');
    assert.equal(relayerRoute({ path: '/v2/input-proof', method: 'POST', body: '{}' }, main, jobs()), 'account');
    assert.equal(relayerRoute({ path: '/v2/input-proof', method: 'POST' }, main, jobs()), 'account');
    assert.equal(relayerRoute(inputProof(MAIN), undefined, jobs()), 'account', 'locked: no main address to compare with');
    assert.equal(relayerRoute(userDecryptV3(MAIN), undefined, jobs()), 'account');
    // An endpoint the pattern doesn't know but that looks like a user one.
    assert.equal(relayerRoute({ path: '/beta/user-decrypt-v9', method: 'POST', body: JSON.stringify({ userAddress: MAIN }) }, main, jobs()), 'account');
  });

  it("pins the SDK's field names (@fhevm/sdk 0.14.9)", () => {
    const require = createRequire(import.meta.url);
    let root: string;
    try {
      root = join(dirname(require.resolve('@fhevm/sdk/package.json')), '_esm/core/modules/relayer/module');
    } catch {
      root = join(dirname(new URL(import.meta.url).pathname), '../../node_modules/@fhevm/sdk/_esm/core/modules/relayer/module');
    }
    const read = (f: string) => readFileSync(join(root, f), 'utf8');
    const proof = read('fetchCoprocessorSignatures.js');
    assert.match(proof, /'v2\/input-proof'/);
    assert.match(proof, /userAddress: payload\.zkProof\.userAddress/);
    const v2 = read('fetchUserDecryptV2.js');
    assert.match(v2, /'v3\/user-decrypt'/);
    assert.match(v2, /attestedPayload: \{[\s\S]*userAddress: payload\.kmsDecryptEip712Message\.userAddress/);
    const v1 = read('fetchUserDecryptV1.js');
    assert.match(v1, /'v2\/user-decrypt'/);
    assert.match(v1, /userAddress: payload\.kmsDecryptEip712Signer/);
    const del = read('fetchDelegatedUserDecryptV1.js');
    assert.match(del, /'v2\/delegated-user-decrypt'/);
    assert.match(del, /delegateAddress: payload\.kmsDecryptEip712Signer/);
    // A poll is the POST's URL plus the job id, and the job id comes from the 202's result.jobId.
    const req = read('RelayerAsyncRequest.js');
    assert.match(req, /`\$\{this\._url\}\/\$\{this\.jobId\}`/);
    assert.match(req, /bodyJson\.result\.jobId/);
  });
});
