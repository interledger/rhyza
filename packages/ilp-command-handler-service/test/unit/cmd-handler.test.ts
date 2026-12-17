'use strict';

import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { describe, mock, test, type TestContext } from 'node:test';
import {
  ConsoleLogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IMessageProducerAcks
} from 'common-types-lib';
import {
  ConnectionCloseFrame,
  ErrorCode,
  IlpPacketType,
  Packet,
  StreamMaxMoneyFrame
} from 'ilp-protocol-stream/dist/src/packet.js';
import {
  ActivatePeerCmd,
  CreatePeerCmd,
  DeactivatePeerCmd,
  DispatchPreparePacketCmd,
  DispatchRejectPacketCmd,
  ExpirePacketCmd,
  createFakeResolveStreamCredentials,
  type IncomingMoney,
  type PaymentSendOptions,
  StreamServer,
  IlpPeerAggregate,
  ILPPeerCreatedEvent,
  ILPPeerCreationFailedEvent,
  ILPPeerUpdatedEvent,
  ILPPeerUpdateFailedEvent,
  IPeer,
  IPeeringClient,
  PacketDispatch,
  ProcessPreparePacketCmd,
  ProcessRejectPacketCmd,
  ILPQuoteReceivedEvent,
  ILPQuoteFailedEvent,
  ILPPaymentFailedEvent,
  ILPPaymentConfirmedEvent,
  StartRemotePaymentCmd,
  StartRemoteQuoteCmd,
  ProcessFulfillPacketCmd,
  ProcessLateFulfillPacketCmd,
  UpdatePeerCmd,
  encodeStreamQuoteReply,
  encodeStreamFulfillReply,
  encryptStreamData,
  decryptStreamData,
  hmacSha256,
  ENCRYPTION_KEY_STRING,
  LOST_PACKET_GRACE_MS,
  packetExpiry,
  RETRY_BACKOFF_BASE_MS,
  WakePaymentSendCmd
} from 'ilp-domain-lib';
import {
  InMemoryPeerRepository,
  KafkaPeeringClient
} from 'ilp-implementations-lib';
import { IlpCommandHandler } from '../../src/cmd-handler';

class MockProducer implements IMessageProducer {
  readonly sent: IMessage[] = [];
  async send(message: IMessage | IMessage[]): Promise<IMessageProducerAcks[]> {
    this.sent.push(...(Array.isArray(message) ? message : [message]));
    return [];
  }
  async sendWithoutAcks(message: IMessage | IMessage[]): Promise<void> {
    await this.send(message);
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async destroy(): Promise<void> {}
}

// Captures the batch callback the handler registers and lets the test push
// batches through it, standing in for the Kafka consumer.
class MockConsumer implements IMessageConsumer {
  private _batchCb?: (messages: IMessage[]) => Promise<void>;
  setCallbackFn(): void {}
  setOnRebalanceFn(): void {}
  setBatchCallbackFn(cb: (messages: IMessage[]) => Promise<void>): void {
    this._batchCb = cb;
  }
  setFilteringFn(): void {}
  setTopics(): void {}
  setBatchSize(): void {}
  async destroy(): Promise<void> {}
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async start(): Promise<void> {}
  async startAndWaitForRebalance(): Promise<void> {}
  async stop(): Promise<void> {}
  async deliver(messages: IMessage[]): Promise<void> {
    await this._batchCb?.(messages);
  }
}

const PEER: IPeer = {
  peerId: 'peer-1',
  http: {
    outgoing: {
      endpoint: 'https://peer.example/ilp',
      callbackEndpoint: 'https://peer.example/ilp/callback',
      authToken: 't'
    }
  },
  isActive: true
};

const TEST_QUOTE_SECRET = Buffer.alloc(32, 7).toString('base64url');

function isIncomingMoney(
  reply: ReturnType<StreamServer['createReply']>
): reply is IncomingMoney {
  return 'accept' in reply && typeof reply.accept === 'function';
}

function createRemoteReceiver() {
  const streamServer = new StreamServer({
    serverSecret: randomBytes(32),
    serverAddress: 'g.peer.bob'
  });
  const credentials = streamServer.generateCredentials({
    paymentTag: 'remote'
  });
  return { streamServer, credentials };
}

function createReplyForDispatch(
  streamServer: StreamServer,
  destination: string,
  dispatch: {
    payload: {
      amount: string;
      expiresAt: string;
      executionCondition: string;
      data?: string;
    };
  }
) {
  return streamServer.createReply({
    destination,
    amount: dispatch.payload.amount,
    expiresAt: new Date(dispatch.payload.expiresAt),
    executionCondition: Buffer.from(
      dispatch.payload.executionCondition,
      'base64'
    ),
    data: Buffer.from(dispatch.payload.data as string, 'base64')
  });
}

const startQuote = () =>
  new StartRemoteQuoteCmd(
    {
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      quoteId: 'quote-1',
      destinationIlpAddress: 'g.peer.bob',
      sourceAmount: '100',
      sourceAssetCode: 'USD',
      sourceAssetScale: 2,
      sharedSecret: TEST_QUOTE_SECRET
    },
    'req-1'
  );

async function startedHandler(sendOptions?: PaymentSendOptions) {
  const producer = new MockProducer();
  const consumer = new MockConsumer();
  const repo = new InMemoryPeerRepository([PEER]);
  const peeringClient = new KafkaPeeringClient(producer, new ConsoleLogger());
  const fake = createFakeResolveStreamCredentials();
  const logger = new ConsoleLogger();
  const errors = mock.method(logger, 'error', () => {}).mock;
  const aggregate = new IlpPeerAggregate(
    repo,
    peeringClient,
    fake.resolveStreamCredentials,
    fake.streamServer,
    fake.serverAddress,
    logger,
    sendOptions
  );
  const handler = new IlpCommandHandler(
    consumer,
    producer,
    aggregate,
    new ConsoleLogger()
  );
  await handler.start();
  // What the aggregate logged as errors.
  const loggedErrors = () => errors.calls.map((call) => call.arguments);
  return { producer, consumer, repo, loggedErrors };
}

const dispatchedPacketId = (producer: MockProducer): string => {
  const dispatch = producer.sent.find(
    (m) => m.msgName === DispatchPreparePacketCmd.name
  ) as DispatchPreparePacketCmd | undefined;
  assert.ok(dispatch, 'expected a DispatchPreparePacketCmd to be produced');
  return dispatch.payload.packetId;
};

describe('IlpCommandHandler — peer creation/update', () => {
  test('CreatePeerCmd for a new peer yields ILPPeerCreatedEvent and the peer becomes resolvable', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new CreatePeerCmd(
        {
          peerId: 'peer-new',
          http: {
            outgoing: {
              endpoint: 'https://new-peer.example/ilp',
              callbackEndpoint: 'https://new-peer.example/ilp/callback',
              authToken: 't'
            }
          },
          isActive: true
        },
        'req-create-1'
      )
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPeerCreatedEvent.name
    ) as ILPPeerCreatedEvent;
    assert.ok(event, 'expected a ILPPeerCreatedEvent');
    assert.equal(event.payload.peerId, 'peer-new');
    assert.equal(event.requestId, 'req-create-1');

    // The newly created peer is now resolvable by a subsequent command.
    await consumer.deliver([
      new StartRemoteQuoteCmd(
        {
          peerId: 'peer-new',
          paymentIntentId: 'intent-2',
          quoteId: 'quote-2',
          destinationIlpAddress: 'g.peer.bob',
          sourceAmount: '50',
          sourceAssetCode: 'USD',
          sourceAssetScale: 2,
          sharedSecret: TEST_QUOTE_SECRET
        },
        'req-2'
      )
    ]);
    const dispatch = producer.sent.find(
      (m) =>
        m.msgName === DispatchPreparePacketCmd.name &&
        (m as DispatchPreparePacketCmd).msgKey === 'peer-new'
    );
    assert.ok(dispatch, 'expected the new peer to be resolvable');
  });

  test('CreatePeerCmd for an existing peer yields ILPPeerCreationFailedEvent', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new CreatePeerCmd(
        {
          peerId: 'peer-1',
          http: {
            outgoing: {
              endpoint: 'https://peer.example/ilp',
              callbackEndpoint: 'https://peer.example/ilp/callback',
              authToken: 't'
            }
          }
        },
        'req-create-dup'
      )
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPeerCreationFailedEvent.name
    ) as ILPPeerCreationFailedEvent;
    assert.ok(event, 'expected a ILPPeerCreationFailedEvent');
    assert.equal(event.payload.errorName, 'DuplicatePeer');
    assert.equal(event.isErrorEvent, true);
    assert.equal(event.requestId, 'req-create-dup');
  });

  test('UpdatePeerCmd for an existing peer yields ILPPeerUpdatedEvent', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new UpdatePeerCmd(
        {
          peerId: 'peer-1',
          http: {
            outgoing: {
              endpoint: 'https://peer.example/ilp',
              callbackEndpoint: 'https://peer.example/ilp/callback',
              authToken: 't2'
            }
          },
          isActive: false
        },
        'req-update-1'
      )
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPeerUpdatedEvent.name
    ) as ILPPeerUpdatedEvent;
    assert.ok(event, 'expected a ILPPeerUpdatedEvent');
    assert.equal(
      event.payload.http.outgoing.endpoint,
      'https://peer.example/ilp'
    );
    assert.equal(event.payload.isActive, false);
    assert.equal(event.requestId, 'req-update-1');
  });

  test('UpdatePeerCmd without isActive keeps the peer active or inactive', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new DeactivatePeerCmd({ peerId: 'peer-1' }, 'req-deactivate-first'),
      new UpdatePeerCmd(
        {
          peerId: 'peer-1',
          http: {
            outgoing: {
              endpoint: 'https://peer.example/ilp',
              callbackEndpoint: 'https://peer.example/ilp/callback',
              authToken: 'rotated'
            }
          }
        },
        'req-update-keeps'
      )
    ]);

    const event = producer.sent.find(
      (m) => m.requestId === 'req-update-keeps'
    ) as ILPPeerUpdatedEvent;
    assert.equal(event.msgName, ILPPeerUpdatedEvent.name);
    assert.equal(event.payload.http.outgoing.authToken, 'rotated');
    assert.equal(event.payload.isActive, false);
  });

  test('UpdatePeerCmd for an unknown peer yields ILPPeerUpdateFailedEvent', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new UpdatePeerCmd(
        {
          peerId: 'peer-does-not-exist',
          http: {
            outgoing: {
              endpoint: 'https://peer.example/ilp',
              callbackEndpoint: 'https://peer.example/ilp/callback',
              authToken: 't'
            }
          }
        },
        'req-update-unknown'
      )
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPeerUpdateFailedEvent.name
    ) as ILPPeerUpdateFailedEvent;
    assert.ok(event, 'expected a ILPPeerUpdateFailedEvent');
    assert.equal(event.payload.errorName, 'UnknownPeer');
    assert.equal(event.isErrorEvent, true);
    assert.equal(event.requestId, 'req-update-unknown');
  });
});

describe('IlpCommandHandler — peer activation mirror', () => {
  test('DeactivatePeerCmd for an existing peer flips isActive to false', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new DeactivatePeerCmd({ peerId: 'peer-1' }, 'req-deactivate-1')
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPeerUpdatedEvent.name
    ) as ILPPeerUpdatedEvent;
    assert.ok(event, 'expected a ILPPeerUpdatedEvent');
    assert.equal(event.payload.peerId, 'peer-1');
    assert.equal(event.payload.isActive, false);
    assert.equal(event.requestId, 'req-deactivate-1');

    // A deactivated peer's inbound prepares are rejected generically instead
    // of being decoded/routed
    await consumer.deliver([
      new ProcessPreparePacketCmd({
        peerId: 'peer-1',
        packetId: 'packet-1',
        destinationIlpAddress: 'g.us.alice',
        amount: '100',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        executionCondition: Buffer.alloc(32).toString('base64')
      })
    ]);
    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchRejectPacketCmd.name
    ) as DispatchRejectPacketCmd | undefined;
    assert.ok(dispatch, 'expected the inbound prepare to be rejected');
    assert.equal(dispatch.payload.rejectCode, 'T00');
  });

  test('ActivatePeerCmd for an existing peer flips isActive to true', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new DeactivatePeerCmd({ peerId: 'peer-1' }, 'req-deactivate-2')
    ]);
    await consumer.deliver([
      new ActivatePeerCmd({ peerId: 'peer-1' }, 'req-activate-1')
    ]);

    const events = producer.sent.filter(
      (m) => m.msgName === ILPPeerUpdatedEvent.name
    ) as ILPPeerUpdatedEvent[];
    const activated = events.at(-1);
    assert.ok(activated, 'expected a ILPPeerUpdatedEvent');
    assert.equal(activated.payload.isActive, true);
    assert.equal(activated.requestId, 'req-activate-1');
  });

  test('DeactivatePeerCmd for an unknown peer yields ILPPeerUpdateFailedEvent', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new DeactivatePeerCmd(
        { peerId: 'peer-does-not-exist' },
        'req-deactivate-unknown'
      )
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPeerUpdateFailedEvent.name
    ) as ILPPeerUpdateFailedEvent;
    assert.ok(event, 'expected a ILPPeerUpdateFailedEvent');
    assert.equal(event.payload.errorName, 'UnknownPeer');
    assert.equal(event.isErrorEvent, true);
    assert.equal(event.requestId, 'req-deactivate-unknown');
  });
});

