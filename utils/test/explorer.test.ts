// BscScan links (chain.ts explorerTxUrl, explorerAddressUrl): testnet for chain 97, mainnet for 56, nothing for a
// chain without an explorer or for anything that isn't a transaction hash or an address.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CHAIN_ID, EXPLORER_URL, explorerAddressUrl, explorerBase, explorerTxUrl, isTxHash } from '../src/chain.ts';

const HASH = `0x${'ab'.repeat(32)}`;
const ADDRESS = '0x1cc1b0a457056023f64c910ab4acab6288a08a8a';

void describe('explorer links', () => {
  void it('links to BscScan testnet for the chain SNAP! runs on', () => {
    assert.equal(CHAIN_ID, 97);
    assert.equal(EXPLORER_URL, 'https://testnet.bscscan.com');
    assert.equal(explorerTxUrl(HASH), `https://testnet.bscscan.com/tx/${HASH}`);
    assert.equal(explorerAddressUrl(ADDRESS), `https://testnet.bscscan.com/address/${ADDRESS}`);
  });

  void it('links to BscScan mainnet for chain 56, and nowhere for a chain it does not know', () => {
    assert.equal(explorerBase(56), 'https://bscscan.com');
    assert.equal(explorerTxUrl(HASH, 56), `https://bscscan.com/tx/${HASH}`);
    assert.equal(explorerAddressUrl(ADDRESS, 56), `https://bscscan.com/address/${ADDRESS}`);
    assert.equal(explorerBase(1), undefined);
    assert.equal(explorerTxUrl(HASH, 1), undefined);
    assert.equal(explorerAddressUrl(ADDRESS, 1), undefined);
  });

  void it('gives no link for something that is not a hash or an address', () => {
    for (const bad of [undefined, null, '', '0x', HASH.slice(0, -2), `${HASH}00`, `0x${'zz'.repeat(32)}`, ADDRESS, `${HASH}/../x`]) {
      assert.equal(explorerTxUrl(bad), undefined, String(bad));
      assert.equal(isTxHash(bad), false);
    }
    for (const bad of [undefined, null, '', HASH, `${ADDRESS}00`, `0x${'g'.repeat(40)}`]) assert.equal(explorerAddressUrl(bad), undefined, String(bad));
    assert.equal(isTxHash(HASH.toUpperCase().replace('0X', '0x')), true);
  });
});
