/**
 * The capability wrappers a plugin actually holds.
 *
 * Each one checks the category ceiling on every call and asks the broker about the concrete
 * target on first use. Async methods await the answer; sync methods (subscriptions, fire-and-
 * forget sends) run their effect once the answer arrives and return at once, so a plugin's
 * `activate` does not block on a modal.
 */

import {
  isCredentialHeader,
  type ActionArgs,
  type ActionName,
  type Bridge,
  type ClipboardApi,
  type DeepLinkApi,
  type DeepLinkEvent,
  type DeepLinkPrefix,
  type DisposableBag,
  type EventBus,
  type EventListener,
  type EventPayload,
  type GameLogApi,
  type GameLogEntry,
  type HostEnvelope,
  type HttpApi,
  type NativeApi,
  type NativeNotifyOptions,
  type NativeNotifyResult,
  type NativeTarget,
  type OscApi,
  type OscAvatarChangeEvent,
  type OscParamEvent,
  type Permission,
  PermissionError,
  type RequestOptions,
  type VrchatApi,
} from '@vrcnext/plugin-api';

import { NativeRequestError, type BridgeClient } from '../capabilities/native.js';
import { isAddressLiteral, isNotPublicRefusal, placeOfHost, placeOfRefusal } from './local-address.js';
import type { EventRouter } from '../events/event-router.js';
import type { PluginGate } from '../permissions/plugin-gate.js';
import {
  CREDENTIAL_EVENTS,
  actionPrompt,
  bridgePrompt,
  clipboardPrompt,
  eventPrompt,
  gamelogPrompt,
  interceptPrompt,
  localNetworkPrompt,
  type LocalPlace,
  networkPrompt,
  oscPrompt,
  vrchatPrompt,
} from '../permissions/prompts.js';
import { ANY_TARGET, type PromptRequest } from '../permissions/types.js';

/**
 * Subscribe once allowed. The returned unsubscribe works whether the answer is in or not: an
 * unsubscribe before the allow simply cancels the pending subscription.
 */
function lazySubscribe(
  gate: PluginGate,
  request: PromptRequest,
  bag: DisposableBag,
  subscribe: () => () => void,
): () => void {
  let unsubscribe: (() => void) | undefined;
  let cancelled = false;
  gate.whenAllowed(request, () => {
    if (cancelled) return;
    unsubscribe = subscribe();
    bag.add(unsubscribe);
  });
  return (): void => {
    cancelled = true;
    unsubscribe?.();
  };
}

/**
 * Wrap an object so every method call first checks the category ceiling. Non-function members
 * (`available`, `base`, `desktopAvailable`) stay readable, so a plugin can branch on them.
 */
export function categoryGuarded<T extends object>(gate: PluginGate, permission: Permission, inner: T): T {
  return new Proxy(inner, {
    get(target, property, receiver): unknown {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]): unknown => {
        gate.requireCategory(permission);
        return Reflect.apply(member, target, args);
      };
    },
  });
}

export class GatedEventBus implements EventBus {
  readonly #router: EventRouter;
  readonly #bag: DisposableBag;
  readonly #gate: PluginGate;

  constructor(router: EventRouter, bag: DisposableBag, gate: PluginGate) {
    this.#router = router;
    this.#bag = bag;
    this.#gate = gate;
  }

  on<T extends string>(type: T, listener: EventListener<T>): () => void {
    this.#gate.requireDeclared('host:events', type);
    return lazySubscribe(this.#gate, eventPrompt(this.#gate.subject, type), this.#bag, () =>
      this.#router.on(type, (payload) => { listener(payload as EventPayload<T>); }),
    );
  }

  once<T extends string>(type: T, listener: EventListener<T>): () => void {
    const unsubscribe = this.on(type, (payload) => {
      unsubscribe();
      listener(payload);
    });
    return unsubscribe;
  }