describe('IlpCommandHandler — remote payment sending', () => {
  test('a StartRemotePaymentCmd with no shared secret fails without poisoning the batch', async () => {
    const { producer, consumer } = await startedHandler();
    const sharedSecret = Buffer.alloc(32, 9).toString('base64url');

    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-missing',
          destinationIlpAddress: 'g.peer.bob',
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret: ''
        },
        'req-pay-missing'
      ),
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-2',
          paymentId: 'pay-ok',
          destinationIlpAddress: 'g.peer.bob',
          amount: '50',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-ok'
      )
    ]);

    const failed = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(failed, 'expected ILPPaymentFailedEvent');
    assert.equal(failed.payload.paymentId, 'pay-missing');
    assert.equal(failed.payload.reason, 'REJECTED');
    assert.equal(failed.requestId, 'req-pay-missing');

    const dispatch = producer.sent.find(
      (m) =>
        m.msgName === DispatchPreparePacketCmd.name &&
        (m as DispatchPreparePacketCmd).payload.paymentIntentId === 'intent-2'
    ) as DispatchPreparePacketCmd;
    assert.ok(
      dispatch,
      'sibling command in the same batch must still dispatch'
    );
  });

  test('a StartRemotePaymentCmd for an unknown peer fails without poisoning the batch', async () => {
    const { producer, consumer } = await startedHandler();
    const sharedSecret = Buffer.alloc(32, 9).toString('base64url');

    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-missing',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-missing-peer',
          destinationIlpAddress: 'g.peer.bob',
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-unknown-peer'
      ),
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-2',
          paymentId: 'pay-ok',
          destinationIlpAddress: 'g.peer.bob',
          amount: '50',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-ok'
      )
    ]);

    const failed = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(failed, 'expected ILPPaymentFailedEvent');
    assert.equal(failed.payload.paymentId, 'pay-missing-peer');
    assert.equal(failed.payload.peerId, 'peer-missing');
    assert.equal(failed.payload.reason, 'REJECTED');
    assert.equal(failed.requestId, 'req-pay-unknown-peer');

    const dispatch = producer.sent.find(
      (m) =>
        m.msgName === DispatchPreparePacketCmd.name &&
        (m as DispatchPreparePacketCmd).payload.paymentIntentId === 'intent-2'
    ) as DispatchPreparePacketCmd;
    assert.ok(
      dispatch,
      'sibling command in the same batch must still dispatch'
    );
  });

  test('starting a remote payment dispatches a prepare to the connector', async () => {
    const { producer, consumer } = await startedHandler();
    const sharedSecret = Buffer.alloc(32, 9).toString('base64url');

    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: 'g.peer.bob',
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-1'
      )
    ]);

    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    assert.ok(dispatch);
    assert.equal(dispatch.msgTopic, 'ilp-connector-commands');
    assert.equal(dispatch.msgKey, 'peer-1');
    assert.equal(dispatch.payload.paymentIntentId, 'intent-1');
    assert.equal(dispatch.payload.amount, '100');
  });

  test('StartRemotePaymentCmd dispatches a STREAM-verifiable execution condition', async () => {
    const { producer, consumer } = await startedHandler();
    const { streamServer, credentials } = createRemoteReceiver();
    const sharedSecret = credentials.sharedSecret.toString('base64url');

    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: credentials.ilpAddress,
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-1'
      )
    ]);

    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    assert.ok(dispatch);
    assert.ok(dispatch.payload.data, 'expected STREAM packet data');

    const reply = createReplyForDispatch(
      streamServer,
      credentials.ilpAddress,
      dispatch
    );
    assert.ok(isIncomingMoney(reply));
  });

  async function startRemotePayment(
    consumer: MockConsumer,
    producer: MockProducer,
    expiresAt = new Date(Date.now() + 30_000).toISOString()
  ) {
    const { streamServer, credentials } = createRemoteReceiver();
    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: credentials.ilpAddress,
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt,
          sharedSecret: credentials.sharedSecret.toString('base64url')
        },
        'req-pay-1'
      )
    ]);
    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    assert.ok(dispatch);
    const reply = createReplyForDispatch(
      streamServer,
      credentials.ilpAddress,
      dispatch
    );
    assert.ok(isIncomingMoney(reply));
    const sharedSecret = credentials.sharedSecret.toString('base64url');
    return {
      dispatch,
      fulfillment: reply.accept().fulfillment.toString('base64'),
      sharedSecret,
      prepareData: dispatch.payload.data as string
    };
  }

  test('outbound payment correlation stores the execution condition and the amount', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch } = await startRemotePayment(consumer, producer);
    const stored = await repo.fetchPacketById(dispatch.payload.packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(
      stored.executionCondition,
      dispatch.payload.executionCondition
    );
    assert.equal(stored.amount, '100');
  });

  // The connector's R00 at expiry, as OutboundExpiryWorker sends it.
  function expiryReject(packetId: string) {
    return new ProcessRejectPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId,
      rejectCode: 'R00',
      rejectMessage: 'no fulfill/reject callback received before expiry',
      rejectedAt: new Date().toISOString()
    });
  }

  function lateFulfill(
    packetId: string,
    fulfillment: string,
    options: { peerId?: string; fulfilledAt?: string } = {}
  ) {
    return new ProcessLateFulfillPacketCmd({
      peerId: options.peerId ?? 'peer-1',
      packetId,
      fulfilledAt: options.fulfilledAt ?? new Date().toISOString(),
      fulfillment
    });
  }

  test('a fulfill after the R00 is recorded as late, with its Request-Id and amount, and nothing else happens', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    await consumer.deliver([expiryReject(packetId)]);
    producer.sent.length = 0;

    const fulfilledAt = '2026-12-15T12:00:00.000Z';
    await consumer.deliver([
      lateFulfill(packetId, fulfillment, { fulfilledAt })
    ]);

    assert.deepEqual(producer.sent, []);
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'REJECTED');
    assert.deepEqual(stored.lateFulfilledAt, new Date(fulfilledAt));

    const late = await repo.fetchLateFulfilledPackets(
      'peer-1',
      new Date(fulfilledAt)
    );
    assert.equal(late.length, 1);
    assert.ok(late[0].kind === 'PAYMENT');
    assert.equal(late[0].packetId, packetId);
    assert.equal(late[0].amount, '100');
  });

  test('a repeated late fulfill keeps the first time', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    await consumer.deliver([expiryReject(packetId)]);

    await consumer.deliver([
      lateFulfill(packetId, fulfillment, {
        fulfilledAt: '2026-12-15T12:00:00.000Z'
      })
    ]);
    await consumer.deliver([
      lateFulfill(packetId, fulfillment, {
        fulfilledAt: '2026-12-15T12:00:05.000Z'
      })
    ]);

    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.deepEqual(
      stored.lateFulfilledAt,
      new Date('2026-12-15T12:00:00.000Z')
    );
  });

  test('a late fulfill that comes before the R00 is kept when the R00 fails the payment', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer,
      new Date(Date.now() - 1000).toISOString()
    );
    const packetId = dispatch.payload.packetId;
    producer.sent.length = 0;

    await consumer.deliver([lateFulfill(packetId, fulfillment)]);
    const pending = await repo.fetchPacketById(packetId);
    assert.ok(pending?.kind === 'PAYMENT');
    assert.equal(pending.state, 'PENDING');
    assert.ok(pending.lateFulfilledAt);

    await consumer.deliver([expiryReject(packetId)]);
    const failed = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(failed);
    assert.equal(failed.payload.reason, 'EXPIRED');
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'REJECTED');
    assert.deepEqual(stored.lateFulfilledAt, pending.lateFulfilledAt);
  });

  test('a late fulfill is not recorded from another peer, with a wrong fulfillment, before expiry, after a fulfill in time, or for an unknown packet', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    const wrong = Buffer.alloc(32, 1).toString('base64');

    // Before expiry, the packet still pending: not late.
    await consumer.deliver([lateFulfill(packetId, fulfillment)]);
    await consumer.deliver([expiryReject(packetId)]);
    producer.sent.length = 0;

    await consumer.deliver([
      lateFulfill(packetId, fulfillment, { peerId: 'peer-2' }),
      lateFulfill(packetId, wrong),
      lateFulfill('unknown-packet', fulfillment)
    ]);
    assert.deepEqual(producer.sent, []);
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.lateFulfilledAt, undefined);

    // A packet fulfilled in time.
    const { producer: p2, consumer: c2, repo: r2 } = await startedHandler();
    const second = await startRemotePayment(c2, p2);
    const secondId = second.dispatch.payload.packetId;
    await c2.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: secondId,
        fulfilledAt: new Date().toISOString(),
        fulfillment: second.fulfillment
      })
    ]);
    await c2.deliver([lateFulfill(secondId, second.fulfillment)]);
    const fulfilled = await r2.fetchPacketById(secondId);
    assert.ok(fulfilled?.kind === 'PAYMENT');
    assert.equal(fulfilled.state, 'FULFILLED');
    assert.equal(fulfilled.lateFulfilledAt, undefined);
  });

  // The connector can produce a command twice: a peer retries a callback
  // whose command was written although its send failed, or a callback and
  // the expiry worker race. A repeat must not throw, since that redelivers
  // the batch forever and holds up the partition (RHY-287).
  function processFulfill(packetId: string, fulfillment: string) {
    return new ProcessFulfillPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId,
      fulfilledAt: new Date().toISOString(),
      fulfillment
    });
  }

  const eventsNamed = (producer: MockProducer, name: string) =>
    producer.sent.filter((m) => m.msgName === name);

  test('a fulfill processed again confirms the payment again', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    const fulfill = processFulfill(packetId, fulfillment);
    await consumer.deliver([fulfill]);
    producer.sent.length = 0;

    await consumer.deliver([fulfill]);

    const confirmed = eventsNamed(
      producer,
      ILPPaymentConfirmedEvent.name
    ) as ILPPaymentConfirmedEvent[];
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].payload.paymentIntentId, 'intent-1');
    assert.equal(confirmed[0].payload.paymentId, 'pay-1');
    assert.equal(confirmed[0].payload.confirmedAt, fulfill.payload.fulfilledAt);
    assert.equal(eventsNamed(producer, ILPPaymentFailedEvent.name).length, 0);
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'FULFILLED');
    assert.equal(stored.lateFulfilledAt, undefined);
  });

  test('a confirmation whose send failed is sent when the fulfill is redelivered', async (context) => {
    const { producer, consumer } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const fulfill = processFulfill(dispatch.payload.packetId, fulfillment);
    producer.sent.length = 0;
    context.mock.method(
      producer,
      'send',
      async () => {
        throw new Error('broker unavailable');
      },
      { times: 1 }
    );

    await assert.rejects(consumer.deliver([fulfill]), /broker unavailable/);
    assert.deepEqual(producer.sent, []);
    await consumer.deliver([fulfill]);

    assert.equal(
      eventsNamed(producer, ILPPaymentConfirmedEvent.name).length,
      1
    );
  });

  test('a wrong fulfill for a fulfilled packet confirms nothing', async () => {
    const { producer, consumer } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    await consumer.deliver([processFulfill(packetId, fulfillment)]);
    producer.sent.length = 0;

    await consumer.deliver([
      processFulfill(packetId, Buffer.alloc(32, 1).toString('base64'))
    ]);

    assert.deepEqual(producer.sent, []);
  });

  test('an R00 after the fulfill changes nothing', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    await consumer.deliver([processFulfill(packetId, fulfillment)]);
    producer.sent.length = 0;

    await consumer.deliver([expiryReject(packetId)]);

    assert.deepEqual(producer.sent, []);
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'FULFILLED');
  });

  test('a reject processed again fails the payment again, the way it first did', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch } = await startRemotePayment(consumer, producer);
    const packetId = dispatch.payload.packetId;
    producer.sent.length = 0;
    const reject = () =>
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'F06',
        rejectMessage: 'unexpected payment',
        rejectedAt: new Date().toISOString()
      });

    await consumer.deliver([reject()]);
    await consumer.deliver([reject(), expiryReject(packetId)]);

    const failed = eventsNamed(
      producer,
      ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent[];
    // Payments takes the first and ignores the repeats, which are there in
    // case the first never left.
    assert.deepEqual(
      failed.map((event) => event.payload.rejectCode),
      ['F06', 'F06', 'F06']
    );
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'REJECTED');
  });

  // An R00 is a timeout: the payment backs off and nothing is reported
  // (RZB-2). The Fulfill that follows it is late, whatever it says.
  test('a fulfill that comes after the R00 is recorded as late, and a wrong one is not', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    const packetId = dispatch.payload.packetId;
    const wrong = Buffer.alloc(32, 1).toString('base64');
    await consumer.deliver([expiryReject(packetId)]);
    producer.sent.length = 0;

    await consumer.deliver([processFulfill(packetId, wrong)]);
    const notRecorded = await repo.fetchPacketById(packetId);
    assert.ok(notRecorded?.kind === 'PAYMENT');
    assert.equal(notRecorded.lateFulfilledAt, undefined);

    await consumer.deliver([processFulfill(packetId, fulfillment)]);

    assert.equal(
      eventsNamed(producer, ILPPaymentConfirmedEvent.name).length,
      0
    );
    assert.equal(
      eventsNamed(producer, ILPPaymentFailedEvent.name).length,
      0,
      'the payment backs off, and nothing ends'
    );
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'REJECTED');
    assert.ok(stored.lateFulfilledAt);
  });

  test('outbound payment correlation stores the STREAM shared secret', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, sharedSecret } = await startRemotePayment(
      consumer,
      producer
    );
    const stored = await repo.fetchPacketById(dispatch.payload.packetId);
    assert.ok(stored && stored.kind === 'PAYMENT');
    assert.equal(stored.sharedSecret, sharedSecret);
  });

  test('a matching outbound fulfill yields ILPPaymentConfirmedEvent', async () => {
    const { producer, consumer } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    producer.sent.length = 0;

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment
      })
    ]);

    const confirmed = producer.sent.find(
      (m) => m.msgName === ILPPaymentConfirmedEvent.name
    ) as ILPPaymentConfirmedEvent;
    assert.ok(confirmed);
    assert.equal(confirmed.payload.paymentId, 'pay-1');
    assert.equal(
      producer.sent.filter((m) => m.msgName === ILPPaymentFailedEvent.name)
        .length,
      0
    );
  });

  test('a confirmed payment leaves no shared secret behind in the store', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment, sharedSecret } = await startRemotePayment(
      consumer,
      producer
    );
    const pending = await repo.fetchPacketById(dispatch.payload.packetId);
    assert.equal(pending?.sharedSecret, sharedSecret);

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment
      })
    ]);

    const terminal = await repo.fetchPacketById(dispatch.payload.packetId);
    assert.ok(terminal && terminal.kind === 'PAYMENT');
    assert.equal(terminal.state, 'FULFILLED');
    assert.equal(
      terminal.sharedSecret,
      undefined,
      'a terminal correlation must not keep a live STREAM key at rest'
    );
  });

  test('a STREAM fulfill round-trips destination amount onto ILPPaymentConfirmedEvent', async () => {
    const { producer, consumer } = await startedHandler();
    const { dispatch, fulfillment, sharedSecret, prepareData } =
      await startRemotePayment(consumer, producer);
    producer.sent.length = 0;

    const replyData = encodeStreamFulfillReply({
      sharedSecret: Buffer.from(sharedSecret, 'base64url'),
      prepareData: Buffer.from(prepareData, 'base64'),
      prepareAmount: '95',
      assetCode: 'EUR',
      assetScale: 2
    });
    assert.ok(replyData);

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment,
        data: replyData!.toString('base64')
      })
    ]);

    const confirmed = producer.sent.find(
      (m) => m.msgName === ILPPaymentConfirmedEvent.name
    ) as ILPPaymentConfirmedEvent;
    assert.ok(confirmed);
    assert.equal(confirmed.payload.destinationAmount, '95');
    assert.equal(confirmed.payload.destinationAssetCode, 'EUR');
    assert.equal(confirmed.payload.destinationAssetScale, 2);
  });

  test('a fulfill without STREAM data still confirms the payment', async () => {
    const { producer, consumer } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    producer.sent.length = 0;

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment
      })
    ]);

    const confirmed = producer.sent.find(
      (m) => m.msgName === ILPPaymentConfirmedEvent.name
    ) as ILPPaymentConfirmedEvent;
    assert.ok(confirmed);
    assert.equal(confirmed.payload.destinationAmount, undefined);
    assert.equal(
      producer.sent.filter((m) => m.msgName === ILPPaymentFailedEvent.name)
        .length,
      0
    );
  });

  test('undecryptable fulfill data still confirms the payment', async () => {
    const { producer, consumer } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer
    );
    producer.sent.length = 0;

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment,
        data: Buffer.from('not-stream').toString('base64')
      })
    ]);

    const confirmed = producer.sent.find(
      (m) => m.msgName === ILPPaymentConfirmedEvent.name
    ) as ILPPaymentConfirmedEvent;
    assert.ok(confirmed);
    assert.equal(confirmed.payload.destinationAmount, undefined);
  });

  test('a mismatched outbound fulfill does not confirm the payment', async () => {
    const { producer, consumer } = await startedHandler();
    const { dispatch } = await startRemotePayment(consumer, producer);
    producer.sent.length = 0;

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment: Buffer.alloc(32, 1).toString('base64')
      })
    ]);

    assert.equal(
      producer.sent.filter((m) => m.msgName === ILPPaymentConfirmedEvent.name)
        .length,
      0
    );
    const failed = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(failed);
    assert.equal(failed.payload.reason, 'REJECTED');
  });

  test('a late outbound fulfill does not confirm the payment', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch, fulfillment } = await startRemotePayment(
      consumer,
      producer,
      new Date(Date.now() - 1000).toISOString()
    );
    producer.sent.length = 0;

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment
      })
    ]);

    assert.equal(
      producer.sent.filter((m) => m.msgName === ILPPaymentConfirmedEvent.name)
        .length,
      0
    );
    const failed = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(failed);
    assert.equal(failed.payload.reason, 'EXPIRED');
    // Only this packet fails, and it is kept as late-fulfilled (RZB-4).
    const stored = await repo.fetchPacketById(dispatch.payload.packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'EXPIRED');
    assert.ok(stored.lateFulfilledAt);
    assert.equal(stored.amount, '100');
  });

  test('a late outbound fulfill with a wrong fulfillment expires the packet without recording it', async () => {
    const { producer, consumer, repo } = await startedHandler();
    const { dispatch } = await startRemotePayment(
      consumer,
      producer,
      new Date(Date.now() - 1000).toISOString()
    );

    await consumer.deliver([
      new ProcessFulfillPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        fulfilledAt: new Date().toISOString(),
        fulfillment: Buffer.alloc(32, 1).toString('base64')
      })
    ]);

    const stored = await repo.fetchPacketById(dispatch.payload.packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'EXPIRED');
    assert.equal(stored.lateFulfilledAt, undefined);
  });

  test('StartRemotePaymentCmd passes sharedSecret and STREAM fields on PaymentDispatch', async () => {
    const dispatches: PacketDispatch[] = [];
    const peeringClient: IPeeringClient = {
      async dispatch(input) {
        dispatches.push(input);
      },
      async dispatchReject() {},
      async dispatchFulfill() {}
    };

    const producer = new MockProducer();
    const consumer = new MockConsumer();
    const repo = new InMemoryPeerRepository([PEER]);
    const fake = createFakeResolveStreamCredentials();
    const aggregate = new IlpPeerAggregate(
      repo,
      peeringClient,
      fake.resolveStreamCredentials,
      fake.streamServer,
      fake.serverAddress,
      new ConsoleLogger()
    );
    const handler = new IlpCommandHandler(
      consumer,
      producer,
      aggregate,
      new ConsoleLogger()
    );
    await handler.start();

    const { streamServer, credentials } = createRemoteReceiver();
    const sharedSecret = credentials.sharedSecret.toString('base64url');
    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: credentials.ilpAddress,
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-1'
      )
    ]);

    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].type, 'PAYMENT');
    if (dispatches[0].type === 'PAYMENT') {
      assert.equal(dispatches[0].sharedSecret, sharedSecret);
      assert.equal(dispatches[0].paymentId, 'pay-1');
      assert.ok(dispatches[0].executionCondition);
      assert.ok(dispatches[0].data);
      const reply = streamServer.createReply({
        destination: credentials.ilpAddress,
        amount: '100',
        expiresAt: new Date(Date.now() + 30_000),
        executionCondition: Buffer.from(
          dispatches[0].executionCondition,
          'base64'
        ),
        data: Buffer.from(dispatches[0].data, 'base64')
      });
      assert.ok(isIncomingMoney(reply));
    }
  });

  test('a peer reject on a payment yields ILPPaymentFailedEvent with rejectCode', async () => {
    const { producer, consumer } = await startedHandler();
    const sharedSecret = Buffer.alloc(32, 9).toString('base64url');

    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: 'g.peer.bob',
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-1'
      )
    ]);
    const packetId = dispatchedPacketId(producer);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'F06',
        rejectMessage: 'unexpected payment',
        rejectedAt: new Date().toISOString()
      })
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(event, 'expected ILPPaymentFailedEvent');
    assert.equal(event.payload.reason, 'REJECTED');
    assert.equal(event.payload.rejectCode, 'F06');
    assert.equal(event.payload.rejectMessage, 'unexpected payment');
    assert.equal(event.payload.paymentId, 'pay-1');
    assert.equal(event.requestId, 'req-pay-1');
  });

  test('an R00 reject on a payment does not fail it', async () => {
    const { producer, consumer } = await startedHandler();
    const sharedSecret = Buffer.alloc(32, 9).toString('base64url');

    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: 'g.peer.bob',
          amount: '100',
          assetCode: 'USD',
          assetScale: 2,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret
        },
        'req-pay-1'
      )
    ]);
    const packetId = dispatchedPacketId(producer);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'R00',
        rejectMessage: 'no fulfill/reject callback received before expiry',
        rejectedAt: new Date().toISOString()
      })
    ]);

    // A timeout backs off and goes again (RZB-2); the payment's deadline,
    // not one packet's, ends it as expired.
    assert.equal(
      producer.sent.some((m) => m.msgName === ILPPaymentFailedEvent.name),
      false
    );
  });
});

