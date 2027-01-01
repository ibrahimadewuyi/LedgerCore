import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

/** What Express adds to Node's request, as far as we use it. */
export type ExpressRequest = IncomingMessage & { ip?: string; route?: { path: string } };

/**
 * One spelling for each address: an IPv4 address inside IPv6 becomes IPv4, and the name of a local network
 * interface is dropped, because `inet` cannot hold it. Undefined if the value is not an address.
 */
export function canonicalAddress(value: string | undefined): string | undefined {
  if (value === undefined || isIP(value) === 0) return undefined;
  if (isIP(value) === 4) return value;
  const address = new URL(`http://[${value.split('%')[0]}]`).hostname.slice(1, -1); // shortest form, lower case
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(address);
  if (!mapped) return address;
  return mapped.slice(1).map((group) => parseInt(group, 16)).flatMap((group) => [group >> 8, group & 255]).join('.');
}

/** The /64 network of an IPv6 address, because one customer usually has all of it. */
export function countedAddress(address: string | undefined): string {
  if (address === undefined) return 'unknown'; // the caller has already disconnected
  if (isIP(address) === 4) return address;
  const [left, right] = address.split('::').map((half) => half.split(':').filter(Boolean));
  const zeros = Array<string>(8 - left.length - (right?.length ?? 0)).fill('0');
  return `${[...left, ...zeros, ...(right ?? [])].slice(0, 4).join(':')}::/64`;
}

/**
 * The caller's address. Express takes it from X-Forwarded-For only if the connection comes from a trusted proxy
 * (create-app.ts), but returns whatever text a proxy put there.
 */
export function clientAddress(request: ExpressRequest): { address?: string; malformed: boolean } {
  const address = canonicalAddress(request.ip);
  const connection = canonicalAddress(request.socket.remoteAddress);
  return { address: address ?? connection, malformed: address === undefined && connection !== undefined };
}

const ENTRY = /^([0-9A-Fa-f.:]+)(?:\/(\d{1,3}))?$/;

/** A proxy's address or network. Trusting every address would let each caller choose its own. */
export function isProxy(entry: string): boolean {
  const [, address = '', prefix] = ENTRY.exec(entry) ?? [];
  const version = isIP(address);
  if (version === 0) return false;
  if (prefix === undefined) return true;
  const isMapped = version === 6 && isIP(canonicalAddress(address)!) === 4;
  const everyAddress = isMapped ? 96 : 0; // ::ffff:0:0/96 is all of IPv4
  return Number(prefix) > everyAddress && Number(prefix) <= (version === 4 ? 32 : 128);
}
