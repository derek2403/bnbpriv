// The one domain the apps live on (wallet-ui/site.ts): every address the web app, the mobile app, the extension and
// the backend use is derived from SNAP_DOMAIN, so moving to another domain is one setting (docs/SWITCH-DOMAIN.md).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { BACKEND_HOST, classify, DIRECT_HOSTS, WEB_HOST as HOSTS_WEB_HOST } from '../../wallet-ui/nym/hosts.ts';
import {
  API_ORIGIN,
  DEFAULT_SITE_DOMAIN,
  isSiteHost,
  SITE_DOMAIN,
  siteAddresses,
  siteDomain,
  WEB_ORIGIN,
} from '../../wallet-ui/site.ts';

const site = new URL('../../wallet-ui/site.ts', import.meta.url);

/** The derived addresses with SNAP_DOMAIN set to `value` (or unset), read in a fresh node process. */
function addressesWith(value: string | undefined): Record<string, string> {
  const env = { ...process.env };
  delete env.SNAP_DOMAIN;
  if (value !== undefined) env.SNAP_DOMAIN = value;
  const code = `const s = await import(${JSON.stringify(site.href)}); console.log(JSON.stringify({ SITE_DOMAIN: s.SITE_DOMAIN, WEB_HOST: s.WEB_HOST, WEB_ORIGIN: s.WEB_ORIGIN, MOBILE_HOST: s.MOBILE_HOST, MOBILE_ORIGIN: s.MOBILE_ORIGIN, API_HOST: s.API_HOST, API_ORIGIN: s.API_ORIGIN }));`;
  return JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { env, encoding: 'utf8' })) as Record<string, string>;
}

void describe('the site domain', () => {
  void it('defaults to snapwallet.xyz, with every address derived from it', () => {
    assert.equal(DEFAULT_SITE_DOMAIN, 'snapwallet.xyz');
    assert.deepEqual(addressesWith(undefined), {
      SITE_DOMAIN: 'snapwallet.xyz',
      WEB_HOST: 'snapwallet.xyz',
      WEB_ORIGIN: 'https://snapwallet.xyz',
      MOBILE_HOST: 'm.snapwallet.xyz',
      MOBILE_ORIGIN: 'https://m.snapwallet.xyz',
      API_HOST: 'api.snapwallet.xyz',
      API_ORIGIN: 'https://api.snapwallet.xyz',
    });
    assert.deepEqual(addressesWith(''), addressesWith(undefined));
  });

  void it('moves every address when SNAP_DOMAIN is set', () => {
    assert.deepEqual(addressesWith('example.com'), {
      SITE_DOMAIN: 'example.com',
      WEB_HOST: 'example.com',
      WEB_ORIGIN: 'https://example.com',
      MOBILE_HOST: 'm.example.com',
      MOBILE_ORIGIN: 'https://m.example.com',
      API_HOST: 'api.example.com',
      API_ORIGIN: 'https://api.example.com',
    });
    assert.equal(addressesWith('example.com').API_ORIGIN, siteAddresses('example.com').API_ORIGIN);
  });

  void it('takes a pasted address as its domain and refuses what is not a domain', () => {
    assert.equal(siteDomain(' https://Example.COM/ '), 'example.com');
    assert.equal(siteDomain('snap.example.co.uk'), 'snap.example.co.uk');
    assert.equal(siteDomain(undefined), DEFAULT_SITE_DOMAIN);
    for (const bad of ['example', 'exa mple.com', 'example.com/path', 'https://example.com:8443', '-x.com', 'a..com']) {
      assert.throws(() => siteDomain(bad), /SNAP_DOMAIN/, bad);
    }
  });

  void it('names the site hosts and nothing that merely ends the same', () => {
    assert.ok(isSiteHost('example.com', 'example.com'));
    assert.ok(isSiteHost('API.example.com', 'example.com'));
    assert.ok(!isSiteHost('badexample.com', 'example.com'));
    assert.ok(!isSiteHost('example.com.evil.net', 'example.com'));
  });

  void it('is what the wallet uses for the backend, the web app and the Balanced policy', () => {
    // These tests run without SNAP_DOMAIN unless it is set on purpose.
    assert.equal(BACKEND_HOST, new URL(API_ORIGIN).host);
    assert.equal(HOSTS_WEB_HOST, new URL(WEB_ORIGIN).host);
    assert.ok(DIRECT_HOSTS.includes(BACKEND_HOST) && DIRECT_HOSTS.includes(HOSTS_WEB_HOST));
    assert.equal(classify(new URL(`${API_ORIGIN}/activity`), false), 'backend');
    assert.equal(classify(new URL(`${WEB_ORIGIN}/api/quotes`), false), 'prices');
    assert.equal(classify(new URL(`https://not${SITE_DOMAIN}/api/quotes`), false), 'other');
  });

  void it('has the same default as the server (compose.yaml), and no other place in the code names the domain', () => {
    const compose = readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8');
    const defaults = [...compose.matchAll(/\$\{WEB_DOMAIN:-([^}]+)\}/g)].map((m) => m[1]);
    assert.ok(defaults.length >= 4);
    for (const d of defaults) assert.equal(d, DEFAULT_SITE_DOMAIN);
    assert.doesNotMatch(compose, /API_DOMAIN:\?/, 'API_DOMAIN must default to api.WEB_DOMAIN');
    for (const file of ['wallet-ui/snap.ts', 'wallet-ui/nym/hosts.ts', 'wallet-ui/payLinks.ts', 'wallet-ui/apps/marketLinks.ts', 'wallet-ui/useQuotes.ts', 'wallet-ui/walletconnect/sdk.ts']) {
      const src = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      assert.doesNotMatch(src, /snapwallet\.xyz/, `${file} names the domain: use wallet-ui/site.ts`);
    }
  });
});