describe('IlpCommandHandler — remote quote sending', () => {
  test('a StartRemoteQuoteCmd with no shared secret fails without poisoning the batch', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new StartRemoteQuoteCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          quoteId: 'quote-missing',
          destinationIlpAddress: 'g.peer.bob',
          sourceAmount: '100',
          sourceAssetCode: 'USD',
          sourceAssetScale: 2,
          sharedSecret: ''
        },
        'req-quote-missing'
      ),
      startQuote()
    ]);

    const failed = producer.sent.find(
      (m) => m.msgName === ILPQuoteFailedEvent.name
    ) as ILPQuoteFailedEvent;
    assert.ok(failed, 'expected ILPQuoteFailedEvent');
    assert.equal(failed.payload.quoteId, 'quote-missing');
    assert.equal(failed.requestId, 'req-quote-missing');

    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    assert.ok(
      dispatch,
      'sibling command in the same batch must still dispatch'
    );
    assert.equal(dispatch.payload.paymentIntentId, 'intent-1');
  });

  test('a StartRemoteQuoteCmd for an unknown peer fails without poisoning the batch', async () => {
    const { producer, consumer } = await startedHandler();

    await consumer.deliver([
      new StartRemoteQuoteCmd(
        {
          peerId: 'peer-missing',
          paymentIntentId: 'intent-1',
          quoteId: 'quote-missing-peer',
          destinationIlpAddress: 'g.peer.bob',
          sourceAmount: '100',
          sourceAssetCode: 'USD',
          sourceAssetScale: 2,
          sharedSecret: TEST_QUOTE_SECRET
        },
        'req-quote-unknown-peer'
      ),
      startQuote()
    ]);

    const failed = producer.sent.find(
      (m) => m.msgName === ILPQuoteFailedEvent.name
    ) as ILPQuoteFailedEvent;
    assert.ok(failed, 'expected ILPQuoteFailedEvent');
    assert.equal(failed.payload.quoteId, 'quote-missing-peer');
    assert.equal(failed.payload.peerId, 'peer-missing');
    assert.equal(failed.requestId, 'req-quote-unknown-peer');

    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    assert.ok(
      dispatch,
      'sibling command in the same batch must still dispatch'
    );
    assert.equal(dispatch.payload.paymentIntentId, 'intent-1');
  });

  test('starting a remote quote dispatches a probe to the connector', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);

    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    assert.ok(dispatch);
    assert.equal(dispatch.msgTopic, 'ilp-connector-commands');
    assert.equal(dispatch.msgKey, 'peer-1');
    assert.equal(dispatch.payload.paymentIntentId, 'intent-1');
    assert.equal(dispatch.payload.amount, '100');
    assert.ok(dispatch.payload.executionCondition.length > 0);
    assert.ok(dispatch.payload.data, 'expected STREAM quote probe data');
    assert.ok(dispatch.payload.expiresAt);
  });

  test('a peer reject carrying STREAM prepareAmount yields a ILPQuoteReceivedEvent', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    const packetId = dispatch.payload.packetId;
    const replyData = encodeStreamQuoteReply({
      sharedSecret: Buffer.from(TEST_QUOTE_SECRET, 'base64url'),
      prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
      prepareAmount: '95'
    });
    assert.ok(replyData);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'F99',
        rejectMessage: 'quote response',
        rejectedAt: new Date().toISOString(),
        data: replyData!.toString('base64')
      })
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPQuoteReceivedEvent.name
    ) as ILPQuoteReceivedEvent;
    assert.ok(event, 'expected a ILPQuoteReceivedEvent');
    assert.equal(event.msgTopic, 'ilp-domain-events');
    assert.equal(event.payload.quoteId, 'quote-1');
    assert.equal(event.payload.destinationAmount, '95');
    assert.equal(event.requestId, 'req-1');
  });

  test('a resolved quote leaves no shared secret behind in the store', async () => {
    const { producer, consumer, repo } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    const packetId = dispatch.payload.packetId;

    const pending = await repo.fetchPacketById(packetId);
    assert.ok(pending && pending.kind === 'QUOTE');
    assert.equal(pending.sharedSecret, TEST_QUOTE_SECRET);

    const replyData = encodeStreamQuoteReply({
      sharedSecret: Buffer.from(TEST_QUOTE_SECRET, 'base64url'),
      prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
      prepareAmount: '95'
    });
    assert.ok(replyData);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'F99',
        rejectMessage: 'quote response',
        rejectedAt: new Date().toISOString(),
        data: replyData!.toString('base64')
      })
    ]);

    // The reply still decoded, so the secret was read before being dropped.
    const received = producer.sent.find(
      (m) => m.msgName === ILPQuoteReceivedEvent.name
    ) as ILPQuoteReceivedEvent;
    assert.equal(received.payload.destinationAmount, '95');

    const terminal = await repo.fetchPacketById(packetId);
    assert.ok(terminal && terminal.kind === 'QUOTE');
    assert.equal(terminal.state, 'REJECTED');
    assert.equal(
      terminal.sharedSecret,
      undefined,
      'a terminal correlation must not keep a live STREAM key at rest'
    );
  });

  test('a transient reject is not a rate, however well it decrypts', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const dispatch = producer.sent.find(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd;
    const replyData = encodeStreamQuoteReply({
      sharedSecret: Buffer.from(TEST_QUOTE_SECRET, 'base64url'),
      prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
      prepareAmount: '95'
    });
    assert.ok(replyData);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId: dispatch.payload.packetId,
        rejectCode: 'T04',
        rejectMessage: 'insufficient liquidity',
        rejectedAt: new Date().toISOString(),
        data: replyData!.toString('base64')
      })
    ]);

    assert.equal(
      producer.sent.filter((m) => m.msgName === ILPQuoteReceivedEvent.name)
        .length,
      0,
      'a T-class reject means "ask again", not "here is the rate"'
    );
    assert.ok(
      producer.sent.find((m) => m.msgName === ILPQuoteFailedEvent.name)
    );
  });

  test('a receiver that closes the connection has not quoted us', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const packetId = dispatchedPacketId(producer);

    const closed = new Packet(1, IlpPacketType.Reject, '95', [
      new ConnectionCloseFrame(ErrorCode.ApplicationError, 'no thanks')
    ]);
    const replyData = encryptStreamData(
      hmacSha256(
        Buffer.from(TEST_QUOTE_SECRET, 'base64url'),
        ENCRYPTION_KEY_STRING
      ),
      closed._serialize()
    );

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'F99',
        rejectMessage: 'application error',
        rejectedAt: new Date().toISOString(),
        data: replyData.toString('base64')
      })
    ]);

    // F99 plus a readable amount, but the ConnectionClose makes it a refusal.
    assert.equal(
      producer.sent.filter((m) => m.msgName === ILPQuoteReceivedEvent.name)
        .length,
      0
    );
    assert.ok(
      producer.sent.find((m) => m.msgName === ILPQuoteFailedEvent.name)
    );
  });

  test('a peer reject without amounts yields a ILPQuoteFailedEvent', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const packetId = dispatchedPacketId(producer);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'F02',
        rejectMessage: 'unreachable',
        rejectedAt: new Date().toISOString()
      })
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPQuoteFailedEvent.name
    ) as ILPQuoteFailedEvent;
    assert.ok(event, 'expected a ILPQuoteFailedEvent');
    assert.equal(event.payload.rejectCode, 'F02');
    assert.equal(event.isErrorEvent, true);
    assert.equal(event.requestId, 'req-1');
  });

  test('an R00 reject on a quote marks ILPQuoteFailedEvent as expired', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const packetId = dispatchedPacketId(producer);

    await consumer.deliver([
      new ProcessRejectPacketCmd({
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        packetId,
        rejectCode: 'R00',
        rejectMessage: 'timed out',
        rejectedAt: new Date().toISOString()
      })
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPQuoteFailedEvent.name
    ) as ILPQuoteFailedEvent;
    assert.ok(event, 'expected a ILPQuoteFailedEvent');
    assert.equal(event.payload.rejectCode, 'R00');
    assert.equal(event.payload.expired, true);
  });

  test('an expiry with no response yields a ILPQuoteFailedEvent (timeout)', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const packetId = dispatchedPacketId(producer);

    await consumer.deliver([
      new ExpirePacketCmd({
        peerId: 'peer-1',
        packetId,
        expiredAt: new Date().toISOString()
      })
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === ILPQuoteFailedEvent.name
    ) as ILPQuoteFailedEvent;
    assert.ok(event, 'expected a ILPQuoteFailedEvent');
    assert.equal(event.payload.expired, true);
    assert.equal(event.requestId, 'req-1');
  });
});

