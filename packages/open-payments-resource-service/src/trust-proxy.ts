'use strict';

/**
 * Fastify's `trustProxy` for the resource server, as the auth service sets
 * it: behind a proxy that terminates TLS, `request.protocol` must be the
 * client's (`X-Forwarded-Proto`), since the URL an HTTP signature covers is
 * rebuilt from it. `TRUST_PROXY` overrides the default, `true`.
 */
export function trustProxy(): string | true {
  return process.env.TRUST_PROXY ?? true;
}
