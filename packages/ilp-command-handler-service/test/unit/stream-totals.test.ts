'use strict';

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  ConnectionAssetDetailsFrame,
  ConnectionCloseFrame,
  Frame,
  IlpPacketType,
  Packet,
  StreamMaxMoneyFrame,
  StreamMoneyFrame
} from 'ilp-protocol-stream/dist/src/packet.js';
import {
  ConsoleLogger,
  IMessage,
  IMessageProducer,
  IMessageProducerAcks
} from 'common-types-lib';
import {
  createFakeResolveStreamCredentials,
  decryptStreamData,
  encodeOutgoingStreamPrepare,
  ENCRYPTION_KEY_STRING,
  encryptStreamData,
  FulfillInboundPaymentCmd,
  hmacSha256,
  ILPPaymentReceivedEvent,
  ILPQuoteRequestReceivedEvent,
  IlpPeerAggregate,
  ProcessPreparePacketCmd,
  RejectInboundPaymentCmd,
  RespondToRemoteQuoteCmd
} from 'ilp-domain-lib';
import {
  InMemoryPeerRepository,
  KafkaPeeringClient
} from 'ilp-implementations-lib';

const MAX_UINT64 = '18446744073709551615';
const USD = { assetCode: 'USD', assetScale: 2 };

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

interface StreamPrepare {
  data: string;
  executionCondition: string;
}

function setup() {
  const producer = new MockProducer();
  const repo = new InMemoryPeerRepository([
    {
      peerId: 'peer-1',
      http: {
        outgoing: {
          endpoint: 'https://peer.example/ilp',
          callbackEndpoint: 'https://peer.example/ilp/callback',
          authToken: 't'
        }
      },
      isActive: true
    }
  ]);
  const fake = createFakeResolveStreamCredentials();
  const aggregate = new IlpPeerAggregate(
    repo,
    new KafkaPeeringClient(producer, new ConsoleLogger()),
    fake.resolveStreamCredentials,
    fake.streamServer,
    fake.serverAddress
  );

  return {
    repo,
    aggregate,
    sent: producer.sent,
    connect: () => fake.issueCredentials('intent-1'),
    async prepare(
      destinationIlpAddress: string,
      packetId: string,
      prepare: StreamPrepare
    ): Promise<IMessage> {
      const { events } = await aggregate.handleBatch([
        new ProcessPreparePacketCmd({
          peerId: 'peer-1',
          packetId,
          destinationIlpAddress,
          amount: '200',
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          ...prepare
        })
      ]);
      return events[0];
    },
    /** The last reply sent to the peer, with its STREAM packet decrypted. */
    lastReply(sharedSecret: Buffer): {
      rejectCode?: string;
      stream: Packet;
    } {
      const payload = producer.sent.at(-1)?.payload as {
        rejectCode?: string;
        data?: string;
      };
      assert.ok(payload?.data, 'expected a reply with STREAM data');
      return {
        rejectCode: payload.rejectCode,
        stream: Packet._deserializeUnencrypted(
          decryptStreamData(
            hmacSha256(sharedSecret, ENCRYPTION_KEY_STRING),
            Buffer.from(payload.data, 'base64')
          )
        )
      };
    }
  };
}

function payment(sharedSecret: Buffer): StreamPrepare {
  const encoded = encodeOutgoingStreamPrepare({
    sharedSecret,
    minDestinationAmount: '0'
  });
  return {
    data: encoded.data.toString('base64'),
    executionCondition: encoded.executionCondition.toString('base64')
  };
}

function probe(sharedSecret: Buffer, frames?: Frame[]): StreamPrepare {
  return {
    data: frames
      ? encryptStreamData(
          hmacSha256(sharedSecret, ENCRYPTION_KEY_STRING),
          new Packet(1, IlpPacketType.Prepare, '0', frames)._serialize()
        ).toString('base64')
      : payment(sharedSecret).data,
    executionCondition: randomBytes(32).toString('base64')
  };
}

function streamRefOf(event: IMessage): string | undefined {
  return (event as ILPPaymentReceivedEvent | ILPQuoteRequestReceivedEvent)
    .payload.streamRef;
}