// RZB-2: a peer that limits packet size refuses a probe with F08, and the
// sender probes again at the amount the F08 names.
function amountTooLargeData(received: bigint, maximum: bigint): string {
  const data = Buffer.alloc(16);
  data.writeBigUInt64BE(received, 0);
  data.writeBigUInt64BE(maximum, 8);
  return data.toString('base64');
}

function probeDispatches(producer: MockProducer): DispatchPreparePacketCmd[] {
  return producer.sent.filter(
    (m) => m.msgName === DispatchPreparePacketCmd.name
  ) as DispatchPreparePacketCmd[];
}

function rejectWithF08(
  packetId: string,
  data: string | undefined
): ProcessRejectPacketCmd {
  return new ProcessRejectPacketCmd({
    peerId: 'peer-1',
    paymentIntentId: 'intent-1',
    packetId,
    rejectCode: 'F08',
    rejectMessage: 'packet too large',
    rejectedAt: new Date().toISOString(),
    data
  });
}

function answerProbe(
  dispatch: DispatchPreparePacketCmd,
  prepareAmount: string
): ProcessRejectPacketCmd {
  const replyData = encodeStreamQuoteReply({
    sharedSecret: Buffer.from(TEST_QUOTE_SECRET, 'base64url'),
    prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
    prepareAmount
  });
  assert.ok(replyData);
  return new ProcessRejectPacketCmd({
    peerId: 'peer-1',
    paymentIntentId: 'intent-1',
    packetId: dispatch.payload.packetId,
    rejectCode: 'F99',
    rejectMessage: 'quote response',
    rejectedAt: new Date().toISOString(),
    data: replyData!.toString('base64')
  });
}

describe('IlpCommandHandler — a probe refused with F08 (RZB-2)', () => {
  test('is sent again at the amount the F08 names, and the answer carries that amount', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const [first] = probeDispatches(producer);
    assert.equal(first.payload.amount, '100');

    // The peer received 1000 of its units for our 100 and takes at most 100.
    await consumer.deliver([
      rejectWithF08(first.payload.packetId, amountTooLargeData(1000n, 100n))
    ]);

    const dispatches = probeDispatches(producer);
    assert.equal(dispatches.length, 2, 'expected a second probe');
    const second = dispatches[1];
    assert.equal(second.payload.amount, '10');
    assert.equal(second.payload.paymentIntentId, 'intent-1');
    assert.notEqual(second.payload.packetId, first.payload.packetId);
    assert.equal(
      producer.sent.some((m) => m.msgName === ILPQuoteFailedEvent.name),
      false,
      'an F08 with a smaller amount must not fail the quote'
    );

    await consumer.deliver([answerProbe(second, '9')]);
    const received = producer.sent.find(
      (m) => m.msgName === ILPQuoteReceivedEvent.name
    ) as ILPQuoteReceivedEvent;
    assert.ok(received, 'expected a ILPQuoteReceivedEvent');
    assert.equal(received.payload.destinationAmount, '9');
    assert.equal(received.payload.sourceAmount, '10');
    assert.equal(received.requestId, 'req-1');
  });

  test('a probe answered at once carries its own amount', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([startQuote()]);
    await consumer.deliver([answerProbe(probeDispatches(producer)[0], '95')]);
    const received = producer.sent.find(
      (m) => m.msgName === ILPQuoteReceivedEvent.name
    ) as ILPQuoteReceivedEvent;
    assert.equal(received.payload.sourceAmount, '100');
  });

  test('the retry keeps the STREAM secret, and the old probe keeps none', async () => {
    const { producer, consumer, repo } = await startedHandler();
    await consumer.deliver([startQuote()]);
    const [first] = probeDispatches(producer);
    await consumer.deliver([
      rejectWithF08(first.payload.packetId, amountTooLargeData(100n, 10n))
    ]);
    const second = probeDispatches(producer)[1];

    const old = await repo.fetchPacketById(first.payload.packetId);
    assert.equal(old?.state, 'REJECTED');
    assert.equal(old?.sharedSecret, undefined);
    const pending = await repo.fetchPacketById(second.payload.packetId);
    assert.equal(pending?.state, 'PENDING');
    assert.equal(pending?.sharedSecret, TEST_QUOTE_SECRET);
    assert.equal(pending?.kind === 'QUOTE' && pending.quoteId, 'quote-1');
    assert.equal(pending?.requestId, 'req-1');
  });

  for (const [name, data] of [
    ['without data', undefined],
    ['with data too short to read', Buffer.alloc(8).toString('base64')],
    ['naming no smaller amount', amountTooLargeData(100n, 100n)],
    ['naming nothing at all', amountTooLargeData(0n, 0n)],
    ['naming an amount that rounds to zero', amountTooLargeData(1000n, 1n)]
  ] as const) {
    test(`fails the quote when the F08 comes ${name}`, async () => {
      const { producer, consumer } = await startedHandler();
      await consumer.deliver([startQuote()]);
      await consumer.deliver([
        rejectWithF08(dispatchedPacketId(producer), data)
      ]);

      assert.equal(probeDispatches(producer).length, 1, 'no second probe');
      const failed = producer.sent.find(
        (m) => m.msgName === ILPQuoteFailedEvent.name
      ) as ILPQuoteFailedEvent;
      assert.ok(failed, 'expected a ILPQuoteFailedEvent');
      assert.equal(failed.payload.rejectCode, 'F08');
    });
  }

  test('gives up after three probes sent again', async () => {
    const { producer, consumer } = await startedHandler();
    await consumer.deliver([
      new StartRemoteQuoteCmd(
        { ...startQuote().payload, sourceAmount: '1000000' },
        'req-1'
      )
    ]);
    for (let i = 0; i < 4; i++) {
      const latest = probeDispatches(producer).at(-1)!;
      await consumer.deliver([
        rejectWithF08(latest.payload.packetId, amountTooLargeData(10n, 5n))
      ]);
    }

    const amounts = probeDispatches(producer).map((d) => d.payload.amount);
    assert.deepEqual(amounts, ['1000000', '500000', '250000', '125000']);
    const failed = producer.sent.filter(
      (m) => m.msgName === ILPQuoteFailedEvent.name
    ) as ILPQuoteFailedEvent[];
    assert.equal(failed.length, 1);
    assert.equal(failed[0].payload.rejectCode, 'F08');
  });
});

