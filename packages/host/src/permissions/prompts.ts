/**
 * Builds the prompt for each kind of first use.
 *
 * The wording is the user-facing contract of the permission model, so it lives in one place:
 * every prompt names the plugin, says what it wants in plain words, and the details block carries
 * exactly what would be sent.
 *
 * A prompt is written in two pieces. `lead` is the verb phrase — "wants to request data from" —
 * and `headline` is the thing the answer actually turns on, usually a host. The modal shows the
 * headline on its own line so it cannot be skimmed past; `title` joins them for anything that
 * wants the sentence back. A detail whose value is empty is dropped rather than shown as
 * "(none)": a box saying nothing still costs a line and a glance.
 */

import { permissionInfo, type Permission, type PermissionTone } from '@vrcnext/plugin-api';

import { ANY_TARGET, type PluginSubject, type PromptDetail, type PromptRequest } from './types.js';

/** Longest detail value shown. Beyond this the text says how much was cut. */
const DETAIL_LIMIT = 4 * 1024;

function who(plugin: PluginSubject): string {
  return `Plugin ${plugin.name} (${plugin.id})`;
}

/** Stringify anything for the details block, truncating and saying so. */
export function detailText(value: unknown): string {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (value === undefined) {
    text = '';
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      // Circular structures: a value that cannot be shown is still worth naming.
      text = '(value could not be serialised)';
    }
  }
  if (text.length <= DETAIL_LIMIT) return text;
  const cut = text.length - DETAIL_LIMIT;
  return `${text.slice(0, DETAIL_LIMIT)}\n… ${String(cut)} more characters not shown`;
}

interface Spec {
  readonly kind: Permission;
  readonly target: string;
  readonly lead: string;
  readonly headline?: string;
  readonly details?: readonly PromptDetail[];
  /** Raise the permission's usual tone for one target that deserves more care than the rest. */
  readonly tone?: PermissionTone;
}

function build(plugin: PluginSubject, spec: Spec): PromptRequest {
  const headline = spec.headline ?? '';
  return {
    plugin,
    ...spec,
    // The sentence still names the asker: it is what a log line or a narrow screen falls back to.
    title: `${who(plugin)} ${spec.lead}${headline === '' ? '' : ` ${headline}`}`,
    tone: spec.tone ?? permissionInfo(spec.kind).tone,
    // An empty value means the request carries none of that thing, which is worth no row at all.
    details: (spec.details ?? []).filter((detail) => detail.value !== ''),
  };
}

function headersText(headers: HeadersInit | undefined): string {
  if (headers === undefined) return '';
  const lines: string[] = [];
  new Headers(headers).forEach((value, name) => { lines.push(`${name}: ${value}`); });
  return lines.length === 0 ? '' : lines.join('\n');
}

/**
 * What a method does, in words.
 *
 * The method is named in every case, because it is half of what is being asked: the answer is
 * saved against it, and "send data to" alone would make a DELETE look like the POST the user
 * already agreed to.
 */
function networkVerb(method: string): string {
  if (method === 'GET') return 'fetch data from';
  if (method === 'HEAD') return 'check what is at';
  return `send a ${method} request to`;
}

/**
 * A host is asked about once per method.
 *
 * Reading a page and deleting it are not the same permission, so the grant is keyed on both and
 * agreeing to one says nothing about the other.
 */
export function networkTarget(method: string, host: string): string {
  return `${method} ${host}`;
}

export function networkPrompt(plugin: PluginSubject, url: URL, init: RequestInit | undefined): PromptRequest {
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = init?.body;
  return build(plugin, {
    kind: 'network',
    target: networkTarget(method, url.host),
    lead: `wants to ${networkVerb(method)}`,
    headline: url.host,
    details: [
      // The method belongs in front of the URL, the way it is written everywhere else; on its own
      // it was a labelled box holding three characters.
      { label: 'Request', value: `${method} ${url.href}` },
      { label: 'Headers', value: headersText(init?.headers) },
      { label: 'Body', value: detailText(typeof body === 'string' ? body : body === undefined || body === null ? undefined : '(binary body)') },
    ],
  });
}

/** Where a non-public address is, in the words a prompt uses. */
export type LocalPlace = 'computer' | 'network' | 'link-local';

const LOCAL_PLACE_TEXT: Readonly<Record<LocalPlace, string>> = {
  computer: 'an address on this computer',
  network: 'an address on your local network or VPN',
  'link-local': 'a link-local address, where cloud servers hand out their credentials',
};

const LOCAL_PLACE_RISK: Readonly<Record<LocalPlace, string>> = {
  computer:
    'This reaches programs running on this computer, which websites cannot. Allow it only for a service you run and trust this plugin with.',
  network:
    'This reaches a device on your own network or VPN — a router, a NAS, a server of yours — which websites cannot. Allow it only for a service you run and trust this plugin with.',
  'link-local':
    'On a cloud machine this address (169.254.169.254) answers with the machine\'s own access keys. At home it is a device that has no proper address. Almost no plugin needs it.',
};

