import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
  AuthClient,
  AuthClientCardAuthorizationTimeoutError,
  AuthClientContinuationTooFastError,
  AuthClientGrantNotFoundError,
  AuthClientInsufficientGrantError,
  AuthClientInvalidContinuationError,
  AuthClientInvalidGrantError,
  AuthClientInvalidGrantInputError,
  AuthClientInvalidInteractionError,
  AuthClientUnauthorizedRequestError,
  CreateGrantOptions
} from 'auth-client-lib';
import { grantRoutes } from '../src/routes/grant';
import { createErrorHandler } from '../src/errors';
import { NullLogger } from 'common-types-lib';
import { createContinueResponse } from '../src/utils';

const AUTH_SERVER_URL = 'https://auth.example';
const SIGNATURE_HEADERS = {
  signature: 'sig1=:c2lnbmF0dXJl:',
  'signature-input': 'sig1=("@method" "@target-uri");keyid="key-1"'
};

/** An auth client whose grant calls all fail with the given error. */
function failingAuthClient(error: Error) {
  const fail = async () => {
    throw error;
  };
  return {
    createGrant: fail,
    continueGrant: fail,
    revokeGrant: fail
  } as unknown as AuthClient;
}

async function setup(error: Error) {
  const app = Fastify();
  // Request bodies are validated against the Open Payments spec in
  // service.ts; these tests are only about the auth client errors.
  app.setValidatorCompiler(() => () => true);
  app.setErrorHandler(createErrorHandler(new NullLogger()));
  await app.register(grantRoutes, {
    authClient: failingAuthClient(error),
    openPaymentsAuthServerUrl: AUTH_SERVER_URL
  });
  return app;
}

function createGrantRequest() {
  return {
    method: 'POST' as const,
    url: '/',
    headers: SIGNATURE_HEADERS,
    payload: {
      client: 'https://wallet.example/alice',
      access_token: {
        access: [{ type: 'incoming-payment', actions: ['create'] }]
      }
    }
  };
}

function continueRequest(method: 'POST' | 'DELETE') {
  const continueResponse = createContinueResponse(
    'grant-1',
    'continue-1',
    'continue-token',
    AUTH_SERVER_URL
  );
  return {
    method,
    url: new URL(continueResponse.uri).pathname,
    headers: {
      ...SIGNATURE_HEADERS,
      authorization: `GNAP ${continueResponse.access_token.value}`
    }
  };
}

interface ErrorCase {
  error: Error;
  status: number;
  code: string;
}

async function assertErrorResponse(
  request: ReturnType<typeof createGrantRequest | typeof continueRequest>,
  { error, status, code }: ErrorCase
) {
  const app = await setup(error);

  const response = await app.inject(request);

  assert.equal(response.statusCode, status);
  assert.equal(response.json().error.code, code);
}

describe('createGrant', () => {
  const cases: ErrorCase[] = [
    {
      error: new AuthClientUnauthorizedRequestError(),
      status: 401,
      code: 'invalid_client'
    },
    {
      error: new AuthClientInvalidGrantInputError(),
      status: 400,
      code: 'invalid_request'
    },
    {
      error: new AuthClientInsufficientGrantError(),
      status: 500,
      code: 'request_denied'
    }
  ];

  for (const errorCase of cases) {
    test(`answers ${errorCase.status} ${errorCase.code} for ${errorCase.error.name}`, () =>
      assertErrorResponse(createGrantRequest(), errorCase));
  }
});

