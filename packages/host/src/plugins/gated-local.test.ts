/**
 * `ctx.http.fetch` to an address on this computer, the local network or a VPN.
 *
 * The bridge is faked with a table of what each name resolves to and the same contract as the
 * real one: public addresses always, plus the one class named in `allowLocal`, and otherwise a
 * `not_public: <class>:` refusal. No network.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { PermissionError, parsePluginManifest, type Logger, type PluginManifest } from '@vrcnext/plugin-api';

import { NativeRequestError, type BridgeClient } from '../capabilities/native.js';
import { PermissionBroker } from '../permissions/broker.js';
import { GrantStore } from '../permissions/grant-store.js';
import { PluginGate } from '../permissions/plugin-gate.js';
import { ANY_TARGET, type Decision, type PromptRequest } from '../permissions/types.js';
import { MemoryStateService } from '../state/state-service.js';
import { GatedHttp } from './gated.js';
import { placeOfHost } from './local-address.js';

const logger: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, scoped: () => logger };

function manifest(permissions: string[], optionalPermissions: string[] = []): PluginManifest {
  const { manifest: parsed } = parsePluginManifest({
    id: 'seen-reporter',
    name: 'Seen Reporter',
    version: '1.0.0',
    apiVersion: '^0.3.0',
    permissions,
    optionalPermissions,
  });
  assert.ok(parsed);
  return parsed;
}

interface Options {
  readonly permissions: string[];
  readonly optional?: string[];
  /** What each name resolves to; mutable so a test can re-point one between calls. */
  readonly resolves?: Record<string, string>;
  readonly answer?: (request: PromptRequest) => Decision;
  readonly connected?: boolean;
  readonly reply?: { status: number; headers: Record<string, string> };
}

interface Fixture {
  readonly api: GatedHttp;
  readonly prompts: PromptRequest[];
  readonly calls: Record<string, unknown>[];
  readonly broker: PermissionBroker;
  readonly gate: PluginGate;
  readonly resolves: Record<string, string>;
}

function fixture(options: Options): Fixture {
  const prompts: PromptRequest[] = [];
  const broker = new PermissionBroker({
    grants: new GrantStore(new MemoryStateService()),
    prompt: { ask: (request) => { prompts.push(request); return Promise.resolve(options.answer?.(request) ?? 'allow'); } },
    onUninstall: () => Promise.resolve(),
    log: () => undefined,
  });
  const gate = new PluginGate(manifest(options.permissions, options.optional), broker, logger, new AbortController().signal);
  gate.seedDeclared();
  const resolves = options.resolves ?? {
    'people.example.ts.net': '100.110.97.44',
    'seenbook.example.com': '10.0.0.5',
    'loop.example.com': '127.0.0.1',
    'api.example.com': '93.184.216.34',
  };
  const calls: Record<string, unknown>[] = [];
  const bridge = {
    status: options.connected === false ? 'disconnected' : 'connected',
    call: (_service: string, _method: string, params: Record<string, unknown>) => {
      calls.push(params);
      const host = new URL(String(params['url'])).hostname;
      const address = resolves[host] ?? host;
      const literal = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
      const place = placeOfHost(literal) ?? 'public';
      if (place !== 'public' && params['allowLocal'] !== place) {
        return Promise.reject(new NativeRequestError('bad_request', `not_public: ${place}: ${host} (${address}) is not a public address`));
      }
      const reply = options.reply ?? { status: 200, headers: {} };
      return Promise.resolve({ status: reply.status, statusText: '', url: String(params['url']), headers: reply.headers, body: reply.status === 200 ? 'ok' : '' });
    },
  } as unknown as BridgeClient;
  return { api: new GatedHttp(gate, new AbortController().signal, bridge), prompts, calls, broker, gate, resolves };
}

const isLocalRefusal = (error: unknown): boolean => error instanceof PermissionError && error.permission === 'network:local';

test('without network:local a name resolving to a private address is refused, as before', async () => {
  const f = fixture({ permissions: ['network'] });
  await assert.rejects(() => f.api.fetch('https://seenbook.example.com/x'), isLocalRefusal);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined], 'nothing was sent as local');
});

test('without network:local an address literal on this machine is refused before any prompt', async () => {
  const f = fixture({ permissions: ['network'] });
  for (const url of ['http://127.0.0.1:8080/', 'http://100.110.97.44/', 'http://[fd7a:115c:a1e0::1]/', 'http://[::7f00:1]/', 'http://[64:ff9b::7f00:1]/', 'http://127.0.0.1./']) {
    await assert.rejects(() => f.api.fetch(url), isLocalRefusal, url);
  }
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.calls, []);
});

test('network:local without network reaches nothing', async () => {
  const f = fixture({ permissions: ['network:local'] });
  await assert.rejects(() => f.api.fetch('http://100.110.97.44/'), PermissionError);
  assert.deepEqual(f.calls, []);
});

test('a tailnet name is tried as public first, then asked about as local at high tone', async () => {
  const f = fixture({ permissions: ['network', 'network:local'] });
  const response = await f.api.fetch('https://people.example.ts.net/api/events', { method: 'POST', body: '{}' });
  assert.equal(await response.text(), 'ok');
  assert.deepEqual(f.prompts.map((prompt) => prompt.kind), ['network', 'network:local']);
  const local = f.prompts[1];
  assert.ok(local);
  assert.equal(local.tone, 'high');
  assert.match(local.title, /people\.example\.ts\.net, an address on your local network or VPN/u);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined, 'network']);
});

test('a public Funnel name under .ts.net is never described as local', async () => {
  const f = fixture({ permissions: ['network', 'network:local'], resolves: { 'public.example.ts.net': '93.184.216.34' } });
  await f.api.fetch('https://public.example.ts.net/');
  assert.deepEqual(f.prompts.map((prompt) => prompt.kind), ['network']);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined]);
});

