import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { AccessItem, AuthClient, IntrospectTokenResult } from 'auth-client-lib';
import { PalClient } from 'pal-client-lib';
import {
  createServiceError,
  GetPaymentIntentResult,
  PaymentsClient
} from 'payments-client-lib';
import { createStreamServer } from 'ilp-client-lib';
import { incomingPaymentRoutes } from '../../src/routes/incoming-payments';
import { createErrorHandler } from '../../src/errors';
import { NullLogger } from 'common-types-lib';
import { FastifyOpenApiValidator } from '../../src/validator';
import resourceServerOpenApiJsonSchema from '../../../../open-payments-specifications/json/resource-server.json';
import {
  activeTokenIntrospectionResult,
  signedAuthHeaders,
  stubAuthClient
} from './helpers';
import {
  AddressExchange,
  AddressExchangeRequest
} from '../../src/address-exchange';

// grpc status codes, inlined to avoid depending on @grpc/grpc-js here
const GRPC_INVALID_ARGUMENT = 3;
const GRPC_NOT_FOUND = 5;
const GRPC_FAILED_PRECONDITION = 9;
const GRPC_INTERNAL = 13;

const OPEN_PAYMENTS_URL = 'https://op.example';
const AUTH_SERVER_URL = 'https://auth.example';
const PAYMENT_INTENT_ID = 'intent-1';
const ALICE = `${OPEN_PAYMENTS_URL}/alice`;
const BOB = `${OPEN_PAYMENTS_URL}/bob`;

const paymentIntent: GetPaymentIntentResult = {
  id: PAYMENT_INTENT_ID,
  receiverWalletAddress: 'alice',
  state: 'PENDING',
  destination: 'LOCAL',
  receivedAmount: 0n,
  assetCode: 'USD',
  assetScale: 2,
  createdAt: new Date().toISOString()
};

function mockPaymentsClient(): PaymentsClient {
  return {
    getPaymentIntent: async () => paymentIntent,
    completePaymentIntent: async () => ({
      ...paymentIntent,
      state: 'COMPLETED'
    })
  } as unknown as PaymentsClient;
}

/** PalClient stub resolving every alias to the receiving wallet address. */
function mockPalClient(): PalClient {
  return {
    resolveWalletAddressByAlias: async () => ({
      id: 'wallet-address-1',
      assetCode: 'USD',
      assetScale: 2
    })
  } as unknown as PalClient;
}

async function createTestApp(
  authClient: AuthClient,
  overrides: Partial<PaymentsClient> = {},
  addressExchange: AddressExchange | null = null
): Promise<ReturnType<typeof Fastify>> {
  const app = Fastify();
  const validator = new FastifyOpenApiValidator(
    resourceServerOpenApiJsonSchema
  );
  validator.addFormat('uint64', { validate: () => true });
  app.setValidatorCompiler(({ schema }) => validator.compile(schema));
  app.setErrorHandler(createErrorHandler(new NullLogger()));
  app.decorateRequest('grantAccess', null);
  app.decorateRequest('grantId', null);
  app.decorateRequest('grantClient', null);
  await app.register(incomingPaymentRoutes, {
    palClient: mockPalClient(),
    paymentsClient: Object.assign(mockPaymentsClient(), overrides),
    authClient,
    streamServer: createStreamServer({
      serverSecret: randomBytes(32),
      serverAddress: 'test.rhyza'
    }),
    openPaymentsUrl: OPEN_PAYMENTS_URL,
    openPaymentsAuthServiceUrl: AUTH_SERVER_URL,
    addressExchange
  });
  return app;
}

/** An active introspection result for a token granting `actions`. */
const tokenWith = (
  actions: string[],
  walletAddress?: string
): IntrospectTokenResult =>
  activeTokenIntrospectionResult([
    {
      type: 'INCOMING_PAYMENT',
      actions,
      ...(walletAddress ? { identifier: walletAddress } : {})
    } as AccessItem
  ]);

describe('POST /incoming-payments', () => {
  const createBody = {
    walletAddress: ALICE,
    incomingAmount: { value: '100', assetCode: 'USD', assetScale: 2 }
  };

  test('maps INVALID_ARGUMENT to 400 invalid_request', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['CREATE'], ALICE)),
      {
        createPaymentIntent: async () => {
          throw createServiceError(GRPC_INVALID_ARGUMENT, 'bad argument');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: '/incoming-payments',
      headers: signedAuthHeaders(),
      payload: createBody
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json().error, {
      code: 'invalid_request',
      description: 'Could not create incoming payment'
    });
  });

  test('maps an unexpected grpc error to 500', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['CREATE'], ALICE)),
      {
        createPaymentIntent: async () => {
          throw createServiceError(GRPC_INTERNAL, 'unexpected');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: '/incoming-payments',
      headers: signedAuthHeaders(),
      payload: createBody
    });

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json().error, {
      code: 'internal_server_error',
      description: 'Could not create incoming payment'
    });
  });
});