  onAny(listener: (envelope: HostEnvelope) => void): () => void {
    this.#gate.requireDeclared('host:events', ANY_TARGET);
    return lazySubscribe(this.#gate, eventPrompt(this.#gate.subject, ANY_TARGET), this.#bag, () =>
      this.#router.onAny((envelope) => {
        // A password is only ever handed to a listener that asked for it by name.
        if (!CREDENTIAL_EVENTS.has(envelope.type)) listener(envelope);
      }),
    );
  }

  async next<T extends string>(type: T, signal?: AbortSignal): Promise<EventPayload<T>> {
    this.#gate.requireDeclared('host:events', type);
    await this.#gate.check(eventPrompt(this.#gate.subject, type));
    return this.#router.next(type, signal);
  }
}

export class GatedBridge implements Bridge {
  readonly #inner: Bridge;
  readonly #gate: PluginGate;
  readonly #bag: DisposableBag;

  constructor(inner: Bridge, gate: PluginGate, bag: DisposableBag) {
    this.#inner = inner;
    this.#gate = gate;
    this.#bag = bag;
  }

  send(action: ActionName, args: ActionArgs = {}): void {
    this.#gate.requireDeclared('host:actions', action);
    this.#gate.whenAllowed(actionPrompt(this.#gate.subject, action, args), () => {
      this.#inner.send(action, args);
    });
  }

  async request<T extends string>(
    action: ActionName,
    args: ActionArgs,
    options: RequestOptions & { readonly expect: T },
  ): Promise<EventPayload<T>> {
    this.#gate.requireDeclared('host:actions', action);
    await this.#gate.check(actionPrompt(this.#gate.subject, action, args));
    return this.#inner.request(action, args, options);
  }

  interceptOutbound(interceptor: (action: ActionName, raw: string) => boolean | undefined): () => void {
    return lazySubscribe(this.#gate, interceptPrompt(this.#gate.subject), this.#bag, () =>
      this.#inner.interceptOutbound(interceptor),
    );
  }
}

/** Deep links are the `openDeepLink` event under another name, and are gated as that event. */
export class GatedDeepLinks implements DeepLinkApi {
  readonly #inner: DeepLinkApi;
  readonly #gate: PluginGate;
  readonly #bag: DisposableBag;

  constructor(inner: DeepLinkApi, gate: PluginGate, bag: DisposableBag) {
    this.#inner = inner;
    this.#gate = gate;
    this.#bag = bag;
  }

