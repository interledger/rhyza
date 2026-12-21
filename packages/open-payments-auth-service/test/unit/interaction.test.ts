import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifySession from '@fastify/session';
import {
  AuthClient,
  AuthClientGrantNotFoundError,
  AuthClientInvalidContinuationError,
  AuthClientInvalidGrantError,
  AuthClientInvalidInteractionError,
  AuthClientUnknownInteractionError
} from 'auth-client-lib';
import { createErrorHandler } from '../../src/errors';
import { NullLogger } from 'common-types-lib';
import { interactionRoutes } from '../../src/routes/interaction';
import { createInteractResponse } from '../../src/utils';

const AUTH_SERVER_URL = 'https://auth.example';
const IDP_URL = 'https://idp.example/consent';
const GRANT_ID = '6a1f2c3d-0000-4000-8000-000000000001';

describe('interact.redirect', () => {
  let app: FastifyInstance;
  const startedFor: string[] = [];

  before(async () => {
    app = Fastify();
    // same session setup as service.ts
    app.register(fastifyCookie);
    app.register(fastifySession, {
      cookieName: 'interactionSessionId',
      secret: 'a-test-secret-that-is-at-least-32-characters',
      cookie: { secure: false }
    });
    await app.register(interactionRoutes, {
      authClient: {
        startInteraction: async (grantId: string) => {
          startedFor.push(grantId);
          return {
            id: grantId,
            nonce: 'nonce-1',
            clientUri: 'https://client.example',
            clientName: 'Client'
          };
        }
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL,
      idpUrl: IDP_URL
    });
  });

  test('points to the interaction start route for the grant', () => {
    const { redirect } = createInteractResponse(
      GRANT_ID,
      'interaction-nonce',
      AUTH_SERVER_URL
    );

    assert.equal(redirect, `${AUTH_SERVER_URL}/interaction/${GRANT_ID}/start`);
  });

  test('is served by the auth server and starts the interaction', async () => {
    const { redirect } = createInteractResponse(
      GRANT_ID,
      'interaction-nonce',
      AUTH_SERVER_URL
    );

    const response = await app.inject({
      method: 'GET',
      url: new URL(redirect).pathname
    });

    assert.equal(response.statusCode, 302);
    assert.deepEqual(startedFor, [GRANT_ID]);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, IDP_URL);
    assert.equal(location.searchParams.get('interactId'), GRANT_ID);
    assert.equal(location.searchParams.get('nonce'), 'nonce-1');
    assert.equal(location.searchParams.get('clientName'), 'Client');
    assert.equal(
      location.searchParams.get('clientUri'),
      'https://client.example'
    );
  });
});

interface ErrorCase {
  error: Error;
  status: number;
  code: string;
}

/**
 * The interaction routes with an auth client that can start an interaction
 * (so finish has a session) but fails the call under test.
 */
const FINISH_URI = 'https://client.example/finish';

async function interactionApp(failing: {
  startInteraction?: Error;
  finishInteraction?: Error;
  finishResult?: {
    interactNonce: string;
    clientNonce: string;
    interactRef: string;
    finishUri?: string;
  };
  grant?: {
    finishUri?: string;
    interactionState?: string;
  };
}) {
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(new NullLogger()));
  app.register(fastifyCookie);
  app.register(fastifySession, {
    cookieName: 'interactionSessionId',
    secret: 'a-test-secret-that-is-at-least-32-characters',
    cookie: { secure: false }
  });
  await app.register(interactionRoutes, {
    authClient: {
      startInteraction: async (grantId: string) => {
        if (failing.startInteraction) throw failing.startInteraction;
        return {
          id: grantId,
          nonce: 'nonce-1',
          clientUri: 'https://client.example',
          clientName: 'Client'
        };
      },
      getGrant: async () => ({
        interactionNonce: 'nonce-1',
        finishUri: failing.grant?.finishUri,
        interaction: failing.grant?.interactionState
          ? { state: failing.grant.interactionState }
          : undefined
      }),
      finishInteraction: async () => {
        if (failing.finishInteraction) throw failing.finishInteraction;
        return failing.finishResult;
      }
    } as unknown as AuthClient,
    openPaymentsAuthServerUrl: AUTH_SERVER_URL,
    idpUrl: IDP_URL
  });
  return app;
}

async function finishWithSession(
  app: FastifyInstance
): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> {
  const start = await app.inject({
    method: 'GET',
    url: `/interaction/${GRANT_ID}/start`
  });
  const cookie = start.headers['set-cookie'];
  return app.inject({
    method: 'POST',
    url: `/interaction/${GRANT_ID}/finish`,
    headers: { cookie: Array.isArray(cookie) ? cookie[0] : cookie }
  });
}