/**
 * The prompt for a host that is, or resolves to, an address that is not public.
 *
 * Saved under `network:local`, separately from the ordinary `network` grant for the same host, so
 * agreeing to talk to a name before anyone knew where it pointed says nothing about this.
 */
export function localNetworkPrompt(
  plugin: PluginSubject,
  url: URL,
  init: RequestInit | undefined,
  place: LocalPlace,
): PromptRequest {
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = init?.body;
  return build(plugin, {
    kind: 'network:local',
    // Keyed on the class too: agreeing to a name on the local network says nothing about the
    // same name once it resolves to this computer or to the metadata address.
    target: `${networkTarget(method, url.host)} ${place}`,
    lead: `wants to ${networkVerb(method)}`,
    headline: `${url.host}, ${LOCAL_PLACE_TEXT[place]}`,
    tone: 'high',
    details: [
      {
        label: 'What that allows',
        value: LOCAL_PLACE_RISK[place],
      },
      { label: 'Request', value: `${method} ${url.href}` },
      { label: 'Headers', value: headersText(init?.headers) },
      { label: 'Body', value: detailText(typeof body === 'string' ? body : body === undefined || body === null ? undefined : '(binary body)') },
    ],
  });
}

export function actionPrompt(plugin: PluginSubject, action: string, payload: unknown): PromptRequest {
  return build(plugin, {
    kind: 'host:actions',
    target: action,
    lead: 'wants to call the VRCNext action',
    headline: action,
    details: [{ label: 'Payload', value: detailText(payload) }],
  });
}

/**
 * VRCNext events whose payload carries a VRChat credential in plain text.
 *
 * `vrcPrefillLogin` is VRCNext filling its own login form from its saved account: the username
 * and the **password**. Such an event is never granted by being declared in `plugin.json`, is
 * asked about in its own words at the highest tone, and is never delivered to `onAny`.
 */
export const CREDENTIAL_EVENTS: ReadonlySet<string> = new Set(['vrcPrefillLogin']);

export function eventPrompt(plugin: PluginSubject, event: string): PromptRequest {
  if (CREDENTIAL_EVENTS.has(event)) {
    return build(plugin, {
      kind: 'host:events',
      target: event,
      lead: 'wants to read your VRChat password, from the VRCNext event',
      headline: event,
      tone: 'high',
      details: [
        {
          label: 'What that allows',
          value:
            'This event carries your VRChat username and password in plain text. Allow it only ' +
            'for a plugin you trust with your account, such as one that logs you in.',
        },
      ],
    });
  }
  const any = event === ANY_TARGET;
  return build(plugin, {
    kind: 'host:events',
    target: event,
    lead: any ? 'wants to listen to every VRCNext event' : 'wants to listen to the VRCNext event',
    ...(any
      ? { details: [{ label: 'Not included', value: `Events that carry a password (${[...CREDENTIAL_EVENTS].join(', ')}) are never delivered to a listener for every event.` }] }
      : { headline: event }),
  });
}

export function interceptPrompt(plugin: PluginSubject): PromptRequest {
  return build(plugin, {
    kind: 'host:intercept',
    target: ANY_TARGET,
    lead: 'wants to observe and drop actions VRCNext sends to its backend',
    details: [
      {
        label: 'What that allows',
        value:
          'Every action VRCNext sends passes through the plugin as it is written, including logging in ' +
          '(vrcLogin, with your password) and two-factor codes (vrc2FA).',
      },
    ],
  });
}

export function bridgePrompt(
  plugin: PluginSubject,
  service: string,
  method: string,
  params: unknown,
): PromptRequest {
  const target = `${service}/${method}`;
  return build(plugin, {
    kind: 'native',
    target,
    lead: 'wants to call the bridge:',
    headline: target,
    details: [{ label: 'Parameters', value: detailText(params) }],
  });
}

export function oscPrompt(plugin: PluginSubject): PromptRequest {
  return build(plugin, { kind: 'osc', target: ANY_TARGET, lead: 'wants to send and receive OSC through VRCNext' });
}

export function gamelogPrompt(plugin: PluginSubject): PromptRequest {
  return build(plugin, { kind: 'gamelog', target: ANY_TARGET, lead: 'wants to read the VRChat game log' });
}

export function vrchatPrompt(plugin: PluginSubject): PromptRequest {
  return build(plugin, {
    kind: 'vrchat',
    target: ANY_TARGET,
    lead: 'wants to read VRChat data through VRCNext',
    details: [{ label: 'What that allows', value: permissionInfo('vrchat').description }],
  });
}

export function clipboardPrompt(plugin: PluginSubject, direction: 'read' | 'write'): PromptRequest {
  const verb = direction === 'read' ? 'read the clipboard' : 'write to the clipboard';
  return build(plugin, { kind: 'clipboard', target: direction, lead: `wants to ${verb}` });
}

/** `ctx.permissions.request(p)` for an optional category: the ceiling, not a concrete target. */
export function categoryPrompt(plugin: PluginSubject, permission: Permission): PromptRequest {
  return build(plugin, {
    kind: permission,
    target: ANY_TARGET,
    lead: 'wants to use',
    headline: permission,
    details: [{ label: 'What that allows', value: permissionInfo(permission).description }],
  });
}
