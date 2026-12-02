import assert from 'node:assert/strict';
import { test } from 'vitest';

import { isNotPublicRefusal, placeOfHost, placeOfRefusal } from './local-address.js';

test('address literals are placed exactly, as URL writes them', () => {
  const cases: readonly [string, string][] = [
    ['http://127.0.0.1/', 'computer'],
    ['http://0.0.0.0/', 'computer'],
    ['http://[::1]/', 'computer'],
    ['http://10.1.2.3/', 'network'],
    ['http://172.16.0.1/', 'network'],
    ['http://192.168.2.11/', 'network'],
    ['http://100.110.97.44/', 'network'],
    ['http://169.254.169.254/', 'network'],
    ['http://[fd7a:115c:a1e0::1]/', 'network'],
    ['http://[fe80::1]/', 'network'],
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

test("the bridge's refusal is recognised and its address placed", () => {
  const detail = 'not_public: loop.example.com (127.0.0.1) is not a public address';
  assert.equal(isNotPublicRefusal(detail), true);
  assert.equal(isNotPublicRefusal('denied: the user did not confirm'), false);
  assert.equal(placeOfRefusal(detail, 'loop.example.com'), 'computer');
  assert.equal(placeOfRefusal('not_public: x (fd00::1) is not a public address', 'x.example.com'), 'network');
  assert.equal(placeOfRefusal('not_public: x.example.com is not a public address', 'x.example.com'), 'network');
});