// RZB-2: a payment goes as one packet unless a packet is refused with F08.
// Then it goes as packets no larger than the F08 named, one at a time, with
// one set of STREAM credentials and a sequence that goes up.
describe('IlpCommandHandler — a payment sent as several packets (RZB-2)', () => {
  // These check how packets are sized and how a command delivered again is
  // handled, one packet at a time. Several in flight are tested below.
  async function startPayment(
    options: {
      amount?: string;
      minDestinationAmount?: string;
      expiresAt?: Date;
    } = {}
  ) {
    const handler = await startedHandler({ maxPacketsInFlight: 1 });
    const receiver = createRemoteReceiver();
    await handler.consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: receiver.credentials.ilpAddress,
          amount: options.amount ?? '35',
          assetCode: 'USD',
          assetScale: 9,
          expiresAt: (
            options.expiresAt ?? new Date(Date.now() + 30_000)
          ).toISOString(),
          sharedSecret: receiver.credentials.sharedSecret.toString('base64url'),
          minDestinationAmount: options.minDestinationAmount
        },
        'req-pay-1'
      )
    ]);
    return { ...handler, ...receiver };
  }

  type Started = Awaited<ReturnType<typeof startPayment>>;

  function packets(started: Started): DispatchPreparePacketCmd[] {
    return started.producer.sent.filter(
      (m) => m.msgName === DispatchPreparePacketCmd.name
    ) as DispatchPreparePacketCmd[];
  }

  function latest(started: Started): DispatchPreparePacketCmd {
    const all = packets(started);
    assert.ok(all.length > 0, 'expected a packet');
    return all[all.length - 1];
  }

  // What the packet's STREAM data says, read as the receiver would.
  function streamOf(started: Started, dispatch: DispatchPreparePacketCmd) {
    const key = hmacSha256(
      started.credentials.sharedSecret,
      ENCRYPTION_KEY_STRING
    );
    const packet = Packet._deserializeUnencrypted(
      decryptStreamData(
        key,
        Buffer.from(dispatch.payload.data as string, 'base64')
      )
    );
    return {
      sequence: packet.sequence.toString(),
      minimum: packet.prepareAmount.toString()
    };
  }

  // The receiver takes the packet, and says what it got.
  async function fulfill(started: Started, dispatch: DispatchPreparePacketCmd) {
    const cmd = fulfillOf(started, dispatch);
    await started.consumer.deliver([cmd]);
    return cmd;
  }

  function fulfillOf(started: Started, dispatch: DispatchPreparePacketCmd) {
    const reply = createReplyForDispatch(
      started.streamServer,
      started.credentials.ilpAddress,
      dispatch
    );
    assert.ok(isIncomingMoney(reply), 'the receiver should take the packet');
    const replyData = encodeStreamFulfillReply({
      sharedSecret: started.credentials.sharedSecret,
      prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
      prepareAmount: dispatch.payload.amount,
      assetCode: 'USD',
      assetScale: 9
    });
    return new ProcessFulfillPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId: dispatch.payload.packetId,
      fulfilledAt: new Date().toISOString(),
      fulfillment: reply.accept().fulfillment.toString('base64'),
      data: replyData?.toString('base64')
    });
  }

  async function reject(
    started: Started,
    dispatch: DispatchPreparePacketCmd,
    rejectCode: string,
    data?: string
  ) {
    const cmd = rejectOf(dispatch, rejectCode, data);
    await started.consumer.deliver([cmd]);
    return cmd;
  }

  function rejectOf(
    dispatch: DispatchPreparePacketCmd,
    rejectCode: string,
    data?: string
  ) {
    return new ProcessRejectPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId: dispatch.payload.packetId,
      rejectCode,
      rejectMessage: 'refused',
      rejectedAt: new Date().toISOString(),
      data
    });
  }

  // The next packet dispatch fails, as a Kafka send can: the command throws,
  // and Kafka delivers it again.
  function failNextDispatch(started: Started) {
    const send = started.producer.send.bind(started.producer);
    let failed = false;
    started.producer.send = async (message) => {
      const all = Array.isArray(message) ? message : [message];
      if (
        !failed &&
        all.some((m) => m.msgName === DispatchPreparePacketCmd.name)
      ) {
        failed = true;
        throw new Error('dispatch failed');
      }
      return send(message);
    };
  }

  // Sends the rest of the payment, packet by packet, and says how it ended.
  // The send timer's wake-up once the packets in flight are lost: a packet
  // whose dispatch failed isn't sent again until then (RZB-2).
  async function wakeOnceLost(started: Started) {
    const send = await started.repo.fetchPaymentSend('pay-1');
    const lostAt = Math.max(
      ...(send?.inFlight ?? []).map((p) => packetExpiry(send!, p).getTime())
    );
    const wake = () =>
      started.consumer.deliver([
        new WakePaymentSendCmd(
          { peerId: 'peer-1', paymentIntentId: 'intent-1', paymentId: 'pay-1' },
          'req-wake'
        )
      ]);
    // Lost, it counts as a timeout and backs off; then it goes again.
    mock.timers.enable({
      apis: ['Date'],
      now: lostAt + LOST_PACKET_GRACE_MS + 1
    });
    try {
      await wake();
      mock.timers.tick(RETRY_BACKOFF_BASE_MS + 1);
      await wake();
    } finally {
      mock.timers.reset();
    }
  }

  async function sendTheRest(started: Started) {
    while (!outcome(started)) await fulfill(started, latest(started));
    return outcome(started)!;
  }

  function outcome(started: Started) {
    const ended = started.producer.sent.filter(
      (m) =>
        m.msgName === ILPPaymentConfirmedEvent.name ||
        m.msgName === ILPPaymentFailedEvent.name
    );
    assert.ok(ended.length <= 1, 'a payment ends once');
    return ended[0] as
      | ILPPaymentConfirmedEvent
      | ILPPaymentFailedEvent
      | undefined;
  }

  test('without an F08 a payment goes as one packet, as between Rhyzas', async () => {
    const started = await startPayment();
    assert.equal(latest(started).payload.amount, '35');
    await fulfill(started, latest(started));

    assert.equal(packets(started).length, 1);
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '35');
    assert.equal(confirmed.requestId, 'req-pay-1');
  });

  test('after an F08 it goes as packets no larger than the F08 named, until all is sent', async () => {
    const started = await startPayment();
    // The peer got 35 of its units for our 35 and takes at most 10.
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    assert.equal(outcome(started), undefined, 'an F08 does not end it');

    const amounts: string[] = [];
    while (!outcome(started)) {
      const packet = latest(started);
      amounts.push(packet.payload.amount);
      await fulfill(started, packet);
    }

    assert.deepEqual(amounts, ['10', '10', '10', '5']);
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.paymentId, 'pay-1');
    assert.equal(confirmed.payload.destinationAmount, '35');
    assert.equal(confirmed.payload.destinationAssetScale, 9);
  });

  test('every packet goes to the same address, with the sequence going up', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 20n));
    await fulfill(started, latest(started));

    const all = packets(started);
    assert.equal(all.length, 3);
    assert.deepEqual(
      all.map((d) => d.payload.destinationIlpAddress),
      Array(3).fill(started.credentials.ilpAddress)
    );
    assert.deepEqual(
      all.map((d) => streamOf(started, d).sequence),
      ['1', '2', '3']
    );
    assert.equal(new Set(all.map((d) => d.payload.packetId)).size, 3);
  });

  test("each packet asks for its share of the quote's receive amount", async () => {
    const started = await startPayment({
      amount: '30',
      minDestinationAmount: '300'
    });
    await reject(started, latest(started), 'F08', amountTooLargeData(30n, 20n));
    const second = latest(started);
    assert.equal(second.payload.amount, '20');
    assert.equal(streamOf(started, second).minimum, '200');
  });

  test('a later F08 makes the packets smaller still, never larger', async () => {
    const started = await startPayment({ amount: '100' });
    await reject(
      started,
      latest(started),
      'F08',
      amountTooLargeData(100n, 40n)
    );
    assert.equal(latest(started).payload.amount, '40');
    await reject(started, latest(started), 'F08', amountTooLargeData(40n, 25n));
    assert.equal(latest(started).payload.amount, '25');
    await fulfill(started, latest(started));
    assert.equal(latest(started).payload.amount, '25');
  });

  test('F08s in a row end the payment after three resends, with what was sent', async () => {
    const started = await startPayment({ amount: '100' });
    await reject(
      started,
      latest(started),
      'F08',
      amountTooLargeData(100n, 50n)
    );
    await fulfill(started, latest(started));
    // A peer that keeps naming a little less.
    for (const max of [45n, 40n, 35n, 30n]) {
      const packet = latest(started);
      await reject(
        started,
        packet,
        'F08',
        amountTooLargeData(BigInt(packet.payload.amount), max)
      );
    }

    assert.deepEqual(
      packets(started).map((d) => d.payload.amount),
      ['100', '50', '50', '45', '40', '35']
    );
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.rejectCode, 'F08');
    assert.equal(failed.payload.sentAmount, '50');
  });

  test('a fulfilled packet starts the count of F08 resends again', async () => {
    const started = await startPayment({ amount: '100' });
    for (const max of [50n, 40n, 30n]) {
      const packet = latest(started);
      await reject(
        started,
        packet,
        'F08',
        amountTooLargeData(BigInt(packet.payload.amount), max)
      );
    }
    await fulfill(started, latest(started));
    const packet = latest(started);
    await reject(
      started,
      packet,
      'F08',
      amountTooLargeData(BigInt(packet.payload.amount), 20n)
    );

    assert.equal(outcome(started), undefined, 'still sending');
    assert.equal(latest(started).payload.amount, '20');
  });

  test('a packet that fails ends the payment with what was sent', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    await fulfill(started, latest(started));
    await fulfill(started, latest(started));
    await reject(started, latest(started), 'F02');

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, '20');
    assert.equal(failed.payload.rejectCode, 'F02');
    assert.equal(failed.payload.reason, 'REJECTED');
    assert.equal(packets(started).length, 4, 'no packet after the failure');
  });

  test('an R00 is a timeout: the payment backs off, and nothing ends', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    await fulfill(started, latest(started));
    const before = packets(started).length;
    await reject(started, latest(started), 'R00');

    assert.equal(outcome(started), undefined);
    assert.equal(packets(started).length, before, 'not before the backoff');
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.sentAmount, '10');
    assert.equal(kept?.failuresInARow, 1);
    assert.ok(kept?.retryAt, 'it backs off');
  });

  // RHY-296: Payments expires the payment a grace period after the deadline
  // it gave ILP, so no packet of the payment may outlive that deadline.
  test('every packet keeps to the deadline Payments gave the payment', async () => {
    const deadline = new Date(Date.now() + 20_000);
    const started = await startPayment({ expiresAt: deadline });
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    await sendTheRest(started);

    const all = packets(started);
    assert.equal(all.length, 5);
    for (const { payload } of all) {
      assert.ok(
        new Date(payload.expiresAt) <= deadline,
        `a packet expires at ${payload.expiresAt}, after ${deadline.toISOString()}`
      );
    }
  });

  // An F08 would send the packet again, smaller. A Fulfill would send the
  // next one, but it comes too late for its own packet, so that packet
  // doesn't count as sent (RZB-4).
  for (const [name, answer] of [
    [
      'an F08',
      (started: Started, packet: DispatchPreparePacketCmd) =>
        reject(started, packet, 'F08', amountTooLargeData(10n, 5n))
    ],
    ['a Fulfill', fulfill]
  ] as const) {
    test(`${name} after that deadline sends no packet, and ends the payment with what it sent`, async (context) => {
      context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const started = await startPayment({
        expiresAt: new Date(Date.now() + 20_000)
      });
      await reject(
        started,
        latest(started),
        'F08',
        amountTooLargeData(35n, 10n)
      );
      await fulfill(started, latest(started));
      const before = packets(started).length;

      context.mock.timers.tick(20_001);
      await answer(started, latest(started));

      assert.equal(packets(started).length, before, 'no packet after it');
      const failed = outcome(started) as ILPPaymentFailedEvent;
      assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
      assert.equal(failed.payload.reason, 'EXPIRED');
      assert.equal(failed.payload.sentAmount, '10');
    });
  }

  test('a payment whose first packet fails has sent nothing', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F02');
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.payload.sentAmount, '0');
  });

  for (const [name, data] of [
    ['without data', undefined],
    ['naming no smaller amount', amountTooLargeData(35n, 35n)]
  ] as const) {
    test(`an F08 ${name} ends the payment`, async () => {
      const started = await startPayment();
      await reject(started, latest(started), 'F08', data);
      const failed = outcome(started) as ILPPaymentFailedEvent;
      assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
      assert.equal(failed.payload.rejectCode, 'F08');
      assert.equal(packets(started).length, 1);
    });
  }

  test('a start delivered again does not begin the payment again', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    await fulfill(started, latest(started));
    const before = packets(started).length;

    await started.consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: started.credentials.ilpAddress,
          amount: '35',
          assetCode: 'USD',
          assetScale: 9,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret: started.credentials.sharedSecret.toString('base64url')
        },
        'req-pay-1'
      )
    ]);

    // Nothing goes again: the connector may have forgotten the packet in
    // flight, so sent again it could reach the peer twice. Nothing is
    // counted twice.
    assert.equal(packets(started).length, before);
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.sentAmount, '10');
  });

  test('a start delivered again after its first dispatch failed sends that packet', async () => {
    const handler = await startedHandler();
    const receiver = createRemoteReceiver();
    const started = { ...handler, ...receiver };
    const start = new StartRemotePaymentCmd(
      {
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        paymentId: 'pay-1',
        destinationIlpAddress: receiver.credentials.ilpAddress,
        amount: '35',
        assetCode: 'USD',
        assetScale: 9,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        sharedSecret: receiver.credentials.sharedSecret.toString('base64url')
      },
      'req-pay-1'
    );
    failNextDispatch(started);
    await assert.rejects(started.consumer.deliver([start]));
    assert.equal(packets(started).length, 0);

    // The start that came again finds the packet saved, but doesn't send it:
    // it can't tell whether the dispatch got through. It goes once lost.
    await started.consumer.deliver([start]);
    const saved = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(packets(started).length, 0);
    assert.equal(saved?.inFlight?.length, 1);
    await wakeOnceLost(started);
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(packets(started).length, 1);
    assert.deepEqual(
      kept?.inFlight?.map((p) => p.packetId),
      [latest(started).payload.packetId]
    );
    const confirmed = (await sendTheRest(started)) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '35');
  });

  test('a Fulfill delivered again after the next dispatch failed carries the payment on', async () => {
    const started = await startPayment({
      expiresAt: new Date(Date.now() + 600_000)
    });
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    failNextDispatch(started);
    const first = fulfillOf(started, latest(started));
    await assert.rejects(started.consumer.deliver([first]));
    const sentBefore = packets(started).length;

    // The next packet was saved; it goes once lost, not with the Fulfill
    // that came again.
    await started.consumer.deliver([first]);
    assert.equal(packets(started).length, sentBefore);
    await wakeOnceLost(started);
    assert.equal(latest(started).payload.amount, '10');
    const confirmed = (await sendTheRest(started)) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '35');
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.sentAmount, '35', 'the first packet counted once');
  });

  test('a Fulfill delivered again after its count was not saved counts it once', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    // The next packet can't be stored, so nothing of the Fulfill is saved
    // but the packet's own answer.
    const store = started.repo.storePacket.bind(started.repo);
    let failed = false;
    started.repo.storePacket = async (packet) => {
      if (!failed) {
        failed = true;
        throw new Error('store failed');
      }
      return store(packet);
    };
    const first = fulfillOf(started, latest(started));
    await assert.rejects(started.consumer.deliver([first]));

    await started.consumer.deliver([first]);
    const confirmed = (await sendTheRest(started)) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.payload.destinationAmount, '35');
    assert.deepEqual(
      packets(started).map((d) => d.payload.amount),
      ['35', '10', '10', '10', '5']
    );
  });

  test('an F08 delivered again after the smaller packet failed to go sends it once lost', async () => {
    const started = await startPayment({
      expiresAt: new Date(Date.now() + 600_000)
    });
    failNextDispatch(started);
    const f08 = rejectOf(latest(started), 'F08', amountTooLargeData(35n, 10n));
    await assert.rejects(started.consumer.deliver([f08]));

    await started.consumer.deliver([f08]);
    assert.equal(packets(started).length, 1);
    await wakeOnceLost(started);
    assert.equal(packets(started).length, 2);
    assert.equal(latest(started).payload.amount, '10');
    assert.equal(outcome(started), undefined);
  });

  // The confirmation may never have left (RHY-287), and Payments accepts a
  // repeat.
  test('the last Fulfill delivered again after the payment completed confirms it again', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 20n));
    await fulfill(started, latest(started));
    const last = await fulfill(started, latest(started));
    const count = packets(started).length;
    assert.equal(outcome(started)?.msgName, ILPPaymentConfirmedEvent.name);
    started.producer.sent.length = 0;

    await started.consumer.deliver([last]);
    const again = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(again.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(again.payload.paymentId, 'pay-1');
    assert.equal(count, 3);
    assert.equal(packets(started).length, 0, 'no packet goes again');
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.state, 'COMPLETED');
    assert.equal(kept?.sentAmount, '35');
  });

  test('a Fulfill delivered again while the payment is sending does not confirm it', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    const first = await fulfill(started, latest(started));

    await started.consumer.deliver([first]);
    assert.equal(outcome(started), undefined);
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.state, 'SENDING');
    assert.equal(kept?.sentAmount, '10');
  });

  test('an answer delivered again after the payment failed partly paid reports the same failure', async () => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    const first = await fulfill(started, latest(started));
    const last = await reject(started, latest(started), 'F02');
    const failed = outcome(started);
    assert.ok(failed);
    started.producer.sent.length = 0;

    for (const answer of [first, last]) {
      await started.consumer.deliver([answer]);
      assert.equal(packets(started).length, 0, 'no packet goes again');
      assert.deepEqual(outcome(started)?.payload, failed.payload);
      started.producer.sent.length = 0;
    }
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.state, 'FAILED');
    assert.equal(kept?.sentAmount, '10');
  });

  // The next packet is stored but never leaves, and the payment's deadline
  // passes before the Fulfill comes again.
  test('what was sent is reported when ending an expired payment fails at first', async (context) => {
    const started = await startPayment();
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));
    failNextDispatch(started);
    const first = fulfillOf(started, latest(started));
    await assert.rejects(started.consumer.deliver([first]), /dispatch failed/);
    const later = Date.now() + 60_000;
    context.mock.method(Date, 'now', () => later);
    const save = started.repo.savePaymentSend.bind(started.repo);
    started.repo.savePaymentSend = async () => {
      started.repo.savePaymentSend = save;
      throw new Error('database unavailable');
    };
    await assert.rejects(started.consumer.deliver([first]), /database/);
    assert.equal(outcome(started), undefined);

    await started.consumer.deliver([first]);

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.reason, 'EXPIRED');
    assert.equal(failed.payload.sentAmount, '10');
  });

  // A start is keyed by peer and an answer by payment intent, so a start that
  // comes again can be handled at the same time as an answer, and end the
  // payment at its deadline while the answer is being stored.
  describe('a start that ends the payment while an answer is handled', () => {
    function startAgain(started: Started, deadline: number) {
      return new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: started.credentials.ilpAddress,
          amount: '35',
          assetCode: 'USD',
          assetScale: 9,
          expiresAt: new Date(deadline).toISOString(),
          sharedSecret: started.credentials.sharedSecret.toString('base64url')
        },
        'req-pay-1'
      );
    }

    // Delivers a command as Kafka would: one whose save of the send was
    // refused, because another command saved it since it was read, comes
    // again.
    async function deliverUntilSaved(started: Started, cmd: IMessage) {
      try {
        await started.consumer.deliver([cmd]);
      } catch (e) {
        if (!/changed since it was read/.test((e as Error).message)) throw e;
        await started.consumer.deliver([cmd]);
      }
    }

    // 10 of 35 are sent, and a second packet of 10 is in flight. The start
    // comes again past the deadline, before or after the answer's packet is
    // stored. The answer's save of the send is then refused, and it comes
    // again.
    async function raceWithStart(
      context: TestContext,
      order: 'before' | 'after',
      answer: (
        started: Started,
        second: DispatchPreparePacketCmd,
        passDeadline: () => void
      ) => IMessage
    ) {
      const started = await startPayment();
      await reject(
        started,
        latest(started),
        'F08',
        amountTooLargeData(35n, 10n)
      );
      await fulfill(started, latest(started));
      const second = latest(started);
      const later = Date.now() + 60_000;
      // Once: mocked twice, Date.now isn't restored after the test.
      let passed = false;
      const passDeadline = () => {
        if (passed) return;
        passed = true;
        context.mock.method(Date, 'now', () => later);
      };
      const cmd = answer(started, second, passDeadline);
      const start = startAgain(started, later);
      const update = started.repo.updatePacket.bind(started.repo);
      started.repo.updatePacket = async (packet) => {
        started.repo.updatePacket = update;
        if (order === 'after') await update(packet);
        passDeadline();
        await started.consumer.deliver([start]);
        if (order === 'before') await update(packet);
      };
      started.producer.sent.length = 0;

      await deliverUntilSaved(started, cmd);

      const events = started.producer.sent as ILPPaymentFailedEvent[];
      assert.ok(events.length > 0);
      for (const event of events) {
        assert.equal(event.msgName, ILPPaymentFailedEvent.name);
        assert.equal(event.payload.sentAmount, '10');
      }
      return { started, second };
    }

    for (const order of ['before', 'after'] as const) {
      test(`reports what was sent, ${order} a late Fulfill is stored`, async (context) => {
        const { started } = await raceWithStart(
          context,
          order,
          (started, second, passDeadline) => {
            const cmd = fulfillOf(started, second);
            passDeadline();
            return cmd;
          }
        );
        // Kept on the packet as late instead.
        assert.deepEqual(started.loggedErrors(), []);
      });

      test(`reports what was sent, ${order} an R00 is stored`, async (context) => {
        const { started } = await raceWithStart(
          context,
          order,
          (_started, second) => rejectOf(second, 'R00')
        );
        assert.deepEqual(started.loggedErrors(), []);
      });
    }

    function assertUncountedFulfillLogged(
      started: Started,
      packet: DispatchPreparePacketCmd
    ) {
      const errors = started.loggedErrors();
      assert.equal(errors.length, 1);
      const [details, message] = errors[0];
      assert.deepEqual(details, {
        packetId: packet.payload.packetId,
        paymentId: 'pay-1',
        paymentIntentId: 'intent-1',
        peerId: 'peer-1',
        amount: '10'
      });
      assert.match(String(message), /needs reconciliation/);
    }

    test('does not let a Fulfill in time confirm the whole payment, and logs it', async (context) => {
      const { started, second } = await raceWithStart(
        context,
        'before',
        fulfillOf
      );
      assertUncountedFulfillLogged(started, second);
    });

    // The start runs between the Fulfill's reads of the packet and the send,
    // so the Fulfill finds its packet unanswered and the payment failed.
    async function endBetweenReads(context: TestContext, fulfillment?: string) {
      const started = await startPayment();
      const packet = latest(started);
      const cmd = fulfillOf(started, packet);
      if (fulfillment) cmd.payload.fulfillment = fulfillment;
      const later = Date.now() + 60_000;
      const fetch = started.repo.fetchPaymentSend.bind(started.repo);
      started.repo.fetchPaymentSend = async (paymentId) => {
        started.repo.fetchPaymentSend = fetch;
        context.mock.method(Date, 'now', () => later);
        await started.consumer.deliver([startAgain(started, later)]);
        return fetch(paymentId);
      };
      await started.consumer.deliver([cmd]);
      return started.repo.fetchPacketById(packet.payload.packetId);
    }

    test('keeps a Fulfill that finds the payment ended at its deadline as late', async (context) => {
      const stored = await endBetweenReads(context);
      assert.ok(stored?.kind === 'PAYMENT');
      assert.equal(stored.state, 'EXPIRED');
      assert.ok(stored.lateFulfilledAt, 'listed for reconciliation');
    });

    test('does not keep a wrong Fulfill that finds the payment ended', async (context) => {
      const stored = await endBetweenReads(
        context,
        Buffer.alloc(32, 7).toString('base64')
      );
      assert.ok(stored?.kind === 'PAYMENT');
      assert.notEqual(stored.state, 'FULFILLED');
      assert.equal(stored.lateFulfilledAt, undefined);
    });

    // The Fulfill is stored in time, then reading the send fails, and the
    // start ends the payment before the Fulfill comes again.
    test('logs a stored Fulfill that was not counted when it comes again', async (context) => {
      const started = await startPayment();
      await reject(
        started,
        latest(started),
        'F08',
        amountTooLargeData(35n, 10n)
      );
      await fulfill(started, latest(started));
      const second = latest(started);
      const cmd = fulfillOf(started, second);
      const fetch = started.repo.fetchPaymentSend.bind(started.repo);
      const update = started.repo.updatePacket.bind(started.repo);
      const later = Date.now() + 60_000;
      const start = startAgain(started, later);
      const read = started.repo.fetchPacketById.bind(started.repo);
      started.repo.updatePacket = async (packet) => {
        started.repo.updatePacket = update;
        // The start read the packet before it was stored as fulfilled.
        const unanswered = await read(packet.packetId);
        context.mock.method(Date, 'now', () => later);
        started.repo.fetchPacketById = async () => {
          started.repo.fetchPacketById = read;
          return unanswered;
        };
        await started.consumer.deliver([start]);
        await update(packet);
        started.repo.fetchPaymentSend = async () => {
          started.repo.fetchPaymentSend = fetch;
          throw new Error('database unavailable');
        };
      };
      // The Fulfill's save of the send is refused, since the start saved it
      // since; the Fulfill comes again, and then reading the send fails.
      await assert.rejects(
        started.consumer.deliver([cmd]),
        /changed since it was read/
      );
      await assert.rejects(started.consumer.deliver([cmd]), /database/);
      assert.deepEqual(started.loggedErrors(), []);

      await started.consumer.deliver([cmd]);

      assertUncountedFulfillLogged(started, second);
    });

    test('logs nothing for a counted Fulfill that comes again after the payment failed', async () => {
      const started = await startPayment();
      await reject(
        started,
        latest(started),
        'F08',
        amountTooLargeData(35n, 10n)
      );
      const counted = fulfillOf(started, latest(started));
      await started.consumer.deliver([counted]);
      await reject(started, latest(started), 'F02');

      await started.consumer.deliver([counted]);

      assert.deepEqual(started.loggedErrors(), []);
    });

    // As another machine's clock could have it.
    test('logs a Fulfill in time that finds the payment already failed', async () => {
      const started = await startPayment();
      await reject(
        started,
        latest(started),
        'F08',
        amountTooLargeData(35n, 10n)
      );
      const packet = latest(started);
      const send = await started.repo.fetchPaymentSend('pay-1');
      assert.ok(send);
      await started.repo.savePaymentSend({
        ...send,
        state: 'FAILED',
        failure: { failedAt: new Date().toISOString(), reason: 'EXPIRED' }
      });

      await fulfill(started, packet);

      assertUncountedFulfillLogged(started, packet);
    });
  });

  // Mongo used to keep a field left out as null.
  test('a payment stored with a null minimum goes on', async () => {
    const started = await startPayment();
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.ok(send);
    await started.repo.savePaymentSend({
      ...send,
      minDestinationAmount: null as unknown as undefined
    });

    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 10n));

    assert.equal(latest(started).payload.amount, '10');
    assert.equal(streamOf(started, latest(started)).minimum, '10');
  });

  test('the send drops its STREAM secret when it ends', async () => {
    const started = await startPayment();
    const sending = await started.repo.fetchPaymentSend('pay-1');
    assert.ok(sending?.sharedSecret);
    await fulfill(started, latest(started));
    const ended = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(ended?.state, 'COMPLETED');
    assert.equal(ended?.sharedSecret, undefined);
    assert.equal(ended?.sentAmount, '35');
  });

  // As if the packet had left before this version: it has no send.
  function withoutSends(started: Started) {
    started.repo.fetchPaymentSend = async () => undefined;
  }

  test('a packet sent before sends were kept fails its payment as before', async () => {
    const started = await startPayment();
    const packet = latest(started);
    withoutSends(started);
    await reject(started, packet, 'F08', amountTooLargeData(35n, 10n));

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, undefined);
    assert.equal(packets(started).length, 1);
  });

  test('a repeated answer to a packet sent before sends were kept does not throw', async () => {
    const fulfilled = await startPayment();
    withoutSends(fulfilled);
    const fulfillment = await fulfill(fulfilled, latest(fulfilled));
    const r00 = rejectOf(latest(fulfilled), 'R00');
    fulfilled.producer.sent.length = 0;
    await fulfilled.consumer.deliver([r00]);
    assert.deepEqual(fulfilled.producer.sent, []);
    await fulfilled.consumer.deliver([fulfillment]);
    assert.equal(outcome(fulfilled)?.msgName, ILPPaymentConfirmedEvent.name);

    const rejected = await startPayment();
    withoutSends(rejected);
    const rejection = await reject(rejected, latest(rejected), 'F02');
    await rejected.consumer.deliver([rejection]);
    assert.equal(outcome(rejected)?.msgName, ILPPaymentFailedEvent.name);
  });

  test('a packet sent before sends were kept confirms its payment as before', async () => {
    const started = await startPayment();
    const packet = latest(started);
    withoutSends(started);
    await fulfill(started, packet);

    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '35');
    assert.equal(packets(started).length, 1);
  });

  // RZB-2, RZB-3: the receiver's Receive Max. A reply reports the room for
  // the sender's stream in StreamMaxMoney; `arrived` is what the receiver
  // says it got, in its own units.
  function replyWithRoom(
    started: Started,
    dispatch: DispatchPreparePacketCmd,
    room: { arrived: string; receiveMax: string; totalReceived: string },
    encode: typeof encodeStreamFulfillReply
  ): string {
    const data = encode({
      sharedSecret: started.credentials.sharedSecret,
      prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
      prepareAmount: room.arrived,
      assetCode: 'USD',
      assetScale: 9,
      maxMoney: new StreamMaxMoneyFrame(1, room.receiveMax, room.totalReceived)
    });
    assert.ok(data);
    return data.toString('base64');
  }

  async function fulfillWithRoom(
    started: Started,
    dispatch: DispatchPreparePacketCmd,
    room: { arrived: string; receiveMax: string; totalReceived: string }
  ) {
    const cmd = fulfillOf(started, dispatch);
    cmd.payload.data = replyWithRoom(
      started,
      dispatch,
      room,
      encodeStreamFulfillReply
    );
    await started.consumer.deliver([cmd]);
  }

  async function refuseForRoom(
    started: Started,
    dispatch: DispatchPreparePacketCmd,
    room: { arrived: string; receiveMax: string; totalReceived: string }
  ) {
    await reject(
      started,
      dispatch,
      'F99',
      replyWithRoom(started, dispatch, room, encodeStreamQuoteReply)
    );
  }

  test('a packet is sized down to the room the receiver reports', async () => {
    const started = await startPayment({ amount: '100' });
    await reject(
      started,
      latest(started),
      'F08',
      amountTooLargeData(100n, 40n)
    );
    // 40 arrived as 40; the receiver takes 50 in all and has 40, so 10 left.
    await fulfillWithRoom(started, latest(started), {
      arrived: '40',
      receiveMax: '50',
      totalReceived: '40'
    });
    assert.equal(latest(started).payload.amount, '10');
    assert.equal(outcome(started), undefined);
  });

  test('the room is converted at the rate the replies showed, to the most that fits', async () => {
    const started = await startPayment({ amount: '100' });
    await reject(
      started,
      latest(started),
      'F08',
      amountTooLargeData(100n, 10n)
    );
    // 10 arrived as 20, and 7 is left: 3 arrives as 6, 4 would be 8.
    await fulfillWithRoom(started, latest(started), {
      arrived: '20',
      receiveMax: '27',
      totalReceived: '20'
    });
    assert.equal(latest(started).payload.amount, '3');
  });

  test('with no room left the payment ends with what it sent', async () => {
    const started = await startPayment({ amount: '100' });
    await reject(
      started,
      latest(started),
      'F08',
      amountTooLargeData(100n, 40n)
    );
    await fulfillWithRoom(started, latest(started), {
      arrived: '40',
      receiveMax: '40',
      totalReceived: '40'
    });

    assert.equal(
      packets(started).length,
      2,
      'no packet after the room ran out'
    );
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, '40');
  });

  test('a full receiver with a coarser scale ends the payment, instead of taking packets that arrive as nothing', async () => {
    // Scale 9 to scale 2: 10000000 arrives as 1, and anything less as 0,
    // which the receiver takes even with no room.
    const started = await startPayment({
      amount: '50000000',
      minDestinationAmount: '5'
    });
    await reject(
      started,
      latest(started),
      'F08',
      amountTooLargeData(50_000_000n, 20_000_000n)
    );
    await fulfillWithRoom(started, latest(started), {
      arrived: '2',
      receiveMax: '2',
      totalReceived: '2'
    });

    assert.equal(
      packets(started).length,
      2,
      'no packet after the room ran out'
    );
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, '20000000');
  });

  test('a packet resized to a coarser receiver fits at once, although what arrived was rounded down', async () => {
    // Scale 9 to scale 2: 355000000 is 35.5 of the receiver's units, and
    // arrives as 35. The room is 20.
    const started = await startPayment({
      amount: '355000000',
      minDestinationAmount: '35'
    });
    await refuseForRoom(started, latest(started), {
      arrived: '35',
      receiveMax: '20',
      totalReceived: '0'
    });

    const arrives = BigInt(latest(started).payload.amount) / 10_000_000n;
    assert.equal(arrives, 20n);
    assert.equal(outcome(started), undefined);
  });

  test('when the rate falls, the next packet is sized at the new rate', async () => {
    // Scale 9 to scale 2. The first packet arrives at 1 for 10000000, the
    // next at 1% less. 1 of room is left, which 10000000 no longer reaches:
    // it would arrive as 0, again and again.
    const started = await startPayment({
      amount: '500000000',
      minDestinationAmount: '49'
    });
    await refuseForRoom(started, latest(started), {
      arrived: '50',
      receiveMax: '20',
      totalReceived: '0'
    });
    assert.equal(latest(started).payload.amount, '200000000');
    await fulfillWithRoom(started, latest(started), {
      arrived: '19',
      receiveMax: '20',
      totalReceived: '19'
    });

    const arrives =
      (BigInt(latest(started).payload.amount) * 99n) / 1_000_000_000n;
    assert.equal(arrives, 1n);
  });

  test('a packet refused with F99 for less room goes again within it, and the payment carries on', async () => {
    const started = await startPayment({ amount: '35' });
    // Something else took from the incoming payment: 20 is left, not 35.
    await refuseForRoom(started, latest(started), {
      arrived: '35',
      receiveMax: '50',
      totalReceived: '30'
    });
    assert.equal(outcome(started), undefined, 'the refusal does not end it');

    const next = latest(started);
    assert.equal(next.payload.amount, '20');
    assert.equal(streamOf(started, next).sequence, '2');
    await fulfillWithRoom(started, next, {
      arrived: '20',
      receiveMax: '50',
      totalReceived: '50'
    });

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, '20');
    assert.equal(packets(started).length, 2);
  });

  test('a packet refused with F99 and no room at all ends the payment with what it sent', async () => {
    const started = await startPayment({ amount: '35' });
    await refuseForRoom(started, latest(started), {
      arrived: '35',
      receiveMax: '50',
      totalReceived: '50'
    });

    assert.equal(packets(started).length, 1);
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, '0');
  });

  test('that the receiver is full is reported again when the event was lost', async () => {
    const started = await startPayment({ amount: '35' });
    await reject(started, latest(started), 'F08', amountTooLargeData(35n, 20n));
    const cmd = fulfillOf(started, latest(started));
    cmd.payload.data = replyWithRoom(
      started,
      latest(started),
      { arrived: '20', receiveMax: '20', totalReceived: '20' },
      encodeStreamFulfillReply
    );
    const send = started.producer.send.bind(started.producer);
    started.producer.send = async () => {
      started.producer.send = send;
      throw new Error('broker unavailable');
    };
    await assert.rejects(started.consumer.deliver([cmd]), /broker/);
    assert.equal(outcome(started), undefined);

    await started.consumer.deliver([cmd]);

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.sentAmount, '20');
    assert.equal(failed.payload.rejectMessage, 'the receiver has no room left');
    assert.equal(packets(started).length, 2);
  });

  test('an F99 whose packet fit the room it reports still ends the payment', async () => {
    const started = await startPayment({ amount: '35' });
    await refuseForRoom(started, latest(started), {
      arrived: '35',
      receiveMax: '50',
      totalReceived: '0'
    });

    assert.equal(packets(started).length, 1);
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.rejectCode, 'F99');
  });

  test('a receiver whose room keeps falling ends the payment after a few refusals', async () => {
    const started = await startPayment({ amount: '100' });
    // The first packet was sized before any room was known, so its refusal
    // doesn't count; each of the next was sized within the room reported.
    for (const totalReceived of ['10', '20', '30', '40', '45']) {
      const packet = latest(started);
      await refuseForRoom(started, packet, {
        arrived: packet.payload.amount,
        receiveMax: '100',
        totalReceived: String(Number(totalReceived) + 50)
      });
    }

    assert.equal(packets(started).length, 5);
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.rejectCode, 'F99');
  });
});