  on(listener: (event: DeepLinkEvent) => boolean | undefined): () => void {
    this.#gate.requireDeclared('host:events', 'openDeepLink');
    return lazySubscribe(
      this.#gate,
      eventPrompt(this.#gate.subject, 'openDeepLink'),
      this.#bag,
      () => this.#inner.on(listener),
    );
  }

  onPrefix(prefix: DeepLinkPrefix, listener: (event: DeepLinkEvent) => boolean | undefined): () => void {
    return this.on((event) => (event.prefix === prefix ? listener(event) : undefined));
  }
}

/** The bridge's `outbound.fetch` answer, before it is turned back into a `Response`. */
interface OutboundReply {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function toOutboundReply(value: unknown): OutboundReply | undefined {
  if (!isRecord(value)) return undefined;
  const { status, statusText, url, headers, body } = value;
  if (typeof status !== 'number' || typeof body !== 'string') return undefined;
  const pairs = isRecord(headers)
    ? Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    : [];
  return {
    status,
    statusText: typeof statusText === 'string' ? statusText : '',
    url: typeof url === 'string' ? url : '',
    headers: Object.fromEntries(pairs),
    body,
  };
}

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Refuses a request that would carry this machine's credentials off it.
 *
 * Checked here, before the bridge/page decision, because both paths would otherwise have to
 * remember: the bridge refuses these itself, but the page's `fetch` would send them happily. A
 * plugin authenticates to an API the way that API says to — a query parameter, or its own header.
 */
function refuseCredentials(url: URL, init: RequestInit | undefined): void {
  if (url.username !== '' || url.password !== '') {
    throw new PermissionError('network', 'the URL carries credentials in it; use the header the API names instead', url.host);
  }
  for (const [name] of new Headers(init?.headers).entries()) {
    if (isCredentialHeader(name)) {
      throw new PermissionError('network', `${name} would send this machine's credentials to ${url.host}; use the scheme the API names`, url.host);
    }
  }
}

/** What `init` carries that the bridge can be told about. Anything else has no wire form. */
function outboundParams(url: URL, init: RequestInit | undefined, allowLocal: LocalPlace | undefined): Record<string, unknown> {
  const body = init?.body;
  if (body !== undefined && body !== null && typeof body !== 'string') {
    throw new PermissionError('network', 'only a string body can be sent through the bridge', url.host);
  }
  const headers = new Headers(init?.headers);
  return {
    url: url.href,
    method: (init?.method ?? 'GET').toUpperCase(),
    headers: Object.fromEntries(headers.entries()),
    ...(typeof body === 'string' ? { body } : {}),
    // The one class of local address the user was asked about, and only then; leaving it out is
    // the bridge's public-only default.
    ...(allowLocal === undefined ? {} : { allowLocal }),
  };
}

/**
 * The only `fetch` a plugin has.
 *
 * Requests go through the bridge's `outbound` service whenever it is connected, and fall back to
 * the page's own `fetch` when it is not. The difference is not a detail: the page may only read
 * a cross-origin response the server has agreed to share, so an API that sends no CORS headers —
 * the Steam Web API, most plain JSON endpoints — is simply unreachable from here. The bridge is
 * not a browser and reaches them.
 *
 * Because it reaches further, nothing is assumed: every distinct host is asked about before the
 * first request to it, whether or not `plugin.json` declared it. A declared host is the plugin
 * saying where it means to go; the answer is the user's.
 *
 * A host on this computer, the local network or a VPN needs `network:local` as well, and is asked
 * about in words that say which: an address literal before anything is sent, a name once the
 * bridge reports what it resolved to. The bridge is then told the one class the user agreed to
 * (`allowLocal`). Without the permission such a request fails with a `PermissionError` naming
 * `network:local`.
 */
export class GatedHttp implements HttpApi {
  readonly #gate: PluginGate;
  readonly #signal: AbortSignal;
  readonly #bridge: BridgeClient | undefined;

  constructor(gate: PluginGate, signal: AbortSignal, bridge?: BridgeClient) {
    this.#gate = gate;
    this.#signal = signal;
    this.#bridge = bridge;
  }