test('literals are named for their class and sent with exactly that class', async () => {
  const f = fixture({ permissions: ['network', 'network:local'] });
  const cases: readonly [string, string, RegExp][] = [
    ['http://127.0.0.1:8080/', 'computer', /127\.0\.0\.1:8080, an address on this computer/u],
    ['http://127.0.0.1./', 'computer', /127\.0\.0\.1, an address on this computer/u],
    ['http://[::7f00:1]/', 'computer', /an address on this computer/u],
    ['http://[64:ff9b::7f00:1]/', 'computer', /an address on this computer/u],
    ['http://10.0.0.5/', 'network', /10\.0\.0\.5, an address on your local network or VPN/u],
    ['http://169.254.169.254/latest/meta-data', 'link-local', /169\.254\.169\.254, a link-local address, where cloud servers hand out their credentials/u],
  ];
  for (const [url, place, title] of cases) {
    f.prompts.length = 0;
    f.calls.length = 0;
    await f.api.fetch(url);
    assert.match(f.prompts[0]?.title ?? '', title, url);
    assert.deepEqual(f.calls.map((call) => call['allowLocal']), [place], url);
  }
});

test('a name the page cannot place is asked about again as local once the bridge finds it is', async () => {
  const f = fixture({ permissions: ['network', 'network:local'] });
  await f.api.fetch('https://loop.example.com/');
  assert.deepEqual(f.prompts.map((prompt) => prompt.kind), ['network', 'network:local']);
  assert.match(f.prompts[1]?.title ?? '', /loop\.example\.com, an address on this computer/u);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined, 'computer']);
  await f.api.fetch('https://loop.example.com/');
  assert.equal(f.prompts.length, 2, 'both answers are saved');
});

test('a local prompt that is denied sends nothing more', async () => {
  const f = fixture({ permissions: ['network', 'network:local'], answer: (request) => (request.kind === 'network:local' ? 'deny' : 'allow') });
  await assert.rejects(() => f.api.fetch('https://seenbook.example.com/'), PermissionError);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined], 'no retry after a no');
});

test('a name that re-points at another class is asked about again, not reached under the old answer', async () => {
  const f = fixture({ permissions: ['network', 'network:local'] });
  await f.api.fetch('https://seenbook.example.com/');
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined, 'network']);
  // Rebound: the same name now answers with this computer, then the metadata address.
  f.resolves['seenbook.example.com'] = '127.0.0.1';
  await f.api.fetch('https://seenbook.example.com/');
  f.resolves['seenbook.example.com'] = '169.254.169.254';
  await f.api.fetch('https://seenbook.example.com/');
  const local = f.prompts.filter((prompt) => prompt.kind === 'network:local').map((prompt) => prompt.target);
  assert.deepEqual(local, ['GET seenbook.example.com network', 'GET seenbook.example.com computer', 'GET seenbook.example.com link-local']);
});

test('a re-pointed name the user refuses is not reached', async () => {
  const f = fixture({ permissions: ['network', 'network:local'], answer: (request) => (request.target.endsWith(' computer') ? 'deny' : 'allow') });
  await f.api.fetch('https://seenbook.example.com/');
  f.resolves['seenbook.example.com'] = '127.0.0.1';
  await assert.rejects(() => f.api.fetch('https://seenbook.example.com/'), PermissionError);
  assert.equal(f.calls.filter((call) => call['allowLocal'] === 'computer').length, 0);
});

test('a 3xx from a local host pointing at another local address is handed back, not followed', async () => {
  const f = fixture({ permissions: ['network', 'network:local'], reply: { status: 302, headers: { location: 'http://127.0.0.1:42081/v1/remote/eval' } } });
  const response = await f.api.fetch('http://10.0.0.5/');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'http://127.0.0.1:42081/v1/remote/eval');
  assert.equal(f.calls.length, 1);
});

test('an optional network:local revoked mid-session stops reaching local hosts', async () => {
  const f = fixture({ permissions: ['network'], optional: ['network:local'] });
  await assert.rejects(() => f.api.fetch('http://10.0.0.5/'), isLocalRefusal, 'not yet requested');
  assert.equal(await f.gate.request('network:local'), true);
  await f.api.fetch('http://10.0.0.5/');
  await f.broker.revoke(f.gate.subject.id, { kind: 'network:local', target: ANY_TARGET });
  await assert.rejects(() => f.api.fetch('http://10.0.0.5/'), isLocalRefusal, 'revoked');
});

test('with the bridge down, a placeable local host needs the grant on the page path too', async () => {
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (input: string | URL | Request) => {
    fetched.push(input instanceof Request ? input.url : input.toString());
    return Promise.resolve(new Response('page'));
  };
  try {
    const ungranted = fixture({ permissions: ['network'], connected: false });
    for (const url of ['http://router.lan/', 'http://localhost:8080/', 'http://nas/', 'http://192.168.2.1/']) {
      await assert.rejects(() => ungranted.api.fetch(url), isLocalRefusal, url);
    }
    assert.deepEqual(fetched, []);

    const granted = fixture({ permissions: ['network', 'network:local'], connected: false });
    await granted.api.fetch('http://router.lan/');
    await granted.api.fetch('http://127.0.0.1:8080/');
    assert.deepEqual(granted.prompts.map((prompt) => prompt.target), ['GET router.lan', 'GET router.lan network', 'GET 127.0.0.1:8080 computer']);
    assert.equal(fetched.length, 2);
    assert.deepEqual(granted.calls, [], 'the bridge was not used');
  } finally {
    globalThis.fetch = realFetch;
  }
});
