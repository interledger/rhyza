import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AccessItem } from 'auth-client-lib';
import { NullLogger } from 'common-types-lib';

import { AccessType, introspectToken, RequestAction } from '../../src/auth';
import { createErrorHandler } from '../../src/errors';
import { trustProxy } from '../../src/trust-proxy';
import {
  activeTokenIntrospectionResult,
  IntrospectTokenCall,
  signedAuthHeaders,
  stubAuthClient
} from './helpers';

const readItem: AccessItem = {
  type: 'INCOMING_PAYMENT',
  actions: ['CREATE', 'READ']
};

const original = process.env.TRUST_PROXY;

beforeEach(() => {
  delete process.env.TRUST_PROXY;
});

afterEach(() => {
  if (original === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = original;
});

/** The URL a signed request's signature is checked against. */
async function signedUrl(headers: Record<string, string>): Promise<string> {
  const calls: IntrospectTokenCall[] = [];
  const app = Fastify({ trustProxy: trustProxy() });
  app.setErrorHandler(createErrorHandler(new NullLogger()));
  app.decorateRequest('grantAccess', null);
  app.decorateRequest('grantId', null);
  app.post(
    '/things',
    {
      preHandler: (request, reply) =>
        introspectToken(request, reply, {
          authClient: stubAuthClient(
            activeTokenIntrospectionResult([readItem]),
            calls
          ),
          authServerUrl: 'https://auth.example',
          type: AccessType.IncomingPayment,
          action: RequestAction.Create
        })
    },
    async () => ({})
  );
  const response = await app.inject({
    method: 'POST',
    url: '/things',
    headers: { ...signedAuthHeaders(), host: 'bank-a.example', ...headers },
    payload: {}
  });
  assert.equal(response.statusCode, 200);
  return calls[0].signatureData.url;
}

test('behind a TLS proxy, the signature is checked against the https URL', async () => {
  assert.equal(
    await signedUrl({ 'x-forwarded-proto': 'https' }),
    'https://bank-a.example/things'
  );
});

test('without a proxy, the signature is checked against the URL as served', async () => {
  assert.equal(await signedUrl({}), 'http://bank-a.example/things');
});

test('TRUST_PROXY=true trusts the proxy, as the default does', async () => {
  process.env.TRUST_PROXY = 'true';
  assert.equal(
    await signedUrl({ 'x-forwarded-proto': 'https' }),
    'https://bank-a.example/things'
  );
});

test('TRUST_PROXY=false ignores X-Forwarded-Proto', async () => {
  process.env.TRUST_PROXY = 'false';
  assert.equal(
    await signedUrl({ 'x-forwarded-proto': 'https' }),
    'http://bank-a.example/things'
  );
});

test('any other TRUST_PROXY value reaches Fastify as written', () => {
  process.env.TRUST_PROXY = '10.0.0.0/8';
  assert.equal(trustProxy(), '10.0.0.0/8');
});