function maxMoney(packet: Packet): {
  streamId: string;
  receiveMax: string;
  totalReceived: string;
}[] {
  return packet.frames
    .filter((frame) => frame instanceof StreamMaxMoneyFrame)
    .map((frame) => ({
      streamId: frame.streamId.toString(),
      receiveMax: frame.receiveMax.toString(),
      totalReceived: frame.totalReceived.toString()
    }));
}

describe('IlpPeerAggregate — the stream a packet pays into', () => {
  test('is the same for every packet and probe of one stream', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();

    const first = await node.prepare(ilpAddress, 'p1', payment(sharedSecret));
    const second = await node.prepare(ilpAddress, 'p2', payment(sharedSecret));
    const probed = await node.prepare(ilpAddress, 'p3', probe(sharedSecret));

    assert.equal(first.msgName, ILPPaymentReceivedEvent.name);
    assert.equal(probed.msgName, ILPQuoteRequestReceivedEvent.name);
    assert.ok(streamRefOf(first));
    assert.equal(streamRefOf(second), streamRefOf(first));
    assert.equal(streamRefOf(probed), streamRefOf(first));
  });

  test('differs between two connections, and two streams of one connection', async () => {
    const node = setup();
    const a = node.connect();
    const b = node.connect();
    const refs = [
      await node.prepare(
        a.ilpAddress,
        'p1',
        probe(a.sharedSecret, [new StreamMoneyFrame(1, 1)])
      ),
      await node.prepare(
        a.ilpAddress,
        'p2',
        probe(a.sharedSecret, [new StreamMoneyFrame(3, 1)])
      ),
      await node.prepare(
        b.ilpAddress,
        'p3',
        probe(b.sharedSecret, [new StreamMoneyFrame(1, 1)])
      )
    ].map(streamRefOf);

    assert.ok(refs.every(Boolean));
    assert.equal(new Set(refs).size, 3);
  });

  test('is left out when a packet names no stream, or splits over several', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();

    const none = await node.prepare(ilpAddress, 'p1', probe(sharedSecret, []));
    const several = await node.prepare(
      ilpAddress,
      'p2',
      probe(sharedSecret, [
        new StreamMoneyFrame(1, 1),
        new StreamMoneyFrame(3, 1)
      ])
    );

    assert.equal(none.msgName, ILPQuoteRequestReceivedEvent.name);
    assert.equal(streamRefOf(none), undefined);
    assert.equal(streamRefOf(several), undefined);
  });
});

const fulfill = (
  packetId: string,
  streamTotals?: { totalReceived: string; receiveMax?: string }
) =>
  new FulfillInboundPaymentCmd({
    peerId: 'peer-1',
    packetId,
    paymentIntentId: 'intent-1',
    inboundPaymentId: 'inbound-1',
    requestId: crypto.randomUUID(),
    receiveAmount: '200',
    receiveAssetCode: USD.assetCode,
    receiveAssetScale: USD.assetScale,
    streamTotals
  });