// ILP stores how a packet, payment or quote ended before it sends the event
// that says so. When that send fails, Kafka delivers the command again, and
// the result has to be reported then, without blocking the commands behind it.
describe('IlpCommandHandler — a result whose event was lost', () => {
  async function startedPayment() {
    const started = await startedHandler();
    const receiver = createRemoteReceiver();
    const start = new StartRemotePaymentCmd(
      {
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        paymentId: 'pay-1',
        destinationIlpAddress: receiver.credentials.ilpAddress,
        amount: '35',
        assetCode: 'USD',
        assetScale: 9,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        sharedSecret: receiver.credentials.sharedSecret.toString('base64url')
      },
      'req-pay-1'
    );
    await started.consumer.deliver([start]);
    const dispatch = probeDispatches(started.producer)[0];
    const reply = createReplyForDispatch(
      receiver.streamServer,
      receiver.credentials.ilpAddress,
      dispatch
    );
    assert.ok(isIncomingMoney(reply));
    started.producer.sent.length = 0;
    return {
      ...started,
      start,
      packetId: dispatch.payload.packetId,
      fulfillment: reply.accept().fulfillment.toString('base64')
    };
  }

  async function startedQuote() {
    const started = await startedHandler();
    await started.consumer.deliver([startQuote()]);
    const dispatch = probeDispatches(started.producer)[0];
    started.producer.sent.length = 0;
    return { ...started, dispatch, packetId: dispatch.payload.packetId };
  }

  function reject(packetId: string, rejectCode: string) {
    return new ProcessRejectPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId,
      rejectCode,
      rejectMessage: `refused with ${rejectCode}`,
      rejectedAt: new Date().toISOString()
    });
  }

  function fulfill(packetId: string, fulfillment: string) {
    return new ProcessFulfillPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId,
      fulfilledAt: new Date().toISOString(),
      fulfillment
    });
  }

  function expire(packetId: string) {
    return new ExpirePacketCmd({
      peerId: 'peer-1',
      packetId,
      expiredAt: new Date().toISOString()
    });
  }

  // Delivers `cmd` with its first send failing, then again as Kafka would.
  async function deliverLosingTheFirstSend(
    { producer, consumer }: Awaited<ReturnType<typeof startedHandler>>,
    cmd: IMessage
  ) {
    const send = producer.send.bind(producer);
    producer.send = async () => {
      producer.send = send;
      throw new Error('broker unavailable');
    };
    await assert.rejects(consumer.deliver([cmd]), /broker unavailable/);
    assert.deepEqual(producer.sent, []);
    await consumer.deliver([cmd]);
  }

  function only<T extends IMessage>(producer: MockProducer, name: string): T {
    assert.deepEqual(
      producer.sent.map((m) => m.msgName),
      [name]
    );
    return producer.sent[0] as T;
  }

  test('a payment refused by the peer is failed when its reject comes again', async () => {
    const started = await startedPayment();
    const cmd = reject(started.packetId, 'F02');

    await deliverLosingTheFirstSend(started, cmd);

    const failed = only<ILPPaymentFailedEvent>(
      started.producer,
      ILPPaymentFailedEvent.name
    );
    assert.equal(failed.requestId, 'req-pay-1');
    assert.deepEqual(failed.payload, {
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      paymentId: 'pay-1',
      failedAt: cmd.payload.rejectedAt,
      reason: 'REJECTED',
      rejectCode: 'F02',
      rejectMessage: 'refused with F02',
      sentAmount: '0'
    });
  });

  // An expiry is a timeout: the payment backs off, so there is no result to
  // lose (RZB-2). One past the deadline is reported as any failure is.
  test('a packet that expired reports nothing: the payment backs off', async () => {
    const started = await startedPayment();

    await started.consumer.deliver([expire(started.packetId)]);

    assert.deepEqual(
      started.producer.sent.filter(
        (m) => m.msgName === ILPPaymentFailedEvent.name
      ),
      []
    );
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.state, 'SENDING');
    assert.ok(send?.retryAt);
  });

  test('a payment ended by a wrong fulfill is failed when that fulfill comes again', async () => {
    const started = await startedPayment();

    await deliverLosingTheFirstSend(
      started,
      fulfill(started.packetId, Buffer.alloc(32, 1).toString('base64'))
    );

    const failed = only<ILPPaymentFailedEvent>(
      started.producer,
      ILPPaymentFailedEvent.name
    );
    assert.equal(failed.payload.reason, 'REJECTED');
  });

  test('a start that comes again for a failed payment reports the failure', async () => {
    const started = await startedPayment();
    await started.consumer.deliver([reject(started.packetId, 'F02')]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([started.start]);

    const failed = only<ILPPaymentFailedEvent>(
      started.producer,
      ILPPaymentFailedEvent.name
    );
    assert.equal(failed.payload.rejectCode, 'F02');
  });

  test('a later answer repeats how the payment ended, not its own reason', async () => {
    const started = await startedPayment();
    await started.consumer.deliver([reject(started.packetId, 'F02')]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([reject(started.packetId, 'R00')]);

    const failed = only<ILPPaymentFailedEvent>(
      started.producer,
      ILPPaymentFailedEvent.name
    );
    assert.equal(failed.payload.reason, 'REJECTED');
    assert.equal(failed.payload.rejectCode, 'F02');
  });

  test('a quote answered by the receiver is reported when its answer comes again', async () => {
    const started = await startedQuote();

    await deliverLosingTheFirstSend(
      started,
      answerProbe(started.dispatch, '92')
    );

    const received = only<ILPQuoteReceivedEvent>(
      started.producer,
      ILPQuoteReceivedEvent.name
    );
    assert.equal(received.requestId, 'req-1');
    assert.equal(received.payload.quoteId, 'quote-1');
    assert.equal(received.payload.destinationAmount, '92');
    assert.equal(received.payload.sourceAmount, '100');
  });

  test('a refused quote is failed when its reject comes again', async () => {
    const started = await startedQuote();

    await deliverLosingTheFirstSend(started, reject(started.packetId, 'F02'));

    const failed = only<ILPQuoteFailedEvent>(
      started.producer,
      ILPQuoteFailedEvent.name
    );
    assert.equal(failed.payload.rejectCode, 'F02');
    assert.equal(failed.payload.expired, false);
  });

  test('an expired quote is failed when the expiry comes again', async () => {
    const started = await startedQuote();

    await deliverLosingTheFirstSend(started, expire(started.packetId));

    const failed = only<ILPQuoteFailedEvent>(
      started.producer,
      ILPQuoteFailedEvent.name
    );
    assert.equal(failed.payload.expired, true);
  });

  test('a probe refused with F08 goes again, smaller, when sending it failed at first', async () => {
    const started = await startedQuote();

    await deliverLosingTheFirstSend(
      started,
      rejectWithF08(started.packetId, amountTooLargeData(100n, 10n))
    );

    const [smaller, ...others] = probeDispatches(started.producer);
    assert.equal(others.length, 0);
    assert.equal(smaller.payload.amount, '10');
    assert.equal(
      eventsOf(started.producer, ILPQuoteFailedEvent.name).length,
      0
    );
  });

  // Storing the refused probe fails once the smaller one has left.
  function failNextRejectedUpdate(repo: InMemoryPeerRepository) {
    const update = repo.updatePacket.bind(repo);
    repo.updatePacket = async (packet) => {
      if (packet.state === 'REJECTED') {
        repo.updatePacket = update;
        throw new Error('database unavailable');
      }
      await update(packet);
    };
  }

  test('an F08 that comes again sends the same smaller probe, not another', async () => {
    const started = await startedQuote();
    const f08 = rejectWithF08(started.packetId, amountTooLargeData(100n, 10n));
    failNextRejectedUpdate(started.repo);
    await assert.rejects(started.consumer.deliver([f08]), /database/);

    await started.consumer.deliver([f08]);

    const [first, second, ...others] = probeDispatches(started.producer);
    assert.equal(others.length, 0);
    // Each send of a probe gets a random condition, which nothing fulfills.
    // The connector drops the second by its packet id.
    assert.deepEqual(
      {
        ...second.payload,
        executionCondition: first.payload.executionCondition
      },
      first.payload
    );
    const refused = await started.repo.fetchPacketById(started.packetId);
    assert.ok(refused?.kind === 'QUOTE');
    assert.equal(refused.state, 'REJECTED');
    assert.equal(refused.nextProbe, undefined);
  });

  test('an F08 that comes again after the smaller probe was answered sends nothing', async () => {
    const started = await startedQuote();
    const f08 = rejectWithF08(started.packetId, amountTooLargeData(100n, 10n));
    failNextRejectedUpdate(started.repo);
    await assert.rejects(started.consumer.deliver([f08]), /database/);
    const [smaller] = probeDispatches(started.producer);
    await started.consumer.deliver([reject(smaller.payload.packetId, 'F02')]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([f08]);

    assert.deepEqual(started.producer.sent, []);
    const refused = await started.repo.fetchPacketById(started.packetId);
    assert.equal(refused?.state, 'REJECTED');
  });

  // It may never have left, so no answer would come to end the quote.
  test('an F08 that comes again after the smaller probe expired fails the quote', async (context) => {
    const started = await startedQuote();
    const f08 = rejectWithF08(started.packetId, amountTooLargeData(100n, 10n));
    failNextRejectedUpdate(started.repo);
    await assert.rejects(started.consumer.deliver([f08]), /database/);
    started.producer.sent.length = 0;
    const later = Date.now() + 60_000;
    context.mock.method(Date, 'now', () => later);

    await started.consumer.deliver([f08]);

    const failed = only<ILPQuoteFailedEvent>(
      started.producer,
      ILPQuoteFailedEvent.name
    );
    assert.equal(failed.payload.expired, true);
  });

  test('an F08 that comes again after the smaller probe left reports nothing', async () => {
    const started = await startedQuote();
    const f08 = rejectWithF08(started.packetId, amountTooLargeData(100n, 10n));
    await started.consumer.deliver([f08]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([f08]);

    assert.deepEqual(started.producer.sent, []);
  });

  test('an expiry after the packet settled does not block the commands behind it', async () => {
    const started = await startedPayment();
    await started.consumer.deliver([
      fulfill(started.packetId, started.fulfillment)
    ]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([expire(started.packetId), startQuote()]);

    only(started.producer, DispatchPreparePacketCmd.name);
    const stored = await started.repo.fetchPacketById(started.packetId);
    assert.equal(stored?.state, 'FULFILLED');
  });

  test('an expiry after a quote was answered keeps the answer', async () => {
    const started = await startedQuote();
    await started.consumer.deliver([answerProbe(started.dispatch, '92')]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([expire(started.packetId)]);

    const received = only<ILPQuoteReceivedEvent>(
      started.producer,
      ILPQuoteReceivedEvent.name
    );
    assert.equal(received.payload.destinationAmount, '92');
  });

  // The packet is stored as fulfilled, and then saving the send fails.
  test('an expiry does not fail a payment whose fulfilled packet is not counted yet', async () => {
    const started = await startedPayment();
    const cmd = fulfill(started.packetId, started.fulfillment);
    const save = started.repo.savePaymentSend.bind(started.repo);
    started.repo.savePaymentSend = async () => {
      started.repo.savePaymentSend = save;
      throw new Error('database unavailable');
    };
    await assert.rejects(started.consumer.deliver([cmd]), /database/);

    await started.consumer.deliver([expire(started.packetId)]);
    assert.deepEqual(started.producer.sent, []);

    await started.consumer.deliver([cmd]);
    only(started.producer, ILPPaymentConfirmedEvent.name);
  });

  test('an expiry for a settled packet that has no send does not block the commands behind it', async () => {
    const started = await startedPayment();
    started.repo.fetchPaymentSend = async () => undefined;
    await started.consumer.deliver([
      fulfill(started.packetId, started.fulfillment)
    ]);
    started.producer.sent.length = 0;

    await started.consumer.deliver([expire(started.packetId), startQuote()]);

    only(started.producer, DispatchPreparePacketCmd.name);
  });

  // A late Fulfill handled at the same time can write the packet back as it
  // read it, still unanswered, after the reject stored the failure.
  test('a lost failure is reported again when the packet reads as unanswered', async () => {
    const started = await startedPayment();
    const before = await started.repo.fetchPacketById(started.packetId);
    assert.ok(before);
    // A final error: an R00 is a timeout, and doesn't end the payment.
    const cmd = reject(started.packetId, 'F02');
    await started.consumer.deliver([cmd]);
    await started.repo.updatePacket(before);
    started.producer.sent.length = 0;

    await started.consumer.deliver([cmd]);

    const failed = only<ILPPaymentFailedEvent>(
      started.producer,
      ILPPaymentFailedEvent.name
    );
    assert.equal(failed.payload.rejectCode, 'F02');
  });

  test("a reject naming a peer's own probe does not block the commands behind it", async () => {
    const started = await startedHandler();
    await started.repo.storePacket({
      kind: 'QUOTE',
      state: 'PENDING',
      packetId: 'inbound-1',
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      quoteId: 'inbound-1',
      requestId: 'req-inbound',
      expiresAt: new Date(Date.now() + 30_000),
      inboundPrepare: {
        destinationIlpAddress: 'g.us.alice',
        amount: '1',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        executionCondition: '',
        data: ''
      }
    });

    await started.consumer.deliver([reject('inbound-1', 'F02'), startQuote()]);

    only(started.producer, DispatchPreparePacketCmd.name);
  });

  test('a failed payment saved before failures were kept reports nothing again', async () => {
    const started = await startedPayment();
    const cmd = reject(started.packetId, 'F02');
    await started.consumer.deliver([cmd]);
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.ok(send);
    delete send.failure;
    await started.repo.savePaymentSend(send);
    started.producer.sent.length = 0;

    await started.consumer.deliver([cmd]);

    assert.deepEqual(started.producer.sent, []);
  });
});

function eventsOf(producer: MockProducer, name: string): IMessage[] {
  return producer.sent.filter((m) => m.msgName === name);
}

// RZB-2: each packet asks the receiver to get at least its amount at the
// probed rate, in the receiver's asset: the quote's receive amount.
describe('IlpCommandHandler — the minimum a payment packet asks for (RZB-2)', () => {
  async function dispatchPayment(minDestinationAmount: string | undefined) {
    const dispatches: PacketDispatch[] = [];
    const peeringClient: IPeeringClient = {
      async dispatch(input) {
        dispatches.push(input);
      },
      async dispatchReject() {},
      async dispatchFulfill() {}
    };
    const consumer = new MockConsumer();
    const fake = createFakeResolveStreamCredentials();
    const handler = new IlpCommandHandler(
      consumer,
      new MockProducer(),
      new IlpPeerAggregate(
        new InMemoryPeerRepository([PEER]),
        peeringClient,
        fake.resolveStreamCredentials,
        fake.streamServer,
        fake.serverAddress,
        new ConsoleLogger()
      ),
      new ConsoleLogger()
    );
    await handler.start();

    const { streamServer, credentials } = createRemoteReceiver();
    await consumer.deliver([
      new StartRemotePaymentCmd(
        {
          peerId: 'peer-1',
          paymentIntentId: 'intent-1',
          paymentId: 'pay-1',
          destinationIlpAddress: credentials.ilpAddress,
          amount: '50',
          assetCode: 'USD',
          assetScale: 9,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          sharedSecret: credentials.sharedSecret.toString('base64url'),
          minDestinationAmount
        },
        'req-pay-1'
      )
    ]);
    assert.equal(dispatches.length, 1);
    const dispatch = dispatches[0];
    assert.equal(dispatch.type, 'PAYMENT');
    // What the receiver makes of the packet when `arriving` reaches it.
    return (arriving: string) =>
      streamServer.createReply({
        destination: credentials.ilpAddress,
        amount: arriving,
        expiresAt: new Date(Date.now() + 30_000),
        executionCondition: Buffer.from(
          (dispatch as { executionCondition: string }).executionCondition,
          'base64'
        ),
        data: Buffer.from(dispatch.data, 'base64')
      });
  }

  test('the receiver refuses less than the quote receive amount, and takes it', async () => {
    const replyTo = await dispatchPayment('500000000');
    assert.equal(isIncomingMoney(replyTo('499999999')), false);
    assert.ok(isIncomingMoney(replyTo('500000000')));
  });

  test('without a quote the minimum stays the amount sent', async () => {
    const replyTo = await dispatchPayment(undefined);
    assert.equal(isIncomingMoney(replyTo('49')), false);
    assert.ok(isIncomingMoney(replyTo('50')));
  });
});

describe('KafkaPeeringClient', () => {
  test('maps a QUOTE dispatch to a DispatchPreparePacketCmd on the connector topic', async () => {
    const producer = new MockProducer();
    const client = new KafkaPeeringClient(producer, new ConsoleLogger());

    await client.dispatch({
      type: 'QUOTE',
      peerId: 'peer-9',
      packetId: 'pk-9',
      paymentIntentId: 'intent-9',
      quoteId: 'q-9',
      destinationIlpAddress: 'g.peer.bob',
      sourceAmount: '250',
      sourceAssetCode: 'USD',
      sourceAssetScale: 2,
      expiresAt: new Date().toISOString(),
      data: Buffer.from('stream-quote-probe').toString('base64')
    });

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as DispatchPreparePacketCmd;
    assert.equal(cmd.msgName, DispatchPreparePacketCmd.name);
    assert.equal(cmd.msgTopic, 'ilp-connector-commands');
    assert.equal(cmd.msgKey, 'peer-9');
    assert.equal(cmd.payload.amount, '250');
    assert.equal(cmd.payload.packetId, 'pk-9');
    assert.equal(
      Buffer.from(cmd.payload.executionCondition, 'base64').length,
      32
    );
    assert.equal(
      cmd.payload.data,
      Buffer.from('stream-quote-probe').toString('base64')
    );
  });

  test('maps a PAYMENT dispatch using the provided STREAM condition and data', async () => {
    const producer = new MockProducer();
    const client = new KafkaPeeringClient(producer, new ConsoleLogger());
    const executionCondition = Buffer.alloc(32, 1).toString('base64');
    const data = Buffer.from('stream-ciphertext').toString('base64');

    await client.dispatch({
      type: 'PAYMENT',
      peerId: 'peer-9',
      packetId: 'pk-pay',
      paymentIntentId: 'intent-9',
      paymentId: 'pay-9',
      destinationIlpAddress: 'g.peer.bob',
      amount: '100',
      assetCode: 'USD',
      assetScale: 2,
      expiresAt: new Date().toISOString(),
      sharedSecret: Buffer.alloc(32, 2).toString('base64url'),
      executionCondition,
      data
    });

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as DispatchPreparePacketCmd;
    assert.equal(cmd.payload.executionCondition, executionCondition);
    assert.equal(cmd.payload.data, data);
    assert.equal(cmd.payload.amount, '100');
  });
});