  async fetch(url: string | URL, init?: RequestInit): Promise<Response> {
    let parsed: URL;
    try {
      parsed = url instanceof URL ? url : new URL(url);
    } catch {
      throw new PermissionError('network', `"${String(url)}" is not an absolute URL`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new PermissionError('network', `${parsed.protocol} is not http(s)`, parsed.host);
    }
    // Before the prompt: a request that cannot be made is not worth asking the user about.
    refuseCredentials(parsed, init);
    // A literal is placed exactly, so a local one needs the permission and its own prompt before
    // anything is sent. A name — even a conventionally local one, which can be public through
    // Tailscale Funnel or a split horizon — goes as public first and the bridge says what it is.
    const literal = isAddressLiteral(parsed.hostname);
    const literalPlace = literal ? placeOfHost(parsed.hostname) : undefined;
    let scope: LocalPlace | undefined;
    if (literalPlace !== undefined && literalPlace !== 'public') {
      // Both categories: `network:local` widens `network`, it does not replace it.
      this.#gate.requireCategory('network');
      await this.#gate.check(localNetworkPrompt(this.#gate.subject, parsed, init, literalPlace));
      scope = literalPlace;
    } else {
      await this.#gate.check(networkPrompt(this.#gate.subject, parsed, init));
    }
    // The plugin's lifetime signal is always attached; a caller's own signal is honoured too.
    const signal =
      init?.signal instanceof AbortSignal ? AbortSignal.any([this.#signal, init.signal]) : this.#signal;
    signal.throwIfAborted();
    const bridge = this.#bridge;
    if (bridge?.status === 'connected') {
      return this.#bridgeFetch(bridge, { url: parsed, init, allowLocal: scope }, signal);
    }
    await this.#checkFallback(parsed, init, scope);
    // Without the bridge this is the page's own fetch, which would attach the page's cookies to
    // a same-site URL and its referrer to any of them. Neither is the plugin's to send, and the
    // caller cannot loosen it: these come after `init`.
    return globalThis.fetch(parsed, { ...init, signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  }

  /**
   * The page's own `fetch` resolves names itself and checks nothing, so a host the page can place
   * as local — a literal, or a conventionally local name — is refused there without
   * `network:local`, and asked about as local with it. A name the page cannot place is not
   * checked at all on this path: only the bridge can resolve it.
   */
  async #checkFallback(url: URL, init: RequestInit | undefined, asked: LocalPlace | undefined): Promise<void> {
    const place = placeOfHost(url.hostname);
    if (place === undefined || place === 'public' || place === asked) return;
    if (!this.#gate.has('network:local')) {
      throw new PermissionError('network:local', `${url.host} is on this computer or its network`, url.host);
    }
    await this.#gate.check(localNetworkPrompt(this.#gate.subject, url, init, place));
  }

  /**
   * One request through the bridge, re-asked in local words while the bridge reports the host as
   * a class of address the user has not been asked about.
   *
   * The bridge only ever reaches public addresses plus the one class named in `allowLocal`, so
   * a name that re-resolves between the prompt and the connect — from the local network to this
   * computer, say, or to the metadata address — comes back refused with what it found, and is
   * asked about as that, rather than reached under an answer to a different question.
   */
  async #bridgeFetch(
    bridge: BridgeClient,
    first: { readonly url: URL; readonly init: RequestInit | undefined; readonly allowLocal: LocalPlace | undefined },
    signal: AbortSignal,
  ): Promise<Response> {
    const { url, init } = first;
    let scope = first.allowLocal;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#viaBridge(bridge, { url, init, allowLocal: scope }, signal);
      } catch (error) {
        if (!(error instanceof NativeRequestError) || !isNotPublicRefusal(error.detail)) throw error;
        if (!this.#gate.has('network:local')) {
          throw new PermissionError('network:local', `${url.host} is not a public address`, url.host);
        }
        const found = placeOfRefusal(error.detail);
        // The same class refused twice, or a name that keeps moving: not something to keep asking.
        if (found === scope || attempt >= 2) throw error;
        await this.#gate.check(localNetworkPrompt(this.#gate.subject, url, init, found));
        signal.throwIfAborted();
        scope = found;
      }
    }
  }

  /**
   * Aborting stops the wait: the promise rejects with the signal's reason (an `AbortError` unless
   * the caller chose another) and the bridge's eventual answer is dropped.
   */
  async #viaBridge(
    bridge: BridgeClient,
    request: { readonly url: URL; readonly init: RequestInit | undefined; readonly allowLocal: LocalPlace | undefined },
    signal: AbortSignal,
  ): Promise<Response> {
    const { url, init, allowLocal } = request;
    const answer = await bridge.call('outbound', 'fetch', outboundParams(url, init, allowLocal), { signal });
    signal.throwIfAborted();
    const reply = toOutboundReply(answer);
    if (reply === undefined) throw new TypeError('The bridge answered the request with something else.');
    // These statuses carry no body at all, and the Response constructor refuses one for them.
    const body = NULL_BODY_STATUSES.has(reply.status) ? null : reply.body;
    const response = new Response(body, {
      status: reply.status,
      statusText: reply.statusText,
      headers: reply.headers,
    });
    // The bridge does not follow redirects: a 3xx comes back as it was sent, `Location` and all,
    // for the plugin to follow (through this gate, so the new host is asked about) or not.
    // `url` is read-only on Response and would otherwise read as '', so it is set here.
    Object.defineProperty(response, 'url', { value: reply.url === '' ? url.href : reply.url });
    return response;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The bridge services a plugin may reach through `ctx.native.call`.
 *
 * Everything else the bridge serves is the host's: `state` holds every plugin's settings and the
 * permission grants themselves, `plugins` installs code, `outbound` and `osc` have gates of their
 * own behind `ctx.http` and `ctx.osc`, `sql` and `logs` read the user's data, and `remote` runs
 * code in the page. A grant is remembered per `service/method` and not per parameters, so one
 * "allow" of `state/set` would otherwise let a plugin rewrite its own grants. A service the
 * bridge grows later becomes reachable when it is added here, not before.
 */
export const PLUGIN_BRIDGE_SERVICES: ReadonlySet<string> = new Set(['notify']);

export class GatedNative implements NativeApi {
  readonly #client: BridgeClient;
  readonly #gate: PluginGate;

  constructor(client: BridgeClient, gate: PluginGate) {
    this.#client = client;
    this.#gate = gate;
  }

  async targets(): Promise<readonly NativeTarget[]> {
    const body = await this.call('notify', 'targets', {});
    const targets = isRecord(body) ? body['targets'] : undefined;
    return Array.isArray(targets) ? (targets as NativeTarget[]) : [];
  }

  /** Bridge and transport failures become `ok: false`; a permission refusal still rejects. */
  async notify(options: NativeNotifyOptions): Promise<NativeNotifyResult> {
    try {
      return (await this.call('notify', 'send', options)) as NativeNotifyResult;
    } catch (error) {
      if (error instanceof PermissionError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, delivered: [], failed: [{ sink: 'bridge', error: message }] };
    }
  }

  async call(service: string, method: string, params: unknown = {}): Promise<unknown> {
    if (!PLUGIN_BRIDGE_SERVICES.has(service)) {
      throw new PermissionError(
        'native',
        `the bridge service "${service}" is not available to plugins; use its ctx API`,
        `${service}/${method}`,
      );
    }
    await this.#gate.check(bridgePrompt(this.#gate.subject, service, method, params));
    return this.#client.call(service, method, params);
  }
}

/**
 * The methods that answer from what the page already holds, and what each says before the grant
 * is in.
 *
 * These are synchronous by design — a caller reads them inside a render, not in an await — so the
 * proxy must not turn them into promises. It cannot await the prompt either, so each one answers
 * with its own "nothing known" shape until the grant arrives: `undefined` for a name, all-zero
 * counts, all-unknown moderations. A promise here is not a harmless delay, it is a wrong value
 * that survives `??` and prints as `{}`.
 */
type VrchatSyncMethod = {
  [K in keyof VrchatApi]: VrchatApi[K] extends (...args: never[]) => infer R
    ? (R extends Promise<unknown> ? never : K)
    : never;
}[keyof VrchatApi];

/** Typed by the interface, so a new synchronous method fails to compile until it is listed. */
const VRCHAT_SYNC: { readonly [K in VrchatSyncMethod]: () => ReturnType<VrchatApi[K]> } = {
  self: () => undefined,
  name: () => undefined,
  moderationCounts: () => ({ blocked: 0, muted: 0, hiddenAvatar: 0, interactOff: 0, muteChat: 0 }),
  moderations: () => ({ blocked: undefined, muted: undefined, chatMuted: undefined, avatarHidden: undefined, interactOff: undefined }),
};

/**
 * Asked once per plugin. Every awaitable method awaits that one answer; the synchronous ones in
 * {@link VRCHAT_SYNC} start the prompt and answer with nothing until the grant is in.
 *
 * Without that start a plugin whose first VRChat call is `self()` would never be asked at all:
 * it would read `undefined`, conclude nobody is signed in, and return before reaching the
 * awaited call that would have prompted.
 */
export function gatedVrchat(inner: VrchatApi, gate: PluginGate): VrchatApi {
  const request = vrchatPrompt(gate.subject);
  let asked = false;
  const start = (): void => {
    if (asked) return;
    asked = true;
    gate.whenAllowed(request, () => undefined);
  };
  return new Proxy(inner, {
    get(target, property, receiver): unknown {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== 'function') return member;
      const sync: Readonly<Record<string, (() => unknown) | undefined>> = VRCHAT_SYNC;
      // Own properties only: `toString` is not a synchronous VRChat method, whatever the
      // prototype says.
      const empty = typeof property === 'string' && Object.hasOwn(VRCHAT_SYNC, property) ? sync[property] : undefined;
      if (empty !== undefined) {
        return (...args: unknown[]): unknown => {
          gate.requireCategory('vrchat');
          if (gate.isAllowed(request)) return Reflect.apply(member, target, args);
          start();
          return empty();
        };
      }
      return async (...args: unknown[]): Promise<unknown> => {
        await gate.check(request);
        return Reflect.apply(member, target, args) as unknown;
      };
    },
  });
}

export class GatedClipboard implements ClipboardApi {
  readonly #gate: PluginGate;

