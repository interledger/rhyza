'use strict';

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { sendUnaryData, ServerUnaryCall, status } from '@grpc/grpc-js';
import {
  ILogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  CompletePaymentIntentRequest,
  CompletePaymentIntentResponse,
  CreatePaymentIntentRequest,
  CreatePaymentRequest,
  PaymentIntentCompletedEvent
} from 'payments-public-types-lib';
import {
  CreatePaymentCmd,
  CreatePaymentIntentCmd,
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
  _handleBatch(messages: IMessage[]): Promise<void>;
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
});

describe('CompletePaymentIntentRequest handler', () => {
  const completedEvent = (id: string) =>
    new PaymentIntentCompletedEvent(
      {
        id,
        receiverWalletAddressId: 'wallet-1',
        receiverWalletAddress: 'https://example.com/alice',
        state: 'COMPLETED',
        destination: 'LOCAL',
        incomingAmount: null,
        receivedAmount: '100',
        assetCode: 'USD',
        assetScale: 2,
        createdAt: new Date(),
        expiresAt: new Date()
      } as unknown as PaymentIntentCompletedEvent['payload'],
      id
    );

  /** Sends a complete request, and resolves with what its caller is answered. */
  const complete = (
    server: PaymentsServiceServer,
    id: string,
    timeoutMs: number
  ) => {
    const request = new CompletePaymentIntentRequest();
    request.setId(id);
    return new Promise<{ code?: number; receivedAmount?: number }>(
      (resolve) => {
        void (server as unknown as UnaryHandler)._handleUnary(
          { request, getDeadline: () => Date.now() + timeoutMs },
          (error, response) =>
            resolve({
              code: error?.code ?? undefined,
              receivedAmount: (
                response as CompletePaymentIntentResponse | undefined
              )?.getReceivedAmount()
            })
        );
      }
    );
  };

  test('answers every caller waiting for the same payment intent', async () => {
    const { server } = createServer();
    const id = randomUUID();
    const first = complete(server, id, 1_000);
    const second = complete(server, id, 1_000);

    await (server as unknown as UnaryHandler)._handleBatch([
      completedEvent(id)
    ]);

    assert.deepEqual(await Promise.all([first, second]), [
      { code: undefined, receivedAmount: 100 },
      { code: undefined, receivedAmount: 100 }
    ]);
  });

  test('a caller that times out leaves the others waiting', async () => {
    const { server } = createServer();
    const id = randomUUID();
    const first = complete(server, id, 1);
    const second = complete(server, id, 1_000);

    assert.equal((await first).code, status.DEADLINE_EXCEEDED);
    await (server as unknown as UnaryHandler)._handleBatch([
      completedEvent(id)
    ]);

    assert.equal((await second).receivedAmount, 100);
  });
});