describe('IlpPeerAggregate — STREAM totals on replies', () => {
  test('a fulfill carries the stream total and Receive Max beside the packet amount', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));

    await node.aggregate.handleBatch([
      fulfill('p1', { totalReceived: '500', receiveMax: '1000' })
    ]);

    const { stream } = node.lastReply(sharedSecret);
    assert.equal(+stream.ilpPacketType, IlpPacketType.Fulfill);
    assert.equal(stream.prepareAmount.toString(), '200');
    assert.deepEqual(maxMoney(stream), [
      { streamId: '1', receiveMax: '1000', totalReceived: '500' }
    ]);
  });

  test('a stream with no limit is told the largest Receive Max', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));

    await node.aggregate.handleBatch([fulfill('p1', { totalReceived: '500' })]);

    assert.deepEqual(maxMoney(node.lastReply(sharedSecret).stream), [
      { streamId: '1', receiveMax: MAX_UINT64, totalReceived: '500' }
    ]);
  });

  test('a Receive Max past what STREAM can carry is the largest it can', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));

    await node.aggregate.handleBatch([
      fulfill('p1', { totalReceived: '500', receiveMax: `${MAX_UINT64}0` })
    ]);

    assert.equal(
      maxMoney(node.lastReply(sharedSecret).stream)[0]?.receiveMax,
      MAX_UINT64
    );
  });

  test('a fulfill with no totals carries no StreamMaxMoney', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));

    await node.aggregate.handleBatch([fulfill('p1')]);

    assert.deepEqual(maxMoney(node.lastReply(sharedSecret).stream), []);
  });

  test('a probe gets F99 with what it would add, its asset and the totals', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(
      ilpAddress,
      'p1',
      probe(sharedSecret, [new StreamMoneyFrame(3, 1)])
    );

    await node.aggregate.handleBatch([
      new RespondToRemoteQuoteCmd({
        peerId: 'peer-1',
        packetId: 'p1',
        destinationAmount: '190',
        destinationAssetCode: USD.assetCode,
        destinationAssetScale: USD.assetScale,
        streamTotals: { totalReceived: '300', receiveMax: '1000' }
      })
    ]);

    const { rejectCode, stream } = node.lastReply(sharedSecret);
    assert.equal(rejectCode, 'F99');
    assert.equal(stream.prepareAmount.toString(), '190');
    assert.ok(
      stream.frames.some(
        (frame) =>
          frame instanceof ConnectionAssetDetailsFrame &&
          frame.sourceAssetCode === 'USD' &&
          frame.sourceAssetScale === 2
      )
    );
    assert.deepEqual(maxMoney(stream), [
      { streamId: '3', receiveMax: '1000', totalReceived: '300' }
    ]);
  });

  test('a packet over incomingAmount gets F99 with the room left, and the connection stays open', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));

    await node.aggregate.handleBatch([
      new RejectInboundPaymentCmd({
        peerId: 'peer-1',
        packetId: 'p1',
        paymentIntentId: 'intent-1',
        inboundPaymentId: 'inbound-1',
        requestId: crypto.randomUUID(),
        overIncomingAmount: {
          receiveAmount: '200',
          receiveAssetCode: USD.assetCode,
          receiveAssetScale: USD.assetScale,
          streamTotals: { totalReceived: '900', receiveMax: '1000' }
        }
      })
    ]);

    const { rejectCode, stream } = node.lastReply(sharedSecret);
    assert.equal(rejectCode, 'F99');
    assert.equal(+stream.ilpPacketType, IlpPacketType.Reject);
    assert.equal(stream.prepareAmount.toString(), '200');
    assert.deepEqual(maxMoney(stream), [
      { streamId: '1', receiveMax: '1000', totalReceived: '900' }
    ]);
    assert.ok(
      !stream.frames.some((frame) => frame instanceof ConnectionCloseFrame),
      'a close would tell the sender to stop instead of resizing'
    );
    assert.equal((await node.repo.fetchPacketById('p1'))?.state, 'REJECTED');
  });
});

describe('IlpPeerAggregate — a packet Payments refused', () => {
  const reject = (packetId: string) =>
    new RejectInboundPaymentCmd({
      peerId: 'peer-1',
      packetId,
      paymentIntentId: 'intent-1',
      inboundPaymentId: 'inbound-1',
      requestId: crypto.randomUUID(),
      rejectCode: 'F99'
    });

  test('gets F99 with a STREAM reply that closes the connection', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));

    await node.aggregate.handleBatch([reject('p1')]);

    const { rejectCode, stream } = node.lastReply(sharedSecret);
    assert.equal(rejectCode, 'F99');
    assert.equal(+stream.ilpPacketType, IlpPacketType.Reject);
    assert.ok(
      stream.frames.some((frame) => frame instanceof ConnectionCloseFrame),
      'without a close the sender would go on sending'
    );
    assert.equal((await node.repo.fetchPacketById('p1'))?.state, 'REJECTED');
  });

  test('gets no reject once it is fulfilled', async () => {
    const node = setup();
    const { ilpAddress, sharedSecret } = node.connect();
    await node.prepare(ilpAddress, 'p1', payment(sharedSecret));
    await node.aggregate.handleBatch([fulfill('p1')]);
    const sentBefore = node.sent.length;

    await node.aggregate.handleBatch([reject('p1')]);

    assert.equal(node.sent.length, sentBefore);
    assert.equal((await node.repo.fetchPacketById('p1'))?.state, 'FULFILLED');
  });
});
