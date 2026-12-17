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
  AuthClientUnauthorizedRequestError
} from 'auth-client-lib';
import { grantRoutes } from '../../src/routes/grant';
import { createErrorHandler } from '../../src/errors';
import { FastifyOpenApiValidator } from '../../src/validator';
import authServerOpenApiJsonSchema from '../../../../open-payments-specifications/json/auth-server.json';
import { NullLogger } from 'common-types-lib';
import { createContinueResponse } from '../../src/utils';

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
      error: new AuthClientInvalidInteractionError(),
      status: 400,
      code: 'invalid_interaction'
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

describe('createGrant outgoing payment limits', () => {
  const USD = { assetCode: 'USD', assetScale: 2 };

  async function setupRecording(calls: unknown[]) {
    const app = Fastify();
    app.setValidatorCompiler(() => () => true);
    app.setErrorHandler(createErrorHandler(new NullLogger()));
    await app.register(grantRoutes, {
      authClient: {
        createGrant: async (...args: unknown[]) => {
          calls.push(args);
          return {
            id: 'grant-1',
            continueId: 'continue-1',
            continueToken: 'continue-token',
            access: [],
            subjectIds: [],
            interactionNonce: 'nonce'
          };
        }
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL
    });
    return app;
  }

  const requestWithLimits = (limits: object) => ({
    ...createGrantRequest(),
    payload: {
      client: 'https://wallet.example/alice',
      access_token: {
        access: [
          {
            type: 'outgoing-payment',
            actions: ['create', 'read'],
            identifier: 'https://wallet.example/alice',
            limits
          }
        ]
      },
      interact: { start: ['redirect'] }
    }
  });

  test('rejects a request that limits both debitAmount and receiveAmount', async () => {
    const calls: unknown[] = [];
    const app = await setupRecording(calls);

    const response = await app.inject(
      requestWithLimits({
        debitAmount: { value: '1000', ...USD },
        receiveAmount: { value: '900', ...USD }
      })
    );

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'invalid_request');
    assert.equal(calls.length, 0);
  });

  for (const amount of ['debitAmount', 'receiveAmount']) {
    test(`accepts a request that limits only ${amount}`, async () => {
      const calls: unknown[] = [];
      const app = await setupRecording(calls);

      const response = await app.inject(
        requestWithLimits({ [amount]: { value: '1000', ...USD } })
      );

      assert.equal(response.statusCode, 200);
      assert.equal(calls.length, 1);
    });
  }
});