describe('GET /incoming-payments/{id}', () => {
  test('serves the public view without a token', async () => {
    const app = await createTestApp(stubAuthClient(tokenWith(['READ'])));

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`
    });

    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.authServer, AUTH_SERVER_URL);
    assert.equal(body.walletAddress, undefined);
  });

  test('serves the full view to a grant scoped to the receiving wallet address', async () => {
    const app = await createTestApp(stubAuthClient(tokenWith(['READ'], ALICE)));

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().walletAddress, ALICE);
  });

  test('403 for a grant scoped to a different wallet address', async () => {
    const app = await createTestApp(stubAuthClient(tokenWith(['READ'], BOB)));

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.description, 'Insufficient Grant');
  });

  test('returns 403 for an inactive token instead of falling back to the public view', async () => {
    const app = await createTestApp(
      stubAuthClient({ active: false, grantId: 'grant-1', access: [] })
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 403);
  });

  test('maps NOT_FOUND to 404 not_found', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['READ'], ALICE)),
      {
        getPaymentIntent: async () => {
          throw createServiceError(GRPC_NOT_FOUND, 'no such intent');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json().error, {
      code: 'not_found',
      description: 'Incoming payment not found'
    });
  });

  test('maps an unexpected grpc error to 500', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['READ'], ALICE)),
      {
        getPaymentIntent: async () => {
          throw createServiceError(GRPC_INTERNAL, 'unexpected');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json().error, {
      code: 'internal_server_error',
      description: 'Could not get incoming payment'
    });
  });
});

describe('GET /incoming-payments', () => {
  test('maps an unexpected grpc error to 500', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['LIST'], ALICE)),
      {
        getPaymentIntentsPage: async () => {
          throw createServiceError(GRPC_INTERNAL, 'unexpected');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments?wallet-address=${ALICE}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json().error, {
      code: 'internal_server_error',
      description: 'Could not list incoming payments'
    });
  });
});

describe('POST /incoming-payments/{id}/complete', () => {
  const completePaymentIntentMockFn = () =>
    mock.fn(async () => ({ ...paymentIntent, state: 'COMPLETED' }));

  test('401 without a token', async () => {
    const completeMockFn = completePaymentIntentMockFn();
    const app = await createTestApp(stubAuthClient(tokenWith(['COMPLETE'])), {
      completePaymentIntent: completeMockFn
    } as unknown as Partial<PaymentsClient>);

    const response = await app.inject({
      method: 'POST',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}/complete`
    });

    assert.equal(response.statusCode, 401);
    assert.equal(completeMockFn.mock.callCount(), 0);
  });

  test('completes for a grant scoped to the receiving wallet address', async () => {
    const completeMockFn = completePaymentIntentMockFn();
    const app = await createTestApp(
      stubAuthClient(tokenWith(['COMPLETE'], ALICE)),
      {
        completePaymentIntent: completeMockFn
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}/complete`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 200);
    assert.equal(completeMockFn.mock.callCount(), 1);
    assert.deepEqual(completeMockFn.mock.calls[0].arguments, [
      PAYMENT_INTENT_ID
    ]);
  });

  test('403 and does not complete for a grant scoped to a different wallet address', async () => {
    const complete = completePaymentIntentMockFn();
    const app = await createTestApp(
      stubAuthClient(tokenWith(['COMPLETE'], BOB)),
      {
        completePaymentIntent: complete
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}/complete`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 403);
    assert.equal(complete.mock.callCount(), 0);
  });

  test('maps NOT_FOUND on the grant pre-check to 404 not_found', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['COMPLETE'], ALICE)),
      {
        getPaymentIntent: async () => {
          throw createServiceError(GRPC_NOT_FOUND, 'no such intent');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}/complete`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json().error, {
      code: 'not_found',
      description: 'Incoming payment not found'
    });
  });

  test('maps FAILED_PRECONDITION to 400 invalid_request', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['COMPLETE'], ALICE)),
      {
        completePaymentIntent: async () => {
          throw createServiceError(
            GRPC_FAILED_PRECONDITION,
            'already complete'
          );
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}/complete`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json().error, {
      code: 'invalid_request',
      description: 'Could not complete incoming payment'
    });
  });

  test('maps an unexpected grpc error to 500', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenWith(['COMPLETE'], ALICE)),
      {
        completePaymentIntent: async () => {
          throw createServiceError(GRPC_INTERNAL, 'unexpected');
        }
      } as unknown as Partial<PaymentsClient>
    );

    const response = await app.inject({
      method: 'POST',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}/complete`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json().error, {
      code: 'internal_server_error',
      description: 'Could not complete incoming payment'
    });
  });
});

describe('the address-exchange hook (RZB-6)', () => {
  const DASSIE_NODE = 'https://node1.dassiepay.net/.well-known/pay';

  /** A hook that answers with the minted address's token below `prefix`. */
  function recordingExchange(prefix: string | null): {
    exchange: AddressExchange;
    calls: AddressExchangeRequest[];
  } {
    const calls: AddressExchangeRequest[] = [];
    const exchange: AddressExchange = async (request) => {
      calls.push(request);
      if (prefix === null) return request.ilpAddress;
      const token = request.ilpAddress.split('.').pop();
      return `${prefix}.${token}`;
    };
    return { exchange, calls };
  }

  const tokenFor = (actions: string[], client: string) => ({
    ...tokenWith(actions, ALICE),
    client
  });

  test("on create, offers the client and the minted address, and hands out the answer with Rhyza's own secret", async () => {
    const { exchange, calls } = recordingExchange('test.das.node1.seg1');
    const created = {
      ...paymentIntent,
      id: 'intent-2'
    };
    const app = await createTestApp(
      stubAuthClient(tokenFor(['CREATE'], DASSIE_NODE)),
      {
        createPaymentIntent: async () => created
      } as unknown as Partial<PaymentsClient>,
      exchange
    );

    const response = await app.inject({
      method: 'POST',
      url: '/incoming-payments',
      headers: signedAuthHeaders(),
      payload: { walletAddress: ALICE }
    });

    assert.equal(response.statusCode, 201);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call!.client, DASSIE_NODE);
    assert.match(call!.ilpAddress, /^test\.rhyza\./);
    assert.equal(call!.assetCode, 'USD');
    assert.equal(call!.assetScale, 2);
    const [method] = response.json().methods;
    const token = call!.ilpAddress.split('.').pop();
    assert.equal(method.ilpAddress, `test.das.node1.seg1.${token}`);
    // The hook is offered only the address: the secret stays Rhyza's own.
    assert.deepEqual(Object.keys(call!).sort(), [
      'assetCode',
      'assetScale',
      'client',
      'ilpAddress'
    ]);
    assert.equal(Buffer.from(method.sharedSecret, 'base64url').length, 32);
  });

  test('on a read with a token, offers the client, and hands out the answer', async () => {
    const { exchange, calls } = recordingExchange('test.das.node1.seg1');
    const app = await createTestApp(
      stubAuthClient(tokenFor(['READ'], DASSIE_NODE)),
      {},
      exchange
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.client, DASSIE_NODE);
    const token = calls[0]!.ilpAddress.split('.').pop();
    assert.equal(
      response.json().methods[0].ilpAddress,
      `test.das.node1.seg1.${token}`
    );
  });

  test('a key client is offered as it is', async () => {
    const { exchange, calls } = recordingExchange(null);
    const key = {
      kty: 'OKP',
      kid: 'key-1',
      alg: 'EdDSA',
      crv: 'Ed25519',
      x: 'abc'
    };
    const app = await createTestApp(
      stubAuthClient({ ...tokenWith(['READ'], ALICE), client: key }),
      {},
      exchange
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(calls[0]!.client, key);
    assert.equal(response.json().methods[0].ilpAddress, calls[0]!.ilpAddress);
  });

  test('a read without a token calls nothing, and hands out the minted address', async () => {
    const { exchange, calls } = recordingExchange('test.das.node1.seg1');
    const app = await createTestApp(
      stubAuthClient(new Error('not called')),
      {},
      exchange
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`
    });

    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 0);
    assert.match(response.json().methods[0].ilpAddress, /^test\.rhyza\./);
  });

  test('with the hook off, a read with a token hands out the minted address', async () => {
    const app = await createTestApp(
      stubAuthClient(tokenFor(['READ'], DASSIE_NODE))
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 200);
    assert.match(response.json().methods[0].ilpAddress, /^test\.rhyza\./);
  });

  test('a grant whose introspection names no client calls nothing', async () => {
    const { exchange, calls } = recordingExchange('test.das.node1.seg1');
    const app = await createTestApp(
      stubAuthClient(tokenWith(['READ'], ALICE)),
      {},
      exchange
    );

    const response = await app.inject({
      method: 'GET',
      url: `/incoming-payments/${PAYMENT_INTENT_ID}`,
      headers: signedAuthHeaders()
    });

    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 0);
    assert.match(response.json().methods[0].ilpAddress, /^test\.rhyza\./);
  });
});