  constructor(gate: PluginGate) {
    this.#gate = gate;
  }

  async writeText(text: string): Promise<void> {
    await this.#gate.check(clipboardPrompt(this.#gate.subject, 'write'));
    await globalThis.navigator.clipboard.writeText(text);
  }

  async readText(): Promise<string> {
    await this.#gate.check(clipboardPrompt(this.#gate.subject, 'read'));
    return globalThis.navigator.clipboard.readText();
  }
}

/** Asked once per plugin; every method waits for that one answer. */
export class GatedOsc implements OscApi {
  readonly #inner: OscApi;
  readonly #gate: PluginGate;
  readonly #bag: DisposableBag;

  constructor(inner: OscApi, gate: PluginGate, bag: DisposableBag) {
    this.#inner = inner;
    this.#gate = gate;
    this.#bag = bag;
  }

  get available(): boolean {
    return this.#inner.available;
  }

  #when(effect: () => void): void {
    this.#gate.whenAllowed(oscPrompt(this.#gate.subject), effect);
  }

  connect(): void {
    this.#when(() => { this.#inner.connect(); });
  }

  disconnect(): void {
    this.#when(() => { this.#inner.disconnect(); });
  }

  send(name: string, kind: 'bool' | 'int' | 'float', value: boolean | number): void {
    this.#when(() => { this.#sendAs(false, name, kind, value); });
  }