describe('SPC', () => {
  const spcWithoutPayeeName = {
    challenge: 'Y2hhbGxlbmdl',
    rpId: 'wallet.example',
    credentialIds: ['cred-1'],
    instrument: { displayName: 'Alice', icon: 'data:image/png;base64,AA==' },
    payeeOrigin: 'https://shop.example',
    total: { currency: 'USD', value: '5.00' }
  };
  const spc = { ...spcWithoutPayeeName, payeeName: 'Shop' };
  const spcOrigins = { origin: 'https://shop.example' };
  const redirect = {
    redirect: `${AUTH_SERVER_URL}/interaction/grant-1/start`,
    finish: 'nonce'
  };

  // Validates request bodies against the Open Payments spec, as service.ts does.
  async function setupSpc(
    offered: typeof spcWithoutPayeeName | undefined,
    continueGrant?: (...args: unknown[]) => Promise<unknown>,
    onCreate: (options: unknown) => void = () => {}
  ) {
    const app = Fastify();
    const validator = new FastifyOpenApiValidator(authServerOpenApiJsonSchema);
    validator.addFormat('uint64', { validate: () => true });
    app.setValidatorCompiler(({ schema }) => validator.compile(schema));
    app.setErrorHandler(createErrorHandler(new NullLogger()));
    await app.register(grantRoutes, {
      authClient: {
        createGrant: async (
          _client: string,
          _sig: unknown,
          options: unknown
        ) => {
          onCreate(options);
          return {
            id: 'grant-1',
            continueId: 'continue-1',
            continueToken: 'continue-token',
            access: [],
            subjectIds: [],
            interactionNonce: 'nonce',
            spc: offered
          };
        },
        continueGrant
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL
    });
    return app;
  }

  const cases = [
    { start: ['spc'], offered: spc, expected: { spc } },
    {
      start: ['spc', 'redirect'],
      offered: spc,
      expected: { ...redirect, spc }
    },
    { start: ['spc', 'redirect'], offered: undefined, expected: redirect },
    {
      start: ['spc'],
      offered: spcWithoutPayeeName,
      expected: { spc: spcWithoutPayeeName }
    }
  ];

  const spcGrantRequest = (interact: object) => ({
    ...createGrantRequest(),
    payload: {
      client: 'https://wallet.example/shop',
      access_token: {
        access: [
          {
            type: 'outgoing-payment',
            actions: ['create'],
            identifier: 'https://wallet.example/alice',
            limits: {
              debitAmount: { value: '500', assetCode: 'USD', assetScale: 2 }
            }
          }
        ]
      },
      interact
    }
  });

  test('passes the declared origins on to the grant', async () => {
    let options: unknown;
    const app = await setupSpc(spc, undefined, (o) => (options = o));
    const origins = { ...spcOrigins, frameOrigin: 'https://psp.example' };

    const response = await app.inject(
      spcGrantRequest({ start: ['spc', 'redirect'], spc: origins })
    );

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual((options as { spc: unknown }).spc, origins);
  });

  const invalid: [string, object][] = [
    ['interact.spc is missing for spc', { start: ['spc', 'redirect'] }],
    ['interact.spc is missing for spc only', { start: ['spc'] }],
    [
      'the origin is not https',
      { start: ['spc'], spc: { origin: 'http://shop.example' } }
    ],
    [
      'the origin has a path',
      { start: ['spc'], spc: { origin: 'https://shop.example/checkout' } }
    ],
    [
      'the frame origin has a path',
      {
        start: ['spc'],
        spc: { ...spcOrigins, frameOrigin: 'https://psp.example/pay' }
      }
    ]
  ];

  for (const [reason, interact] of invalid) {
    test(`rejects the grant request when ${reason}`, async () => {
      let called = false;
      const app = await setupSpc(spc, undefined, () => (called = true));

      const response = await app.inject(spcGrantRequest(interact));

      assert.equal(response.statusCode, 400, response.body);
      assert.equal(called, false);
    });
  }

  for (const { start, offered, expected } of cases) {
    const name = `answers start [${start}] with [${Object.keys(expected)}]`;
    const note =
      offered && !('payeeName' in offered) ? ' without payeeName' : '';
    test(name + note, async () => {
      const app = await setupSpc(offered);

      const response = await app.inject({
        ...createGrantRequest(),
        payload: {
          client: 'https://wallet.example/shop',
          access_token: {
            access: [
              {
                type: 'outgoing-payment',
                actions: ['create'],
                identifier: 'https://wallet.example/alice',
                limits: {
                  debitAmount: { value: '500', assetCode: 'USD', assetScale: 2 }
                }
              }
            ]
          },
          interact: { start, spc: spcOrigins }
        }
      });

      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json().interact, expected);
      assert.ok(response.json().continue.uri);
    });
  }

  const assertion = {
    id: 'cred-1',
    response: {
      clientDataJSON: 'e30',
      authenticatorData: 'AA',
      signature: 'AA'
    }
  };
  // What `response.details.toJSON()` returns in the browser.
  const browserAssertion = {
    ...assertion,
    rawId: 'cred-1',
    type: 'public-key',
    clientExtensionResults: {}
  };

  test('continues the grant with the SPC assertion', async () => {
    const calls: unknown[][] = [];
    const app = await setupSpc(spc, async (...args) => {
      calls.push(args);
      return {
        id: 'grant-1',
        continueId: 'continue-2',
        continueToken: 'continue-token-2',
        accessTokenValue: 'token',
        accessTokenManagementId: 'management-1',
        accessTokenExpiresIn: 600,
        access: []
      };
    });

    const response = await app.inject({
      ...continueRequest('POST'),
      payload: { spc: browserAssertion }
    });

    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().access_token.value);
    assert.deepEqual(calls[0].slice(4), [undefined, browserAssertion]);
  });

  test('answers 400 invalid_interaction when the assertion is rejected', async () => {
    const app = await setupSpc(spc, async () => {
      throw new AuthClientInvalidInteractionError('SPC signature is invalid');
    });

    const response = await app.inject({
      ...continueRequest('POST'),
      payload: { spc: assertion }
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json().error, {
      code: 'invalid_interaction',
      description: 'SPC signature is invalid'
    });
  });

  test('rejects an SPC assertion together with an interact_ref', async () => {
    const app = await setupSpc(spc);

    const response = await app.inject({
      ...continueRequest('POST'),
      payload: { spc: assertion, interact_ref: 'ref' }
    });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'invalid_request');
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

describe('continue wait', () => {
  const WAIT_SECONDS = 5;
  const access = [{ type: 'INCOMING_PAYMENT', actions: ['CREATE'] }];
  const baseResult = {
    id: 'grant-1',
    continueId: 'continue-1',
    continueToken: 'continue-token',
    access: [],
    subjectIds: [],
    continueWaitSeconds: WAIT_SECONDS
  };
  const accessTokenResult = {
    accessTokenValue: 'token-value',
    accessTokenManagementId: 'token-management-id',
    accessTokenExpiresIn: 600,
    access
  };

  async function setupWithResult(result: object) {
    const app = Fastify();
    app.setValidatorCompiler(() => () => true);
    app.setErrorHandler(createErrorHandler(new NullLogger()));
    await app.register(grantRoutes, {
      authClient: {
        createGrant: async () => result,
        continueGrant: async () => result
      } as unknown as AuthClient,
      openPaymentsAuthServerUrl: AUTH_SERVER_URL
    });
    return app;
  }

  test('is returned for an interactive grant', async () => {
    const app = await setupWithResult({
      ...baseResult,
      interactionNonce: 'nonce'
    });

    const response = await app.inject(createGrantRequest());

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().continue.wait, WAIT_SECONDS);
  });

  test('is not returned for a grant that issues an access token', async () => {
    const app = await setupWithResult({ ...baseResult, ...accessTokenResult });

    const response = await app.inject(createGrantRequest());

    assert.equal(response.statusCode, 200);
    assert.ok(response.json().access_token);
    assert.equal(response.json().continue.wait, undefined);
  });

  test('is returned when polling a pending grant', async () => {
    const app = await setupWithResult(baseResult);

    const response = await app.inject(continueRequest('POST'));

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().access_token, undefined);
    assert.equal(response.json().continue.wait, WAIT_SECONDS);
  });

  test('is not returned when continuing issues an access token', async () => {
    const app = await setupWithResult({ ...baseResult, ...accessTokenResult });

    const response = await app.inject(continueRequest('POST'));

    assert.equal(response.statusCode, 200);
    assert.ok(response.json().access_token);
    assert.equal(response.json().continue.wait, undefined);
  });
});
