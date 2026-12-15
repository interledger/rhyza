'use strict';

/**
 * Fastify's `trustProxy` for the resource server, as the auth service sets
 * it: behind a proxy that terminates TLS, `request.protocol` must be the
 * client's (`X-Forwarded-Proto`), since the URL an HTTP signature covers is
 * rebuilt from it. `TRUST_PROXY` overrides the default, `true`. Its `true`
 * and `false` become booleans: Fastify reads any string as IP addresses, and
 * fails to start on these two.
 */
export function trustProxy(): string | boolean {
  const value = process.env.TRUST_PROXY ?? 'true';
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}
