/**
 * Whether a URL's host is on this computer or its network, as far as the page can tell.
 *
 * The page cannot resolve names, so this is exact only for address literals. For names it knows
 * the conventions — `localhost`, a single label, `.local`, `.lan`, `.home.arpa`, `.internal`,
 * Tailscale's `.ts.net` — which lets the first prompt for such a host already say it is local.
 * Any other name is found out by the bridge, which resolves it and refuses a non-public answer
 * with `not_public` and the address; {@link placeOfRefusal} reads that.
 *
 * Only the wording of prompts and the choice of which grant to ask for rest on this. What may be
 * reached is decided by the bridge from the resolved address.
 */

import type { LocalPlace } from '../permissions/prompts.js';

/** Suffixes that name hosts on a home network or a tailnet, never on the public internet. */
const LOCAL_SUFFIXES: readonly string[] = ['.local', '.lan', '.home.arpa', '.internal', '.ts.net'];

function placeOfV4(octets: readonly number[]): LocalPlace | 'public' {
  const [a = 0, b = 0] = octets;
  if (a === 127 || a === 0) return 'computer';
  if (a === 169 && b === 254) return 'link-local';
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  ) {
    return 'network';
  }
  return 'public';
}

function parseV4(text: string): number[] | undefined {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/u.test(part))) return undefined;
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= 255) ? octets : undefined;
}

function placeOfV6(text: string): LocalPlace | 'public' {
  const address = text.toLowerCase();
  if (address === '::1' || address === '::') return 'computer';
  // IPv4 embedded as IPv4-mapped or NAT64: as `URL` writes them, two hex groups at the end.
  // IPv4-compatible (`::7f00:1`) too, which the bridge reads the same way.
  const embedded = /^(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(address);
  if (embedded !== null) {
    const high = Number.parseInt(embedded[1] ?? '0', 16);
    const low = Number.parseInt(embedded[2] ?? '0', 16);
    return placeOfV4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  if (/^fe[89ab]/u.test(address)) return 'link-local';
  // fec0::/10 is the deprecated site-local range: still routed inside networks that never
  // renumbered, so never public. As the bridge classes it.
  if (/^fe[c-f][0-9a-f]:/u.test(address)) return 'network';
  if (/^f[cd]/u.test(address) || address.startsWith('ff')) return 'network';
  return 'public';
}

/**
 * Where `hostname` (a `URL.hostname`) is: on this computer, on the local network or a VPN,
 * public, or `undefined` for a name the page cannot place.
 */
export function placeOfHost(hostname: string): LocalPlace | 'public' | undefined {
  const host = hostname.toLowerCase().replace(/\.$/u, '');
  if (host.startsWith('[') && host.endsWith(']')) return placeOfV6(host.slice(1, -1));
  const v4 = parseV4(host);
  if (v4 !== undefined) return placeOfV4(v4);
  if (host === 'localhost' || host.endsWith('.localhost')) return 'computer';
  if (!host.includes('.') || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return 'network';
  return undefined;
}

/**
 * The class in a bridge `not_public` refusal: `not_public: <class>: <host> (<address>) is not a
 * public address`. The bridge decides it from the address it resolved, so it is taken as given;
 * anything unreadable counts as the local network.
 */
export function placeOfRefusal(detail: string): LocalPlace {
  const found = /^not_public: ([a-z-]+):/u.exec(detail)?.[1];
  return found === 'computer' || found === 'link-local' ? found : 'network';
}

/** Whether `hostname` (a `URL.hostname`) is an address literal, as `URL` normalises them. */
export function isAddressLiteral(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname);
}

/** Whether `error` is the bridge refusing a host because it is not public. */
export function isNotPublicRefusal(detail: string): boolean {
  return detail.startsWith('not_public');
}
