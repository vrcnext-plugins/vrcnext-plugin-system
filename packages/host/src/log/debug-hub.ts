/**
 * Debug and diagnostics hub.
 *
 * When enabled via settings:
 * - Lets `debug` records through the host's {@link LogSink} at all, from the host and from every
 *   plugin's `ctx.logger.debug`. With the switch off they are dropped rather than written, so one
 *   plugin explaining itself in detail does not fill `plugins.log` for everyone.
 * - Mirrors uncaught `console.error` and `console.warn` into the sink under scope `"console"`,
 *   which streams them in real-time to the native daemon (`plugins.log`).
 * - Records uncaught exceptions, failed resource loads and unhandled promise rejections under
 *   scope `"uncaught"`.
 * - Optionally ({@link DebugHub.mirrorConsoleLog}) mirrors plain `console.log` as `debug` records.
 * - Emits detailed UI interaction events (navigation clicks, popout triggers, menu actions)
 *   under scope `"ui"` at debug level.
 */

import type { Disposable } from '@vrcnext/plugin-api';

import type { LogSink } from './log-sink.js';

const STORAGE_KEY = 'vrcnext_plugins_debug_mode';
const LOG_STORAGE_KEY = 'vrcnext_plugins_debug_console_log';

export class DebugHub implements Disposable {
  readonly #sink: LogSink;
  #enabled = false;
  #mirrorLog = false;
  #originalError: ((...args: unknown[]) => void) | undefined;
  #originalWarn: ((...args: unknown[]) => void) | undefined;
  #originalLog: ((...args: unknown[]) => void) | undefined;
  #inHook = false;