describe('createGrant with cardAuthorization', () => {
  const cardAuthorization = {
    tlvData: '9F02060000000001009F1A020840',
    requestId: 'request-1',
    pinBlock: 'pin-block',
    pwk: { key: 'key', kvc: 'kvc', iv: 'iv' }
  };
  const limits = {
    receiver: 'https://merchant.example/incoming-payments/1',
    receiveAmount: { value: '100', assetCode: 'USD', assetScale: 2 }
  };

  function cardGrantRequest() {
    return {
      ...createGrantRequest(),
      payload: {
        client: 'https://wallet.example/alice',
        access_token: {
          access: [
            {
              type: 'outgoing-payment',
              actions: ['create'],
              identifier: 'https://wallet.example/alice',
              limits,
              cardAuthorization
            },
            { type: 'quote', actions: ['create'] }
          ]
        }
      }
    };
  }

  /** Records which create call the route makes, and fails it with `error`. */
  async function setupRecording(error: Error) {
    const calls: { method: string; options: CreateGrantOptions }[] = [];
    const record =
      (method: string) =>
      async (
        _client: string,
        _signatureData: unknown,
        options: CreateGrantOptions
      ) => {
        calls.push({ method, options });
        throw error;
      };
    const app = Fastify();
    app.setValidatorCompiler(() => () => true);
    app.setErrorHandler(createErrorHandler(new NullLogger()));
    await app.register(grantRoutes, {
      authClient: {
        createGrant: record('createGrant'),
        createGrantWithCardAuthorization: record(
          'createGrantWithCardAuthorization'
        )
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL
    });
    return { app, calls };
  }

  test('calls createGrantWithCardAuthorization with cardAuthorization', async () => {
    const { app, calls } = await setupRecording(
      new AuthClientInvalidGrantInputError()
    );

    const response = await app.inject(cardGrantRequest());

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'invalid_request');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'createGrantWithCardAuthorization');
    assert.deepEqual(calls[0].options.access, [
      {
        type: 'OUTGOING_PAYMENT',
        actions: ['CREATE'],
        identifier: 'https://wallet.example/alice',
        limits,
        cardAuthorization
      },
      {
        type: 'QUOTE',
        actions: ['CREATE'],
        identifier: undefined,
        limits: undefined,
        cardAuthorization: undefined
      }
    ]);
    assert.deepEqual(calls[0].options.start, []);
  });

  test('calls createGrant for a grant request without cardAuthorization', async () => {
    const { app, calls } = await setupRecording(
      new AuthClientInvalidGrantInputError()
    );

    await app.inject(createGrantRequest());

    assert.deepEqual(
      calls.map((call) => call.method),
      ['createGrant']
    );
  });

  test('answers with the grant and the card authorization result once decided', async () => {
    const app = Fastify();
    app.setValidatorCompiler(() => () => true);
    app.setErrorHandler(createErrorHandler(new NullLogger()));
    await app.register(grantRoutes, {
      authClient: {
        createGrantWithCardAuthorization: async () => ({
          id: 'grant-1',
          continueId: 'continue-1',
          continueToken: 'continue-token',
          accessTokenValue: 'token-1',
          accessTokenManagementId: 'manage-1',
          accessTokenExpiresIn: 600_000,
          access: [
            {
              type: 'OUTGOING_PAYMENT',
              actions: ['CREATE'],
              identifier: 'https://wallet.example/alice',
              limits,
              cardAuthorization: { tlvData: '8A023030', requestId: 'request-1' }
            }
          ]
        })
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL
    });

    const response = await app.inject(cardGrantRequest());

    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.ok(body.continue);
    assert.deepEqual(body.access_token.access, [
      {
        type: 'outgoing-payment',
        actions: ['create'],
        identifier: 'https://wallet.example/alice',
        limits,
        cardAuthorization: { tlvData: '8A023030', requestId: 'request-1' }
      }
    ]);
  });

  test('answers 503 request_denied when the card authorization times out', async () => {
    const { app } = await setupRecording(
      new AuthClientCardAuthorizationTimeoutError()
    );

    const response = await app.inject(cardGrantRequest());

    assert.equal(response.statusCode, 503);
    assert.equal(response.json().error.code, 'request_denied');
  });
});

describe('continueGrant', () => {
  const cases: ErrorCase[] = [
    {
      error: new AuthClientUnauthorizedRequestError(),
      status: 401,
      code: 'invalid_client'
    },
    {
      error: new AuthClientGrantNotFoundError(),
      status: 404,
      code: 'invalid_request'
    },
    {
      error: new AuthClientInvalidContinuationError(),
      status: 401,
      code: 'invalid_continuation'
    },
    {
      error: new AuthClientContinuationTooFastError(),
      status: 400,
      code: 'too_fast'
    },
    {
      error: new AuthClientInvalidInteractionError(),
      status: 404,
      code: 'invalid_continuation'
    },
    {
      error: new AuthClientInvalidGrantError(),
      status: 401,
      code: 'request_denied'
    },
    {
      error: new AuthClientInvalidGrantInputError(),
      status: 500,
      code: 'request_denied'
    }
  ];

  for (const errorCase of cases) {
    test(`answers ${errorCase.status} ${errorCase.code} for ${errorCase.error.name}`, () =>
      assertErrorResponse(continueRequest('POST'), errorCase));
  }
});

describe('revokeGrant', () => {
  const cases: ErrorCase[] = [
    {
      error: new AuthClientUnauthorizedRequestError(),
      status: 401,
      code: 'invalid_client'
    },
    {
      error: new AuthClientGrantNotFoundError(),
      status: 404,
      code: 'invalid_request'
    },
    {
      error: new AuthClientInvalidContinuationError(),
      status: 401,
      code: 'invalid_continuation'
    },
    {
      error: new AuthClientInvalidGrantError(),
      status: 404,
      code: 'invalid_request'
    },
    {
      error: new AuthClientContinuationTooFastError(),
      status: 500,
      code: 'request_denied'
    }
  ];

  for (const errorCase of cases) {
    test(`answers ${errorCase.status} ${errorCase.code} for ${errorCase.error.name}`, () =>
      assertErrorResponse(continueRequest('DELETE'), errorCase));
  }
});
