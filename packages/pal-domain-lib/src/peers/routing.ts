import { IPalPeerDto } from 'pal-public-types-lib';
import { InvalidRoutePrefixError } from './errors';

// A route prefix is an ILP address (RFC 15) of one or more segments, the
// allocation scheme alone included, such as `test` or `test.das`. A trailing
// dot, as in `test.das.`, is accepted and dropped: matching is by whole
// segments either way.
const ROUTE_PREFIX_PATTERN =
  /^(g|private|example|peer|self|test[1-3]?|local)([.][a-zA-Z0-9_~-]+)*$/;
const ILP_ADDRESS_MAX_LENGTH = 1023;

/**
 * The route prefixes of a peer, checked and without a trailing dot, in the
 * order given and without repeats.
 *
 * @throws InvalidRoutePrefixError when one isn't an ILP address prefix.
 */
export function normalizeRoutePrefixes(prefixes: string[]): string[] {
  const normalized: string[] = [];
  for (const prefix of prefixes) {
    const trimmed = prefix.endsWith('.') ? prefix.slice(0, -1) : prefix;
    if (
      trimmed.length > ILP_ADDRESS_MAX_LENGTH ||
      !ROUTE_PREFIX_PATTERN.test(trimmed)
    ) {
      throw new InvalidRoutePrefixError(
        `Route prefix '${prefix}' is not a valid ILP address prefix`
      );
    }
    if (!normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  return normalized;
}

/**
 * The addresses a peer could be chosen by for `destination`: every
 * whole-segment prefix of it, the destination itself included. A peer is a
 * candidate when one of these is one of its route prefixes, or when the one
 * that drops only the last segment is its own address.
 */
export function routeCandidateAddresses(destination: string): string[] {
  const segments = destination.split('.');
  const addresses: string[] = [];
  for (let length = 1; length <= segments.length; length++) {
    addresses.push(segments.slice(0, length).join('.'));
  }
  return addresses;
}

/**
 * How many segments of `destination` a peer matches, or 0 if it matches
 * none.
 *
 * - Its own address matches a destination exactly one segment below it, as
 *   Rhyza chose peers before route prefixes: `<address>.<token>`.
 * - A route prefix matches a destination equal to it or below it, by whole
 *   segments: `test.das` matches `test.das.n1.x`, never `test.dassie.x`.
 */
export function routeMatchLength(
  peer: IPalPeerDto,
  destination: string
): number {
  const method = peer.communicationMethodDefinition;
  if (!method || method.type !== 'ILP') {
    return 0;
  }
  const segments = destination.split('.');
  let longest = 0;

  const parent = segments.slice(0, -1).join('.');
  if (segments.length > 1 && method.staticAddress === parent) {
    longest = segments.length - 1;
  }
  for (const prefix of method.routePrefixes ?? []) {
    if (destination === prefix || destination.startsWith(prefix + '.')) {
      longest = Math.max(longest, prefix.split('.').length);
    }
  }
  return longest;
}

/**
 * The peer with the longest whole-segment match for `destination`, or null
 * if none matches. Peer creation refuses a prefix another peer already
 * routes by, so a tie can only come from peers that share an own address,
 * as before route prefixes: the first candidate wins, as before.
 */
export function choosePeerForDestination(
  destination: string,
  candidates: IPalPeerDto[]
): IPalPeerDto | null {
  let chosen: IPalPeerDto | null = null;
  let chosenLength = 0;
  for (const candidate of candidates) {
    const length = routeMatchLength(candidate, destination);
    if (length > chosenLength) {
      chosen = candidate;
      chosenLength = length;
    }
  }
  return chosen;
}

/**
 * The address by which `peer` would collide with `other`, or null.
 *
 * Two peers collide when one's route prefix equals the other's route prefix
 * or own address: both would then match some destination at the same
 * length, and neither would be the longest match. Two peers with the same
 * own address don't count, as before route prefixes.
 */
export function routeCollision(
  peer: { staticAddress: string; routePrefixes: string[] },
  other: IPalPeerDto
): string | null {
  const method = other.communicationMethodDefinition;
  if (!method || method.type !== 'ILP') {
    return null;
  }
  const otherPrefixes = method.routePrefixes ?? [];
  for (const prefix of peer.routePrefixes) {
    if (otherPrefixes.includes(prefix) || method.staticAddress === prefix) {
      return prefix;
    }
  }
  if (otherPrefixes.includes(peer.staticAddress)) {
    return peer.staticAddress;
  }
  return null;
}
