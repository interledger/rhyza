import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
  AuthClient,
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

describe('createGrant access', () => {
  test('passes cardAuthorization through to the auth client', async () => {
    let options: CreateGrantOptions | undefined;
    const app = Fastify();
    app.setValidatorCompiler(() => () => true);
    app.setErrorHandler(createErrorHandler(new NullLogger()));
    await app.register(grantRoutes, {
      authClient: {
        createGrant: async (
          _client: string,
          _signatureData: unknown,
          createOptions: CreateGrantOptions
        ) => {
          options = createOptions;
          throw new AuthClientInvalidGrantInputError();
        }
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL
    });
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

    const response = await app.inject({
      method: 'POST',
      url: '/',
      headers: SIGNATURE_HEADERS,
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
    });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'invalid_request');
    assert.deepEqual(options?.access, [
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
    assert.deepEqual(options?.start, []);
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
