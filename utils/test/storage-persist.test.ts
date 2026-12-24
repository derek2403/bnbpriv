// When the wallet UI says this browser won't keep the wallet (wallet-ui/storagePersist.ts). The bug: on an iPad in
// Safari, snapwallet.xyz asked for the recovery phrase on every visit, with no word about why. Now storage that refuses
// a write, or a refused keep request in what looks like a private window, gets a calm notice; an iPhone or iPad tab
// whose storage may be cleared gets a softer Home Screen tip; a plain refusal (Chrome, on a site with little use) says
// nothing.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { privateWindowError, storageAdvice, type StorageFacts } from '../../wallet-ui/storagePersist.ts';

const desktop: StorageFacts = { storageWorks: true, persisted: true, ephemeral: false, ios: false, standalone: false };

void describe('storage advice', () => {
  void it('says nothing when the storage is kept', () => {
    assert.equal(storageAdvice(desktop), 'ok');
    assert.equal(storageAdvice({ ...desktop, ios: true }), 'ok');
  });

  void it('says nothing for a plain refusal in a normal desktop window (Chrome refuses little-used sites)', () => {
    assert.equal(storageAdvice({ ...desktop, persisted: false }), 'ok');
    assert.equal(storageAdvice({ ...desktop, persisted: null }), 'ok');
  });

  void it("won't keep: storage refuses a write, whatever else is true", () => {
    assert.equal(storageAdvice({ ...desktop, storageWorks: false }), 'wont-keep');
    assert.equal(storageAdvice({ ...desktop, storageWorks: false, ios: true, standalone: true }), 'wont-keep');
  });

  void it("won't keep: a refused or unsupported keep request in what looks like a private window", () => {
    assert.equal(storageAdvice({ ...desktop, persisted: false, ephemeral: true }), 'wont-keep');
    assert.equal(storageAdvice({ ...desktop, persisted: null, ephemeral: true, ios: true }), 'wont-keep');
    // Kept after all: the private-window guess doesn't matter.
    assert.equal(storageAdvice({ ...desktop, persisted: true, ephemeral: true }), 'ok');
  });

  void it('Home Screen tip: an iPhone or iPad browser tab whose storage may be cleared', () => {
    assert.equal(storageAdvice({ ...desktop, persisted: false, ios: true }), 'home-screen');
    assert.equal(storageAdvice({ ...desktop, persisted: null, ios: true }), 'home-screen');
    // Already on the Home Screen: nothing to suggest.
    assert.equal(storageAdvice({ ...desktop, persisted: false, ios: true, standalone: true }), 'ok');
  });
});

void describe('private window errors', () => {
  void it("recognises Safari's and Firefox's", () => {
    assert.equal(privateWindowError('UnknownError: The operation failed for an unknown transient reason (e.g. out of memory).'), true);
    assert.equal(privateWindowError('SecurityError: Security error when calling GetDirectory'), true);
  });
  void it('ignores anything else', () => {
    assert.equal(privateWindowError('NotAllowedError: The request is not allowed'), false);
    assert.equal(privateWindowError(''), false);
  });
});