  sendRaw(address: string, kind: 'bool' | 'int' | 'float', value: boolean | number): void {
    this.#when(() => { this.#sendAs(true, address, kind, value); });
  }

  /** The overloads only exist for callers; forwarding needs one concrete shape. */
  #sendAs(raw: boolean, name: string, kind: 'bool' | 'int' | 'float', value: boolean | number): void {
    const target = this.#inner;
    if (kind === 'bool') {
      if (raw) target.sendRaw(name, 'bool', value === true);
      else target.send(name, 'bool', value === true);
      return;
    }
    const number = typeof value === 'number' ? value : value ? 1 : 0;
    if (raw) target.sendRaw(name, kind, number);
    else target.send(name, kind, number);
  }

  onParam(listener: (event: OscParamEvent) => void): () => void {
    return lazySubscribe(this.#gate, oscPrompt(this.#gate.subject), this.#bag, () =>
      this.#inner.onParam(listener),
    );
  }

  onAvatarChange(listener: (event: OscAvatarChangeEvent) => void): () => void {
    return lazySubscribe(this.#gate, oscPrompt(this.#gate.subject), this.#bag, () =>
      this.#inner.onAvatarChange(listener),
    );
  }
}

export class GatedGameLog implements GameLogApi {
  readonly #inner: GameLogApi;
  readonly #gate: PluginGate;
  readonly #bag: DisposableBag;

  constructor(inner: GameLogApi, gate: PluginGate, bag: DisposableBag) {
    this.#inner = inner;
    this.#gate = gate;
    this.#bag = bag;
  }

  on(listener: (entry: GameLogEntry) => void): () => void {
    return lazySubscribe(this.#gate, gamelogPrompt(this.#gate.subject), this.#bag, () =>
      this.#inner.on(listener),
    );
  }

  onType(type: string, listener: (entry: GameLogEntry) => void): () => void {
    return this.on((entry) => {
      if (entry.type === type) listener(entry);
    });
  }

  async history(signal?: AbortSignal): Promise<readonly GameLogEntry[]> {
    await this.#gate.check(gamelogPrompt(this.#gate.subject));
    return this.#inner.history(signal);
  }
}
