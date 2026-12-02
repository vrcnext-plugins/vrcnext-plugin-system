import assert from 'node:assert/strict';
import { test } from 'vitest';

import { isAddressLiteral, isNotPublicRefusal, placeOfHost, placeOfRefusal } from './local-address.js';

test('address literals are placed exactly, as URL writes them', () => {
  const cases: readonly [string, string][] = [
    ['http://127.0.0.1/', 'computer'],
    ['http://0.0.0.0/', 'computer'],
    ['http://[::1]/', 'computer'],
    ['http://10.1.2.3/', 'network'],
    ['http://172.16.0.1/', 'network'],
    ['http://192.168.2.11/', 'network'],
    ['http://100.110.97.44/', 'network'],
    ['http://169.254.169.254/', 'link-local'],
    ['http://[fd7a:115c:a1e0::1]/', 'network'],
    ['http://[fe80::1]/', 'link-local'],
    ['http://[fec0::1]/', 'network'],
    ['http://[feff::1]/', 'network'],
    ['http://[::7f00:1]/', 'computer'],
    ['http://[64:ff9b::7f00:1]/', 'computer'],
    ['http://127.0.0.1./', 'computer'],
    ['http://[::ffff:127.0.0.1]/', 'computer'],
    ['http://2130706433/', 'computer'],
    ['http://93.184.216.34/', 'public'],
    ['http://100.128.0.1/', 'public'],
    ['http://172.32.0.1/', 'public'],
    ['http://[2606:4700::1111]/', 'public'],
  ];
  for (const [url, place] of cases) {
    assert.equal(placeOfHost(new URL(url).hostname), place, url);
  }
});

test('conventionally local names are placed, any other name is not', () => {
  assert.equal(placeOfHost('localhost'), 'computer');
  assert.equal(placeOfHost('app.localhost'), 'computer');
  assert.equal(placeOfHost('nas'), 'network');
  assert.equal(placeOfHost('printer.local'), 'network');
  assert.equal(placeOfHost('people.example.ts.net'), 'network');
  assert.equal(placeOfHost('People.Example.TS.net.'), 'network');
  assert.equal(placeOfHost('api.example.com'), undefined);
});

test("the bridge's refusal is recognised and its class taken as given", () => {
  assert.equal(isNotPublicRefusal('not_public: computer: loop.example.com (127.0.0.1) is not a public address'), true);
  assert.equal(isNotPublicRefusal('denied: the user did not confirm'), false);
  assert.equal(placeOfRefusal('not_public: computer: loop.example.com (127.0.0.1) is not a public address'), 'computer');
  assert.equal(placeOfRefusal('not_public: link-local: m.example.com (169.254.169.254) is not a public address'), 'link-local');
  assert.equal(placeOfRefusal('not_public: network: x (fd00::1) is not a public address'), 'network');
  assert.equal(placeOfRefusal('not_public: garbled'), 'network');
});

test('address literals are told from names', () => {
  for (const host of ['127.0.0.1', '[::1]', '[64:ff9b::7f00:1]']) assert.equal(isAddressLiteral(host), true, host);
  for (const host of ['localhost', 'nas', '1.example.com', '127.0.0.1.nip.io']) assert.equal(isAddressLiteral(host), false, host);
});
