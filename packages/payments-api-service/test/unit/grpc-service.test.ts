'use strict';

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { sendUnaryData, ServerUnaryCall, ServiceError } from '@grpc/grpc-js';
import {
  ILogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  CreatePaymentIntentRequest,
  CreatePaymentRequest,
  CreateQuoteRequest,
  GetPaymentIntentRequest,
  GetPaymentIntentResponse,
  GetPaymentIntentsPageRequest,
  GetPaymentIntentsPageResponse,
  GetPaymentRequest,
  GetPaymentResponse,
  GetPaymentsPageRequest,
  GetPaymentsPageResponse,
  GetQuoteRequest,
  GetQuoteResponse,
  JsonWebKey
} from 'payments-public-types-lib';
import {
  CreatePaymentCmd,
  CreatePaymentIntentCmd,
  CreateQuoteCmd,
  ILocalPaymentIntent,
  IPaymentIntentRepository,
  IQuote,
  ISentPayment
} from 'payments-domain-lib';
import { PaymentsServiceServer } from '../../src/grpc/grpc-service.js';

const noop = () => {};
const logger = {
  child: () => logger,
  isDebugEnabled: () => false,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  fatal: noop
} as unknown as ILogger;

/** Exposes the private unary handlers so tests can invoke them as gRPC would. */
type UnaryHandler = {
  _handleUnary(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
  _handleGetPaymentIntent(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
  _handleGetQuote(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
  _handleGetPayment(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
  _handleGetPaymentIntentsPage(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
  _handleGetPaymentsPage(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
};

/** Builds a server whose producer records every message sent to it. */
const createServer = () => {
  const sent: IMessage[] = [];
  const producer = {
    send: async (msg: IMessage) => {
      sent.push(msg);
      return [];
    }
  } as unknown as IMessageProducer;
  const consumer = {
    setBatchCallbackFn: noop
  } as unknown as IMessageConsumer;
  // 1ms response timeout so the pending-response timer doesn't hold the test open
  const server = new PaymentsServiceServer(
    'test-instance',
    'localhost:0',
    producer,
    consumer,
    {} as IPaymentIntentRepository,
    logger,
    1
  );
  return { server, sent };
};

const callUnary = (server: PaymentsServiceServer, request: unknown) =>
  (server as unknown as UnaryHandler)._handleUnary(
    { request, getDeadline: () => Infinity },
    noop
  );

const callGetResult = <T>(
  server: PaymentsServiceServer,
  handler:
    | '_handleGetPaymentIntent'
    | '_handleGetQuote'
    | '_handleGetPayment'
    | '_handleGetPaymentIntentsPage'
    | '_handleGetPaymentsPage',
  request: unknown
): Promise<{ error: ServiceError | null; response: T | undefined }> =>
  new Promise((resolve, reject) => {
    const typedServer = server as unknown as UnaryHandler;
    const callHandler = typedServer[handler].bind(typedServer);
    void callHandler(
      { request, getDeadline: () => Infinity },
      (error, response) => {
        resolve({
          error: (error as ServiceError | null) ?? null,
          response: response as T | undefined
        });
      }
    ).catch(reject);
  });

const CLIENT = 'https://client.example';

const localIntent = (
  overrides: Partial<ILocalPaymentIntent> = {}
): ILocalPaymentIntent => ({
  id: 'intent-1',
  receiverWalletAddressId: 'wallet-1',
  receiverWalletAddress: 'https://example.com/alice',
  state: 'CREATED',
  destination: 'LOCAL',
  assetCode: 'USD',
  assetScale: 2,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  expiresAt: new Date('2026-01-02T00:00:00.000Z'),
  incomingAmount: 100n,
  receivedAmount: 0n,
  quotes: [],
  sentPayments: [],
  inboundPayments: [],
  ...overrides
});

const completedQuote = (overrides: Partial<IQuote> = {}): IQuote =>
  ({
    id: 'quote-1',
    state: 'COMPLETED',
    senderWalletAddress: 'https://example.com/bob',
    senderWalletAddressId: 'wallet-2',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2026-01-01T00:10:00.000Z'),
    debitAmount: 100n,
    receiveAmount: 100n,
    exchangeRate: 1,
    ...overrides
  }) as IQuote;

const sentPayment = (overrides: Partial<ISentPayment> = {}): ISentPayment =>
  ({
    id: 'payment-1',
    state: 'COMPLETED',
    senderWalletAddress: 'https://example.com/bob',
    senderWalletAddressId: 'wallet-2',
    paymentIntentId: 'intent-1',
    assetCode: 'USD',
    assetScale: 2,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    debitAmount: 100n,
    receiveAmount: 100n,
    sentAmount: 100n,
    destination: 'LOCAL',
    ...overrides
  }) as ISentPayment;

const createServerWithRepo = (repo: Partial<IPaymentIntentRepository>) => {
  const producer = {
    send: async () => []
  } as unknown as IMessageProducer;
  const consumer = {
    setBatchCallbackFn: noop
  } as unknown as IMessageConsumer;
  return new PaymentsServiceServer(
    'test-instance',
    'localhost:0',
    producer,
    consumer,
    repo as IPaymentIntentRepository,
    logger,
    1
  );
};

const buildRequest = () => {
  const req = new CreatePaymentIntentRequest();
  req.setId(randomUUID());
  req.setWalletAddressId('wallet-1');
  req.setWalletAddress('https://example.com/alice');
  return req;
};

describe('CreatePaymentIntentRequest handler', () => {
  test('leaves incomingAmount undefined when the request omits it', async () => {
    const { server, sent } = createServer();

    await callUnary(server, buildRequest());

    assert.equal(sent.length, 1);
    assert.ok(sent[0] instanceof CreatePaymentIntentCmd);
    assert.equal(sent[0].payload.incomingAmount, undefined);
  });

  test('passes incomingAmount through when the request sets it', async () => {
    const { server, sent } = createServer();
    const req = buildRequest();
    req.setIncomingAmount(500);

    await callUnary(server, req);

    assert.equal(sent[0].payload.incomingAmount, 500);
  });

  test('passes a wallet-address client through', async () => {
    const { server, sent } = createServer();
    const req = buildRequest();
    req.setClientWalletAddress('https://client.example');

    await callUnary(server, req);

    assert.ok(sent[0] instanceof CreatePaymentIntentCmd);
    assert.equal(sent[0].payload.client, 'https://client.example');
  });

  test('passes a jwk client through', async () => {
    const { server, sent } = createServer();
    const req = buildRequest();
    const jwk = new JsonWebKey();
    jwk.setKty('OKP');
    jwk.setKid('key-1');
    jwk.setAlg('EdDSA');
    jwk.setCrv('Ed25519');
    jwk.setX('abc');
    req.setClientJwk(jwk);

    await callUnary(server, req);

    assert.ok(sent[0] instanceof CreatePaymentIntentCmd);
    assert.deepEqual(sent[0].payload.client, {
      kty: 'OKP',
      kid: 'key-1',
      alg: 'EdDSA',
      crv: 'Ed25519',
      x: 'abc'
    });
  });
});

const buildPaymentRequest = () => {
  const req = new CreatePaymentRequest();
  req.setId(randomUUID());
  req.setWalletAddressId('wallet-1');
  req.setWalletAddress('https://example.com/alice');
  req.setPaymentIntentId(randomUUID());
  req.setQuoteId(randomUUID());
  return req;
};

describe('CreatePaymentRequest handler', () => {
  test('passes metadata through when the request sets it', async () => {
    const { server, sent } = createServer();
    const req = buildPaymentRequest();
    const metadata = JSON.stringify({ description: 'Order #4711' });
    req.setMetadata(metadata);

    await callUnary(server, req);

    assert.equal(sent.length, 1);
    assert.ok(sent[0] instanceof CreatePaymentCmd);
    assert.equal(sent[0].payload.metadata, metadata);
  });

  test('leaves metadata undefined when the request omits it', async () => {
    const { server, sent } = createServer();

    await callUnary(server, buildPaymentRequest());

    assert.ok(sent[0] instanceof CreatePaymentCmd);
    assert.equal(sent[0].payload.metadata, undefined);
  });

  test('passes a wallet-address client through', async () => {
    const { server, sent } = createServer();
    const req = buildPaymentRequest();
    req.setClientWalletAddress('https://client.example');

    await callUnary(server, req);

    assert.ok(sent[0] instanceof CreatePaymentCmd);
    assert.equal(sent[0].payload.client, 'https://client.example');
  });
});

describe('CreateQuoteRequest handler', () => {
  test('passes a jwk client through', async () => {
    const { server, sent } = createServer();
    const req = new CreateQuoteRequest();
    req.setId(randomUUID());
    req.setWalletAddressId('wallet-1');
    req.setWalletAddress('https://example.com/alice');
    req.setPaymentIntentId(randomUUID());
    const jwk = new JsonWebKey();
    jwk.setKty('OKP');
    jwk.setKid('key-1');
    jwk.setUse('sig');
    jwk.setAlg('EdDSA');
    jwk.setCrv('Ed25519');
    jwk.setX('abc');
    req.setClientJwk(jwk);

    await callUnary(server, req);

    assert.ok(sent[0] instanceof CreateQuoteCmd);
    assert.deepEqual(sent[0].payload.client, {
      kty: 'OKP',
      kid: 'key-1',
      use: 'sig',
      alg: 'EdDSA',
      crv: 'Ed25519',
      x: 'abc'
    });
  });
});

describe('create handlers without a client', () => {
  test('leaves the payment intent client undefined', async () => {
    const { server, sent } = createServer();

    await callUnary(server, buildRequest());

    assert.ok(sent[0] instanceof CreatePaymentIntentCmd);
    assert.equal(sent[0].payload.client, undefined);
  });

  test('leaves the quote client undefined', async () => {
    const { server, sent } = createServer();
    const req = new CreateQuoteRequest();
    req.setId(randomUUID());
    req.setWalletAddressId('wallet-1');
    req.setWalletAddress('https://example.com/alice');
    req.setPaymentIntentId(randomUUID());

    await callUnary(server, req);

    assert.ok(sent[0] instanceof CreateQuoteCmd);
    assert.equal(sent[0].payload.client, undefined);
  });

  test('leaves the payment client undefined', async () => {
    const { server, sent } = createServer();

    await callUnary(server, buildPaymentRequest());

    assert.ok(sent[0] instanceof CreatePaymentCmd);
    assert.equal(sent[0].payload.client, undefined);
  });
});

describe('reads of a resource with no stored client', () => {
  test('hides a payment intent when the request sets a client', async () => {
    const intent = localIntent();
    const server = createServerWithRepo({
      fetchByIds: async (_ids, _destination, client) =>
        client === undefined ? [intent] : []
    });

    const unfiltered = new GetPaymentIntentRequest();
    unfiltered.setId(intent.id);
    const found = await callGetResult<GetPaymentIntentResponse>(
      server,
      '_handleGetPaymentIntent',
      unfiltered
    );
    assert.equal(found.error, null);
    assert.equal(found.response?.getPaymentIntent()?.getId(), intent.id);

    const filtered = new GetPaymentIntentRequest();
    filtered.setId(intent.id);
    filtered.setClientWalletAddress(CLIENT);
    const hidden = await callGetResult<GetPaymentIntentResponse>(
      server,
      '_handleGetPaymentIntent',
      filtered
    );
    assert.equal(hidden.error?.code, 5);
  });

  test('hides a quote when the request sets a client', async () => {
    const intent = localIntent({ quotes: [completedQuote()] });
    const server = createServerWithRepo({
      fetchByIds: async () => [intent]
    });

    const unfiltered = new GetQuoteRequest();
    unfiltered.setId('quote-1');
    unfiltered.setPaymentIntentId(intent.id);
    const found = await callGetResult<GetQuoteResponse>(
      server,
      '_handleGetQuote',
      unfiltered
    );
    assert.equal(found.error, null);
    assert.equal(found.response?.getId(), 'quote-1');

    const filtered = new GetQuoteRequest();
    filtered.setId('quote-1');
    filtered.setPaymentIntentId(intent.id);
    filtered.setClientWalletAddress(CLIENT);
    const hidden = await callGetResult<GetQuoteResponse>(
      server,
      '_handleGetQuote',
      filtered
    );
    assert.equal(hidden.error?.code, 5);
  });

  test('hides a payment when the request sets a client', async () => {
    const payment = sentPayment();
    const intent = localIntent({ sentPayments: [payment] });
    const server = createServerWithRepo({
      fetchByIdsWithPayments: async (_ids, _destination, client) => [
        {
          ...intent,
          sentPayments: client === undefined ? [payment] : []
        }
      ]
    });

    const unfiltered = new GetPaymentRequest();
    unfiltered.setId(payment.id);
    unfiltered.setPaymentIntentId(intent.id);
    const found = await callGetResult<GetPaymentResponse>(
      server,
      '_handleGetPayment',
      unfiltered
    );
    assert.equal(found.error, null);
    assert.equal(found.response?.getPayment()?.getId(), payment.id);

    const filtered = new GetPaymentRequest();
    filtered.setId(payment.id);
    filtered.setPaymentIntentId(intent.id);
    filtered.setClientWalletAddress(CLIENT);
    const hidden = await callGetResult<GetPaymentResponse>(
      server,
      '_handleGetPayment',
      filtered
    );
    assert.equal(hidden.error?.code, 5);
  });

  test('omits payment intents with no client from a client-scoped page', async () => {
    const intent = localIntent();
    const seen: Array<string | undefined> = [];
    const server = createServerWithRepo({
      fetchPaymentIntentsPage: async (opts) => {
        seen.push(
          typeof opts.client === 'string' ? opts.client : opts.client?.x
        );
        return {
          items: opts.client === undefined ? [intent] : [],
          hasNextPage: false,
          hasPreviousPage: false
        };
      }
    });

    const unfiltered = new GetPaymentIntentsPageRequest();
    const found = await callGetResult<GetPaymentIntentsPageResponse>(
      server,
      '_handleGetPaymentIntentsPage',
      unfiltered
    );
    assert.equal(found.error, null);
    assert.deepEqual(
      found.response?.getPaymentIntentsList().map((item) => item.getId()),
      [intent.id]
    );

    const filtered = new GetPaymentIntentsPageRequest();
    filtered.setClientWalletAddress(CLIENT);
    const hidden = await callGetResult<GetPaymentIntentsPageResponse>(
      server,
      '_handleGetPaymentIntentsPage',
      filtered
    );
    assert.equal(hidden.error, null);
    assert.deepEqual(hidden.response?.getPaymentIntentsList(), []);
    assert.deepEqual(seen, [undefined, CLIENT]);
  });

  test('omits payments with no client from a client-scoped page', async () => {
    const payment = sentPayment();
    const intent = localIntent();
    const server = createServerWithRepo({
      fetchSentPaymentsPage: async (opts) => ({
        items: opts.client === undefined ? [payment] : [],
        hasNextPage: false,
        hasPreviousPage: false
      }),
      fetchByIds: async () => [intent]
    });

    const unfiltered = new GetPaymentsPageRequest();
    const found = await callGetResult<GetPaymentsPageResponse>(
      server,
      '_handleGetPaymentsPage',
      unfiltered
    );
    assert.equal(found.error, null);
    assert.deepEqual(
      found.response?.getPaymentsList().map((item) => item.getId()),
      [payment.id]
    );

    const filtered = new GetPaymentsPageRequest();
    filtered.setClientWalletAddress(CLIENT);
    const hidden = await callGetResult<GetPaymentsPageResponse>(
      server,
      '_handleGetPaymentsPage',
      filtered
    );
    assert.equal(hidden.error, null);
    assert.deepEqual(hidden.response?.getPaymentsList(), []);
  });
});
