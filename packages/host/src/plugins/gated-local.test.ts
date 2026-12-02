/**
 * `ctx.http.fetch` to an address on this computer, the local network or a VPN.
 *
 * The bridge is faked with a table of what each name resolves to, refusing a non-public answer
 * with `not_public` unless the request carries `allowLocal` — the same contract the real one has,
 * without a network.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { PermissionError, parsePluginManifest, type Logger, type PluginManifest } from '@vrcnext/plugin-api';

import { NativeRequestError, type BridgeClient } from '../capabilities/native.js';
import { PermissionBroker } from '../permissions/broker.js';
import { GrantStore } from '../permissions/grant-store.js';
import { PluginGate } from '../permissions/plugin-gate.js';
import type { PromptRequest } from '../permissions/types.js';
import { MemoryStateService } from '../state/state-service.js';
import { GatedHttp } from './gated.js';

const logger: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, scoped: () => logger };

/** What the fake bridge's resolver answers for each name. */
const RESOLVES: Readonly<Record<string, string>> = {
  'people.example.ts.net': '100.110.97.44',
  'seenbook.example.com': '10.0.0.5',
  'loop.example.com': '127.0.0.1',
  'api.example.com': '93.184.216.34',
};

function isLocal(address: string): boolean {
  return /^(?:127\.|10\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.168\.)/u.test(address);
}

function manifest(permissions: string[]): PluginManifest {
  const { manifest: parsed } = parsePluginManifest({
    id: 'seen-reporter',
    name: 'Seen Reporter',
    version: '1.0.0',
    apiVersion: '^0.3.0',
    permissions,
  });
  assert.ok(parsed);
  return parsed;
}

interface Fixture {
  readonly api: GatedHttp;
  readonly prompts: PromptRequest[];
  readonly calls: Record<string, unknown>[];
}

function fixture(permissions: string[]): Fixture {
  const prompts: PromptRequest[] = [];
  const broker = new PermissionBroker({
    grants: new GrantStore(new MemoryStateService()),
    prompt: { ask: (request) => { prompts.push(request); return Promise.resolve('allow'); } },
    onUninstall: () => Promise.resolve(),
    log: () => undefined,
  });
  const gate = new PluginGate(manifest(permissions), broker, logger, new AbortController().signal);
  gate.seedDeclared();
  const calls: Record<string, unknown>[] = [];
  const bridge = {
    status: 'connected',
    call: (_service: string, _method: string, params: Record<string, unknown>) => {
      calls.push(params);
      const host = new URL(String(params['url'])).hostname;
      const address = RESOLVES[host] ?? host;
      if (params['allowLocal'] !== true && isLocal(address)) {
        return Promise.reject(new NativeRequestError('bad_request', `not_public: ${host} (${address}) is not a public address`));
      }
      return Promise.resolve({ status: 200, statusText: 'OK', url: String(params['url']), headers: {}, body: 'ok' });
    },
  } as unknown as BridgeClient;
  return { api: new GatedHttp(gate, new AbortController().signal, bridge), prompts, calls };
}

test('without network:local a name resolving to a private address is refused, as before', async () => {
  const f = fixture(['network']);
  await assert.rejects(
    () => f.api.fetch('https://seenbook.example.com/x'),
    (error: unknown) => error instanceof PermissionError && error.permission === 'network:local',
  );
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.['allowLocal'], undefined, 'nothing was sent as local');
});

test('without network:local an address literal on this machine is refused before any prompt', async () => {
  const f = fixture(['network']);
  for (const url of ['http://127.0.0.1:8080/', 'http://100.110.97.44/', 'http://[fd7a:115c:a1e0::1]/']) {
    await assert.rejects(
      () => f.api.fetch(url),
      (error: unknown) => error instanceof PermissionError && error.permission === 'network:local',
      url,
    );
  }
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.calls, []);
});

test('network:local without network reaches nothing', async () => {
  const f = fixture(['network:local']);
  await assert.rejects(() => f.api.fetch('http://100.110.97.44/'), PermissionError);
  assert.deepEqual(f.calls, []);
});

test('a granted plugin reaches a tailnet name, asked about it once as local and at high tone', async () => {
  const f = fixture(['network', 'network:local']);
  const response = await f.api.fetch('https://people.example.ts.net/api/events', { method: 'POST', body: '{}' });
  assert.equal(await response.text(), 'ok');
  assert.equal(f.prompts.length, 1, 'a .ts.net name is known to be local before the bridge says so');
  const prompt = f.prompts[0];
  assert.ok(prompt);
  assert.equal(prompt.kind, 'network:local');
  assert.equal(prompt.tone, 'high');
  assert.match(prompt.title, /people\.example\.ts\.net, an address on your local network or VPN/u);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [true]);
});

test('a granted plugin reaches loopback and RFC 1918 literals, named as such', async () => {
  const f = fixture(['network', 'network:local']);
  await f.api.fetch('http://127.0.0.1:8080/');
  await f.api.fetch('http://10.0.0.5/');
  assert.match(f.prompts[0]?.title ?? '', /127\.0\.0\.1:8080, an address on this computer/u);
  assert.match(f.prompts[1]?.title ?? '', /10\.0\.0\.5, an address on your local network or VPN/u);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [true, true]);
});

test('a name the page cannot place is asked about again as local once the bridge finds it is', async () => {
  const f = fixture(['network', 'network:local']);
  await f.api.fetch('https://loop.example.com/');
  assert.deepEqual(f.prompts.map((prompt) => prompt.kind), ['network', 'network:local']);
  assert.match(f.prompts[1]?.title ?? '', /loop\.example\.com, an address on this computer/u);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined, true]);
  // Saved: the next request goes straight to the bridge, still only as public first.
  await f.api.fetch('https://loop.example.com/');
  assert.equal(f.prompts.length, 2);
});

test('a public host is untouched by the grant: one ordinary prompt, never allowLocal', async () => {
  const f = fixture(['network', 'network:local']);
  await f.api.fetch('https://api.example.com/');
  assert.deepEqual(f.prompts.map((prompt) => prompt.kind), ['network']);
  assert.deepEqual(f.calls.map((call) => call['allowLocal']), [undefined]);
});
