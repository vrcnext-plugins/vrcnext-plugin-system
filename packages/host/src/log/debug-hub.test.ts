import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'vitest';

import { DebugHub } from './debug-hub.js';
import { LogSink } from './log-sink.js';

let sink: LogSink;
let hub: DebugHub;

const store = new Map<string, string>();
const storageMock: Storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); },
  clear: () => { store.clear(); },
  key: (index: number) => [...store.keys()][index] ?? null,
  get length() { return store.size; },
};

beforeEach(() => {
  store.clear();
  (globalThis as Record<string, unknown>)['localStorage'] = storageMock;
  sink = new LogSink();
  hub = new DebugHub(sink);
});

afterEach(() => {
  hub.dispose();
  sink.dispose();
  store.clear();
});

test('captures console.error and console.warn when enabled', () => {
  hub.enabled = true;
  assert.equal(hub.enabled, true);

  console.error('test error message', new Error('boom'));
  console.warn('test warning message');

  const records = sink.records;
  const errRecord = records.find((r) => r.scope === 'console' && r.level === 'error');
  const warnRecord = records.find((r) => r.scope === 'console' && r.level === 'warn');

  assert.ok(errRecord, 'console.error record missing');
  assert.ok(errRecord.message.includes('test error message'));
  assert.ok(errRecord.message.includes('boom'));

  assert.ok(warnRecord, 'console.warn record missing');
  assert.ok(warnRecord.message.includes('test warning message'));
});

test('restores original console when disabled', () => {
  hub.enabled = true;
  hub.enabled = false;

  const countBefore = sink.records.length;
  console.error('should not be captured');

  assert.equal(sink.records.length, countBefore);
});

test('console.log is mirrored only when opted in, and only while debug is on', () => {
  const logged = (text: string): boolean => sink.records.some((r) => r.scope === 'console' && r.message.includes(text));

  hub.enabled = true;
  console.log('plain-one', { a: 1 });
  assert.equal(logged('plain-one'), false, 'off by default');

  hub.mirrorConsoleLog = true;
  console.log('plain-two', { a: 1 });
  const rec = sink.records.find((r) => r.message.includes('plain-two'));
  assert.ok(rec);
  assert.equal(rec.level, 'debug');
  assert.ok(rec.message.includes('{"a":1}'), 'objects are written as JSON');

  hub.enabled = false;
  console.log('plain-three');
  assert.equal(logged('plain-three'), false, 'debug off unhooks it too');
  assert.equal(hub.mirrorConsoleLog, true, 'the choice survives for next time');
});

test('the console.log choice persists across a reload', () => {
  hub.enabled = true;
  hub.mirrorConsoleLog = true;
  hub.dispose();
  const next = new DebugHub(sink);
  assert.equal(next.mirrorConsoleLog, true);
  console.log('after-reload');
  assert.ok(sink.records.some((r) => r.message.includes('after-reload')));
  next.dispose();
});

test('uncaught errors and unhandled rejections are recorded while enabled', () => {
  const target = new EventTarget();
  const g = globalThis as Record<string, unknown>;
  g['addEventListener'] = target.addEventListener.bind(target);
  g['removeEventListener'] = target.removeEventListener.bind(target);
  try {
    const own = new DebugHub(sink);
    own.enabled = true;
    const err = Object.assign(new Event('error'), { error: new Error('kaboom'), filename: 'app.js', lineno: 3, colno: 7 });
    target.dispatchEvent(err);
    const rej = Object.assign(new Event('unhandledrejection'), { reason: 'nope' });
    target.dispatchEvent(rej);
    const uncaught = sink.records.filter((r) => r.scope === 'uncaught');
    assert.equal(uncaught.length, 2);
    assert.ok(uncaught[0]?.message.includes('kaboom') && uncaught[0].message.includes('app.js:3:7'));
    assert.ok(uncaught[1]?.message.includes('nope'));

    own.enabled = false;
    target.dispatchEvent(Object.assign(new Event('error'), { message: 'later' }));
    assert.equal(sink.records.filter((r) => r.scope === 'uncaught').length, 2, 'listeners removed');
    own.dispose();
  } finally {
    delete g['addEventListener'];
    delete g['removeEventListener'];
  }
});

test('logs UI events only when enabled', () => {
  hub.enabled = false;
  hub.logUi('Button clicked', 'Sidebar');
  assert.equal(sink.records.filter((r) => r.scope === 'ui').length, 0);

  hub.enabled = true;
  hub.logUi('Button clicked', 'Sidebar');
  const uiRecord = sink.records.find((r) => r.scope === 'ui');
  assert.ok(uiRecord);
  assert.equal(uiRecord.message, 'Button clicked: Sidebar');
  assert.equal(uiRecord.level, 'debug');
});

test('the switch decides whether a debug record is written at all', () => {
  store.clear();
  const ownSink = new LogSink();
  const ownHub = new DebugHub(ownSink);
  assert.equal(ownSink.minLevel, 'info', 'off by default: nobody asked for the detail');

  ownSink.write('debug', 'club-security', 'avatar thumbnail: using avatar.thumbnailImageUrl', []);
  assert.equal(ownSink.records.some((r) => r.level === 'debug'), false, 'dropped, not merely hidden');

  ownHub.enabled = true;
  assert.equal(ownSink.minLevel, 'debug');
  ownSink.write('debug', 'club-security', 'avatar thumbnail: using avatar.thumbnailImageUrl', []);
  assert.equal(ownSink.records.some((r) => r.level === 'debug'), true);

  ownHub.enabled = false;
  assert.equal(ownSink.minLevel, 'info');
  ownHub.dispose();
});
