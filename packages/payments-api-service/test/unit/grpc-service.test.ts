'use strict';

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { sendUnaryData, ServerUnaryCall } from '@grpc/grpc-js';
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
  JsonWebKey
} from 'payments-public-types-lib';
import {
  CreatePaymentCmd,
  CreatePaymentIntentCmd,
  CreateQuoteCmd,
  IPaymentIntentRepository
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

/** Exposes the private unary handler so tests can invoke it as gRPC would. */
type UnaryHandler = {
  _handleUnary(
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