  constructor(sink: LogSink) {
    this.#sink = sink;
    this.#loadPersistedState();
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  set enabled(value: boolean) {
    if (this.#enabled === value) return;
    this.#enabled = value;
    this.#persistState();
    this.#applyLevel();
    if (value) {
      this.#installHook();
      this.#installPageErrors();
      this.#syncLogHook();
      this.#sink.write('info', 'debug', 'Debug logging enabled.', []);
    } else {
      this.#sink.write('info', 'debug', 'Debug logging disabled.', []);
      this.#uninstallHook();
      this.#uninstallPageErrors();
      this.#uninstallLogHook();
    }
  }

  /**
   * Also mirror plain `console.log` (as `debug` records). Off by default: VRCNext's own page logs
   * freely, and that volume is only worth paying while chasing something. Takes effect only while
   * debug logging itself is on.
   */
  get mirrorConsoleLog(): boolean {
    return this.#mirrorLog;
  }

  set mirrorConsoleLog(value: boolean) {
    if (this.#mirrorLog === value) return;
    this.#mirrorLog = value;
    this.#persistState();
    this.#syncLogHook();
  }

  #syncLogHook(): void {
    if (this.#enabled && this.#mirrorLog) this.#installLogHook();
    else this.#uninstallLogHook();
  }

  /** Logs a UI event if debug mode is active. */
  logUi(action: string, detail?: string): void {
    if (!this.#enabled) return;
    const msg = detail !== undefined && detail.length > 0 ? `${action}: ${detail}` : action;
    this.#sink.write('debug', 'ui', msg, []);
  }

  #loadPersistedState(): void {
    try {
      this.#mirrorLog = globalThis.localStorage.getItem(LOG_STORAGE_KEY) === 'true';
      const stored = globalThis.localStorage.getItem(STORAGE_KEY);
      if (stored === 'true') {
        this.#enabled = true;
        this.#applyLevel();
        this.#installHook();
        this.#installPageErrors();
        this.#syncLogHook();
      }
    } catch {
      // localStorage may be restricted in some environments.
    }
  }

  /** What the switch is for: whether a `debug` record is written at all. */
  #applyLevel(): void {
    this.#sink.minLevel = this.#enabled ? 'debug' : 'info';
  }

  #persistState(): void {
    try {
      globalThis.localStorage.setItem(STORAGE_KEY, this.#enabled ? 'true' : 'false');
      globalThis.localStorage.setItem(LOG_STORAGE_KEY, this.#mirrorLog ? 'true' : 'false');
    } catch {
      // Ignore storage write errors.
    }
  }

  #installHook(): void {
    if (this.#originalError !== undefined) return;
    const console = globalThis.console;
    this.#originalError = console.error.bind(console);
    this.#originalWarn = console.warn.bind(console);

    console.error = (...args: unknown[]): void => {
      this.#originalError?.(...args);
      this.#capture('error', args);
    };

    console.warn = (...args: unknown[]): void => {
      this.#originalWarn?.(...args);
      this.#capture('warn', args);
    };
  }

  #uninstallHook(): void {
    if (this.#originalError === undefined) return;
    globalThis.console.error = this.#originalError;
    if (this.#originalWarn !== undefined) globalThis.console.warn = this.#originalWarn;
    this.#originalError = undefined;
    this.#originalWarn = undefined;
  }

  // Errors that never pass through console.error: a throw nobody catches, a promise nobody awaits.
  // Guarded because the tests run under Node, which has no `addEventListener` on its global.
  #installPageErrors(): void {
    if (typeof globalThis.addEventListener !== 'function') return;
    // Capture phase: a failed <img>/<script> load fires `error` on the element and never bubbles.
    globalThis.addEventListener('error', this.#onPageError, { capture: true });
    globalThis.addEventListener('unhandledrejection', this.#onRejection);
  }

  #uninstallPageErrors(): void {
    if (typeof globalThis.removeEventListener !== 'function') return;
    // The options object, not a bare `true`: Node 22's EventTarget does not treat the boolean as
    // the capture flag on removal, so the listener stayed and kept recording after `enabled = false`.
    globalThis.removeEventListener('error', this.#onPageError, { capture: true });
    globalThis.removeEventListener('unhandledrejection', this.#onRejection);
  }

  readonly #onPageError = (event: Event): void => {
    const e = event as ErrorEvent;
    // A failed <img>/<script> load also fires `error` here, with no message; say what failed.
    const target = e.target as { src?: unknown; href?: unknown } | null;
    const url = [target?.src, target?.href].find((u): u is string => typeof u === 'string') ?? 'unknown';
    const where = e.filename ? ` (${e.filename}:${String(e.lineno)}:${String(e.colno)})` : '';
    const what: unknown = e.error ?? (e.message || `resource failed to load: ${url}`);
    this.#capture('error', where === '' ? [what] : [what, where], 'uncaught');
  };

  readonly #onRejection = (event: Event): void => {
    this.#capture('error', ['Unhandled promise rejection:', (event as PromiseRejectionEvent).reason], 'uncaught');
  };

  #installLogHook(): void {
    if (this.#originalLog !== undefined) return;
    const console = globalThis.console;
    this.#originalLog = console.log.bind(console);
    // Only console.log: the sink itself echoes through debug/info/warn/error, so hooking those
    // would write every record twice.
    console.log = (...args: unknown[]): void => {
      this.#originalLog?.(...args);
      this.#capture('debug', args);
    };
  }

  #uninstallLogHook(): void {
    if (this.#originalLog === undefined) return;
    globalThis.console.log = this.#originalLog;
    this.#originalLog = undefined;
  }

  #capture(level: 'debug' | 'warn' | 'error', args: readonly unknown[], scope = 'console'): void {
    if (this.#inHook) return;
    this.#inHook = true;
    try {
      const text = args
        .map((arg) => (arg instanceof Error ? (arg.stack ?? arg.message) : stringify(arg)))
        .join(' ');
      this.#sink.write(level, scope, text, []);
    } catch {
      // Never throw out of console interceptor.
    } finally {
      this.#inHook = false;
    }
  }

  dispose(): void {
    this.#uninstallHook();
    this.#uninstallPageErrors();
    this.#uninstallLogHook();
  }
}

/** `String(obj)` is `[object Object]`; a log line wants the content. */
function stringify(arg: unknown): string {
  if (typeof arg !== 'object' || arg === null) return String(arg);
  try {
    return JSON.stringify(arg);
  } catch {
    // Circular or otherwise unserialisable: the constructor name is still more than nothing.
    return `[${arg.constructor.name}]`;
  }
}