describe('startInteraction', () => {
  const cases: ErrorCase[] = [
    {
      error: new AuthClientGrantNotFoundError(),
      status: 400,
      code: 'unknown_interaction'
    },
    {
      error: new AuthClientInvalidInteractionError(),
      status: 403,
      code: 'invalid_interaction'
    },
    {
      error: new AuthClientInvalidGrantError(),
      status: 403,
      code: 'invalid_interaction'
    },
    {
      error: new AuthClientInvalidContinuationError(),
      status: 500,
      code: 'request_denied'
    }
  ];

  for (const { error, status, code } of cases) {
    test(`answers ${status} ${code} for ${error.name}`, async () => {
      const app = await interactionApp({ startInteraction: error });

      const response = await app.inject({
        method: 'GET',
        url: `/interaction/${GRANT_ID}/start`
      });

      assert.equal(response.statusCode, status);
      assert.equal(response.json().error.code, code);
    });
  }
});

describe('finishInteraction', () => {
  const cases: ErrorCase[] = [
    {
      error: new AuthClientGrantNotFoundError(),
      status: 404,
      code: 'unknown_interaction'
    },
    {
      error: new AuthClientUnknownInteractionError(),
      status: 404,
      code: 'unknown_interaction'
    },
    {
      error: new AuthClientInvalidInteractionError(),
      status: 401,
      code: 'invalid_interaction'
    },
    {
      error: new AuthClientInvalidGrantError(),
      status: 401,
      code: 'invalid_interaction'
    },
    {
      error: new AuthClientInvalidContinuationError(),
      status: 500,
      code: 'request_denied'
    }
  ];

  for (const { error, status, code } of cases) {
    test(`answers ${status} ${code} for ${error.name}`, async () => {
      const app = await interactionApp({ finishInteraction: error });
      const response = await finishWithSession(app);

      assert.equal(response.statusCode, status);
      assert.equal(response.json().error.code, code);
    });
  }

  test('redirects an expired finish to the client finish URI', async () => {
    const app = await interactionApp({
      finishInteraction: new AuthClientInvalidInteractionError(
        'Interaction has expired'
      ),
      grant: { finishUri: FINISH_URI }
    });

    const response = await finishWithSession(app);

    assert.equal(response.statusCode, 302);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, FINISH_URI);
    assert.equal(location.searchParams.get('result'), 'invalid_interaction');
    assert.equal(
      location.searchParams.get('message'),
      'Interaction has expired'
    );
  });

  test('redirects an invalid interaction to the client finish URI', async () => {
    const app = await interactionApp({
      finishInteraction: new AuthClientInvalidInteractionError(
        'Invalid interaction state'
      ),
      grant: { finishUri: FINISH_URI }
    });

    const response = await finishWithSession(app);

    assert.equal(response.statusCode, 302);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, FINISH_URI);
    assert.equal(location.searchParams.get('result'), 'invalid_interaction');
    assert.equal(
      location.searchParams.get('message'),
      'Invalid interaction state'
    );
  });

  test('redirects an already finished grant to the client finish URI', async () => {
    const app = await interactionApp({
      finishInteraction: new AuthClientInvalidGrantError(
        'Invalid state transition from APPROVED to APPROVED'
      ),
      grant: { finishUri: FINISH_URI }
    });

    const response = await finishWithSession(app);

    assert.equal(response.statusCode, 302);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, FINISH_URI);
    assert.equal(location.searchParams.get('result'), 'grant_invalid');
    assert.equal(
      location.searchParams.get('message'),
      'Invalid state transition from APPROVED to APPROVED'
    );
  });

  test('redirects an unknown interaction to the client finish URI', async () => {
    const app = await interactionApp({
      finishInteraction: new AuthClientUnknownInteractionError(
        'Unknown interaction'
      ),
      grant: { finishUri: FINISH_URI }
    });

    const response = await finishWithSession(app);

    assert.equal(response.statusCode, 302);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, FINISH_URI);
    assert.equal(location.searchParams.get('result'), 'unknown_interaction');
    assert.equal(location.searchParams.get('message'), 'Unknown interaction');
  });

  test('redirects a rejected interaction with grant_rejected', async () => {
    const app = await interactionApp({
      finishResult: {
        interactNonce: 'nonce-1',
        clientNonce: 'client-nonce',
        interactRef: 'interact-ref',
        finishUri: FINISH_URI
      },
      grant: { finishUri: FINISH_URI, interactionState: 'REJECTED' }
    });

    const response = await finishWithSession(app);

    assert.equal(response.statusCode, 302);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, FINISH_URI);
    assert.equal(location.searchParams.get('result'), 'grant_rejected');
    assert.equal(location.searchParams.get('hash'), null);
    assert.equal(location.searchParams.get('interact_ref'), null);
  });

  test('redirects an approved interaction with hash and interact_ref', async () => {
    const app = await interactionApp({
      finishResult: {
        interactNonce: 'nonce-1',
        clientNonce: 'client-nonce',
        interactRef: 'interact-ref',
        finishUri: FINISH_URI
      },
      grant: { finishUri: FINISH_URI, interactionState: 'APPROVED' }
    });

    const response = await finishWithSession(app);

    assert.equal(response.statusCode, 302);
    const location = new URL(response.headers.location as string);
    assert.equal(`${location.origin}${location.pathname}`, FINISH_URI);
    assert.ok(location.searchParams.get('hash'));
    assert.equal(location.searchParams.get('interact_ref'), 'interact-ref');
    assert.equal(location.searchParams.get('result'), null);
  });
});
