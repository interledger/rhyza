'use strict';

import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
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
  Packet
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
  hmacSha256,
  ENCRYPTION_KEY_STRING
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

async function startedHandler() {
  const producer = new MockProducer();
  const consumer = new MockConsumer();
  const repo = new InMemoryPeerRepository([PEER]);
  const peeringClient = new KafkaPeeringClient(producer, new ConsoleLogger());
  const fake = createFakeResolveStreamCredentials();
  const aggregate = new IlpPeerAggregate(
    repo,
    peeringClient,
    fake.resolveStreamCredentials,
    fake.streamServer,
    fake.serverAddress
  );
  const handler = new IlpCommandHandler(
    consumer,
    producer,
    aggregate,
    new ConsoleLogger()
  );
  await handler.start();
  return { producer, consumer, repo };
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

  test('a reject processed twice fails the payment once', async () => {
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
    assert.equal(failed.length, 1);
    assert.equal(failed[0].payload.rejectCode, 'F06');
    const stored = await repo.fetchPacketById(packetId);
    assert.ok(stored?.kind === 'PAYMENT');
    assert.equal(stored.state, 'REJECTED');
  });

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

    assert.deepEqual(producer.sent, []);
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
      fake.serverAddress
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

  test('an R00 reject on a payment yields ILPPaymentFailedEvent with reason EXPIRED', async () => {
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

    const event = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(event, 'expected ILPPaymentFailedEvent');
    assert.equal(event.payload.reason, 'EXPIRED');
    assert.equal(event.payload.rejectCode, 'R00');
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

  test('an F08 on a payment still fails the payment', async () => {
    const { producer, consumer } = await startedHandler();
    const { credentials } = createRemoteReceiver();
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
          sharedSecret: credentials.sharedSecret.toString('base64url')
        },
        'req-pay-1'
      )
    ]);
    await consumer.deliver([
      rejectWithF08(dispatchedPacketId(producer), amountTooLargeData(100n, 10n))
    ]);

    assert.equal(probeDispatches(producer).length, 1);
    const failed = producer.sent.find(
      (m) => m.msgName === ILPPaymentFailedEvent.name
    ) as ILPPaymentFailedEvent;
    assert.ok(failed, 'expected ILPPaymentFailedEvent');
    assert.equal(failed.payload.rejectCode, 'F08');
  });
});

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
        fake.serverAddress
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
