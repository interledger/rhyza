'use strict';

// RZB-2: how the packetizing sender paces a payment. Several packets in
// flight, retries after temporary errors and timeouts, a late Fulfill
// counted as a timeout (RZB-4), and the payment's deadline.

import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { describe, test, type TestContext } from 'node:test';
import {
  ConsoleLogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IMessageProducerAcks
} from 'common-types-lib';
import { StreamMaxMoneyFrame } from 'ilp-protocol-stream/dist/src/packet.js';
import {
  DispatchPreparePacketCmd,
  ExpirePacketCmd,
  createFakeResolveStreamCredentials,
  encodeStreamFulfillReply,
  encodeStreamQuoteReply,
  type IncomingMoney,
  IlpPeerAggregate,
  ILPPaymentConfirmedEvent,
  ILPPaymentFailedEvent,
  IPeer,
  LOST_PACKET_GRACE_MS,
  type PaymentSendOptions,
  PaymentSendConflict,
  ProcessFulfillPacketCmd,
  ProcessRejectPacketCmd,
  RETRY_BACKOFF_BASE_MS,
  StartRemotePaymentCmd,
  StreamServer,
  WakePaymentSendCmd
} from 'ilp-domain-lib';
import {
  InMemoryPeerRepository,
  KafkaPeeringClient
} from 'ilp-implementations-lib';
import { IlpCommandHandler } from '../../src/cmd-handler';
import { PaymentSendTimer } from '../../src/send-timer';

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

// Delivers what it is sent to the handler, as Kafka would.
class ForwardingProducer extends MockProducer {
  constructor(private readonly consumer: MockConsumer) {
    super();
  }
  override async send(
    message: IMessage | IMessage[]
  ): Promise<IMessageProducerAcks[]> {
    await this.consumer.deliver(Array.isArray(message) ? message : [message]);
    return [];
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

const MINUTE = 60_000;

// An F08 whose data says the peer got `received` and takes at most
// `maximum` (RFC 27: received amount, then maximum amount, each 8 bytes).
function amountTooLargeData(received: bigint, maximum: bigint): string {
  const data = Buffer.alloc(16);
  data.writeBigUInt64BE(received, 0);
  data.writeBigUInt64BE(maximum, 8);
  return data.toString('base64');
}

function isIncomingMoney(
  reply: ReturnType<StreamServer['createReply']>
): reply is IncomingMoney {
  return 'accept' in reply && typeof reply.accept === 'function';
}

// Starts a handler and a payment of `amount`, with Date mocked from `now`,
// so a test can move the clock on with `context.mock.timers.tick`.
async function startPayment(
  context: TestContext,
  options: {
    amount?: string;
    deadlineMs?: number;
    sendOptions?: PaymentSendOptions;
  } = {}
) {
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const producer = new MockProducer();
  const consumer = new MockConsumer();
  const repo = new InMemoryPeerRepository([PEER]);
  const fake = createFakeResolveStreamCredentials();
  const aggregate = new IlpPeerAggregate(
    repo,
    new KafkaPeeringClient(producer, new ConsoleLogger()),
    fake.resolveStreamCredentials,
    fake.streamServer,
    fake.serverAddress,
    new ConsoleLogger(),
    options.sendOptions
  );
  await new IlpCommandHandler(
    consumer,
    producer,
    aggregate,
    new ConsoleLogger()
  ).start();

  const streamServer = new StreamServer({
    serverSecret: randomBytes(32),
    serverAddress: 'g.peer.bob'
  });
  const credentials = streamServer.generateCredentials({
    paymentTag: 'remote'
  });
  await consumer.deliver([
    new StartRemotePaymentCmd(
      {
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        paymentId: 'pay-1',
        destinationIlpAddress: credentials.ilpAddress,
        amount: options.amount ?? '100',
        assetCode: 'USD',
        assetScale: 9,
        expiresAt: new Date(
          Date.now() + (options.deadlineMs ?? 10 * MINUTE)
        ).toISOString(),
        sharedSecret: credentials.sharedSecret.toString('base64url')
      },
      'req-pay-1'
    )
  ]);
  return { context, producer, consumer, repo, streamServer, credentials };
}

type Started = Awaited<ReturnType<typeof startPayment>>;

function dispatched(started: Started): DispatchPreparePacketCmd[] {
  return started.producer.sent.filter(
    (m) => m.msgName === DispatchPreparePacketCmd.name
  ) as DispatchPreparePacketCmd[];
}

// How many packets have been dispatched, each counted once however often it
// was dispatched.
function newPackets(started: Started): number {
  return new Set(dispatched(started).map((d) => d.payload.packetId)).size;
}

// Packets dispatched that no answer has reached yet.
function unanswered(
  started: Started,
  answered: Set<string>
): DispatchPreparePacketCmd[] {
  return dispatched(started).filter(
    (d, i, all) =>
      !answered.has(d.payload.packetId) &&
      all.findIndex((o) => o.payload.packetId === d.payload.packetId) === i
  );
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

async function fulfill(started: Started, dispatch: DispatchPreparePacketCmd) {
  const reply = started.streamServer.createReply({
    destination: started.credentials.ilpAddress,
    amount: dispatch.payload.amount,
    expiresAt: new Date(dispatch.payload.expiresAt),
    executionCondition: Buffer.from(
      dispatch.payload.executionCondition,
      'base64'
    ),
    data: Buffer.from(dispatch.payload.data as string, 'base64')
  });
  assert.ok(isIncomingMoney(reply), 'the receiver should take the packet');
  const data = encodeStreamFulfillReply({
    sharedSecret: started.credentials.sharedSecret,
    prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
    prepareAmount: dispatch.payload.amount,
    assetCode: 'USD',
    assetScale: 9
  });
  await started.consumer.deliver([
    new ProcessFulfillPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId: dispatch.payload.packetId,
      fulfilledAt: new Date().toISOString(),
      fulfillment: reply.accept().fulfillment.toString('base64'),
      data: data?.toString('base64')
    })
  ]);
}

async function reject(
  started: Started,
  dispatch: DispatchPreparePacketCmd,
  rejectCode: string,
  data?: string
) {
  await started.consumer.deliver([
    new ProcessRejectPacketCmd({
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      packetId: dispatch.payload.packetId,
      rejectCode,
      rejectMessage: 'refused',
      rejectedAt: new Date().toISOString(),
      data
    })
  ]);
}

async function wake(started: Started) {
  await started.consumer.deliver([
    new WakePaymentSendCmd(
      { peerId: 'peer-1', paymentIntentId: 'intent-1', paymentId: 'pay-1' },
      'req-wake'
    )
  ]);
}

// An F99 from the receiver, with the room it has left for the stream.
async function refuseForRoom(
  started: Started,
  dispatch: DispatchPreparePacketCmd,
  room: { arrived: string; receiveMax: string; totalReceived: string }
) {
  const data = encodeStreamQuoteReply({
    sharedSecret: started.credentials.sharedSecret,
    prepareData: Buffer.from(dispatch.payload.data as string, 'base64'),
    prepareAmount: room.arrived,
    assetCode: 'USD',
    assetScale: 9,
    maxMoney: new StreamMaxMoneyFrame(1, room.receiveMax, room.totalReceived)
  });
  assert.ok(data);
  await reject(started, dispatch, 'F99', data.toString('base64'));
}

// The first packet, the whole 100, is refused: the peer takes at most 10.
async function limitTo10(started: Started) {
  const [first] = dispatched(started);
  await reject(started, first, 'F08', amountTooLargeData(100n, 10n));
  return new Set([first.payload.packetId]);
}

describe('IlpCommandHandler — packets in flight (RZB-2)', () => {
  test('at most four packets of a payment are in flight by default', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);

    assert.deepEqual(
      unanswered(started, answered).map((d) => d.payload.amount),
      ['10', '10', '10', '10']
    );

    // Each Fulfill makes room for one more, never more than four at once.
    while (!outcome(started)) {
      const pending = unanswered(started, answered);
      assert.ok(pending.length <= 4, `${pending.length} in flight`);
      answered.add(pending[0].payload.packetId);
      await fulfill(started, pending[0]);
    }
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '100');
    // The F08'd packet and ten of 10.
    assert.equal(dispatched(started).length, 11);
  });

  test('the limit is configured', async (context) => {
    const started = await startPayment(context, {
      sendOptions: { maxPacketsInFlight: 2 }
    });
    const answered = await limitTo10(started);
    assert.equal(unanswered(started, answered).length, 2);
  });

  test('the F08s of packets sized before the limit was known do not end the payment', async (context) => {
    // Four packets of 25 are in flight when the peer's limit falls to 10.
    const started = await startPayment(context);
    const [first] = dispatched(started);
    await reject(started, first, 'F08', amountTooLargeData(100n, 25n));
    const answered = new Set([first.payload.packetId]);
    const quarters = unanswered(started, answered);
    assert.deepEqual(
      quarters.map((d) => d.payload.amount),
      ['25', '25', '25', '25']
    );
    for (const quarter of quarters) {
      answered.add(quarter.payload.packetId);
      await reject(started, quarter, 'F08', amountTooLargeData(25n, 10n));
    }

    assert.equal(outcome(started), undefined);
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.maxPacketAmount, '10');
    assert.equal(send?.resentAfterF08, 2, 'the first two told us something');
  });

  test('each packet expires well before the payment', async (context) => {
    const started = await startPayment(context, { deadlineMs: 10 * MINUTE });
    const [first] = dispatched(started);
    assert.equal(
      Date.parse(first.payload.expiresAt) - Date.now(),
      30_000,
      'a packet lives 30 s'
    );
  });

  test('no packet expires after the payment', async (context) => {
    const started = await startPayment(context, { deadlineMs: 10_000 });
    const [only] = dispatched(started);
    assert.equal(Date.parse(only.payload.expiresAt) - Date.now(), 10_000);
  });
});

describe('IlpCommandHandler — retries (RZB-2)', () => {
  test('a T04 backs off; a Fulfill shows the path works again, and the payment completes', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const [refused] = unanswered(started, answered);
    answered.add(refused.payload.packetId);
    await reject(started, refused, 'T04');

    assert.equal(outcome(started), undefined, 'a T04 does not end it');
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.inFlight?.length, 3, 'nothing new while backing off');
    assert.equal(send?.failuresInARow, 1);

    // Another packet is fulfilled: the backoff ends, and the refused amount
    // goes again with the rest, four in flight.
    const [other] = unanswered(started, answered);
    answered.add(other.payload.packetId);
    await fulfill(started, other);
    assert.equal(unanswered(started, answered).length, 4);

    while (!outcome(started)) {
      const [next] = unanswered(started, answered);
      answered.add(next.payload.packetId);
      await fulfill(started, next);
    }
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '100');
  });

  test('nothing more leaves until the backoff ends; the timer then carries it on', async (context) => {
    const started = await startPayment(context, {
      sendOptions: { maxPacketsInFlight: 1 }
    });
    const answered = await limitTo10(started);
    const [refused] = unanswered(started, answered);
    answered.add(refused.payload.packetId);
    await reject(started, refused, 'T04');
    const before = newPackets(started);

    // Woken while backing off, it sends nothing.
    await wake(started);
    assert.equal(newPackets(started), before, 'still backing off');
    assert.equal(dispatched(started).length, before, 'and repeats nothing');

    context.mock.timers.tick(RETRY_BACKOFF_BASE_MS);
    await wake(started);
    assert.equal(newPackets(started), before + 1);
    const again = unanswered(started, answered).at(-1)!;
    assert.ok(again, 'the amount goes again');
    assert.equal(again.payload.amount, '10');
    assert.notEqual(again.payload.packetId, refused.payload.packetId);

    while (!outcome(started)) {
      const [next] = unanswered(started, answered);
      answered.add(next.payload.packetId);
      await fulfill(started, next);
    }
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '100');
  });

  test('a packet that expires is a timeout, and goes again', async (context) => {
    const started = await startPayment(context, {
      sendOptions: { maxPacketsInFlight: 1 }
    });
    const answered = await limitTo10(started);
    const [lost] = unanswered(started, answered);
    answered.add(lost.payload.packetId);
    context.mock.timers.tick(30_000);
    await started.consumer.deliver([
      new ExpirePacketCmd({
        peerId: 'peer-1',
        packetId: lost.payload.packetId,
        expiredAt: new Date().toISOString()
      })
    ]);
    assert.equal(outcome(started), undefined);

    context.mock.timers.tick(RETRY_BACKOFF_BASE_MS);
    await wake(started);
    assert.equal(unanswered(started, answered)[0]?.payload.amount, '10');
  });

  test('each temporary error in a row backs off longer', async (context) => {
    const started = await startPayment(context, {
      sendOptions: { maxPacketsInFlight: 1 }
    });
    const answered = await limitTo10(started);
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const [refused] = unanswered(started, answered);
      answered.add(refused.payload.packetId);
      await reject(started, refused, 'T00');
      const send = await started.repo.fetchPaymentSend('pay-1');
      const wait = new Date(send!.retryAt!).getTime() - Date.now();
      waits.push(wait);
      context.mock.timers.tick(wait);
      await wake(started);
    }
    assert.deepEqual(waits, [
      RETRY_BACKOFF_BASE_MS,
      2 * RETRY_BACKOFF_BASE_MS,
      4 * RETRY_BACKOFF_BASE_MS
    ]);
  });
});

// The send timer, every second, waking the send it finds with a
// WakePaymentSendCmd delivered to the handler, as Kafka would.
async function runTimer(started: Started, forMs: number) {
  const timer = new PaymentSendTimer(
    started.repo,
    new ForwardingProducer(started.consumer),
    new ConsoleLogger(),
    { intervalMs: 1_000, limit: 100 }
  );
  for (let elapsed = 0; elapsed < forMs; elapsed += 1_000) {
    started.context.mock.timers.tick(1_000);
    await timer.check(new Date());
    if (outcome(started)) return;
  }
}

// Fails the next dispatch of a packet not dispatched before, as a broker
// that is down would.
function failNextNewDispatch(started: Started) {
  const send = started.producer.send.bind(started.producer);
  let failed = false;
  started.producer.send = async (message) => {
    const all = Array.isArray(message) ? message : [message];
    const isNew = all.some(
      (m) =>
        m.msgName === DispatchPreparePacketCmd.name &&
        !dispatched(started).some(
          (d) =>
            d.payload.packetId ===
            (m as DispatchPreparePacketCmd).payload.packetId
        )
    );
    if (!failed && isNew) {
      failed = true;
      throw new Error('dispatch failed');
    }
    return send(message);
  };
}

describe('IlpCommandHandler — a lost packet (RZB-2)', () => {
  test('a packet that is never answered goes again soon after its expiry, not at the deadline', async (context) => {
    const started = await startPayment(context);
    const [lost] = dispatched(started);

    await runTimer(started, 30_000);
    assert.equal(dispatched(started).length, 1, 'not lost before it expires');

    // Its expiry, the grace, then the backoff.
    await runTimer(
      started,
      LOST_PACKET_GRACE_MS + RETRY_BACKOFF_BASE_MS + 1_000
    );
    const again = dispatched(started).slice(1);
    assert.equal(again.length, 1);
    assert.notEqual(again[0].payload.packetId, lost.payload.packetId);
    assert.equal(again[0].payload.amount, '100');
    assert.equal(outcome(started), undefined);
    // A Fulfill in time may still come for it: it is logged if so.
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.deepEqual(send?.unansweredPacketIds, [lost.payload.packetId]);

    await fulfill(started, again[0]);
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
  });

  test('a packet a wake-up saved but could not dispatch goes again once it is lost', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const [refused] = unanswered(started, answered);
    answered.add(refused.payload.packetId);
    await reject(started, refused, 'T04');

    context.mock.timers.tick(RETRY_BACKOFF_BASE_MS);
    failNextNewDispatch(started);
    await assert.rejects(wake(started), /dispatch failed/);
    const saved = (await started.repo.fetchPaymentSend('pay-1'))!.inFlight!;
    const [lost] = saved.filter(
      (p) => !dispatched(started).some((d) => d.payload.packetId === p.packetId)
    );
    assert.ok(lost, 'saved, never dispatched');

    // The wake-up again dispatches nothing: a packet still within its
    // expiry could reach the peer twice.
    const before = dispatched(started).length;
    await wake(started);
    assert.equal(dispatched(started).length, before);

    // The other packets are answered; the lost one goes again soon after
    // its expiry.
    for (const other of unanswered(started, answered)) {
      answered.add(other.payload.packetId);
      await fulfill(started, other);
    }
    const sentBefore = newPackets(started);
    await runTimer(
      started,
      30_000 + LOST_PACKET_GRACE_MS + RETRY_BACKOFF_BASE_MS
    );
    const packet = await started.repo.fetchPacketById(lost.packetId);
    assert.equal(packet?.state, 'EXPIRED');
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.ok(!send?.inFlight?.some((p) => p.packetId === lost.packetId));
    assert.ok(newPackets(started) > sentBefore, 'its amount goes again');
    assert.equal(outcome(started), undefined);
  });
});

describe('IlpCommandHandler — reporting before Payments expires the payment (RHY-296)', () => {
  // Payments expires a payment still sending this long after the deadline
  // it gave ILP (PAYMENT_EXPIRY_GRACE_MS in payments-domain-lib).
  const PAYMENTS_GRACE_MS = 5_000;

  test('a packet lost at the deadline: the failure comes well within the grace', async (context) => {
    const started = await startPayment(context, { deadlineMs: 20_000 });
    const deadline = Date.now() + 20_000;
    const answered = await limitTo10(started);
    const [first] = unanswered(started, answered);
    answered.add(first.payload.packetId);
    await fulfill(started, first);

    // The packets in flight now are never answered; the last expire at the
    // deadline.
    await runTimer(started, 30_000);

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed?.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.reason, 'EXPIRED');
    assert.equal(failed.payload.sentAmount, '10');
    const after = Date.now() - deadline;
    assert.ok(
      after <= LOST_PACKET_GRACE_MS + 1_000,
      `reported ${after} ms after the deadline`
    );
    assert.ok(after < PAYMENTS_GRACE_MS);
  });
});

describe('IlpCommandHandler — a wake-up whose event was lost', () => {
  test('ends the payment at its deadline, and reports that again when it comes again', async (context) => {
    const started = await startPayment(context, { deadlineMs: 20_000 });
    const answered = await limitTo10(started);
    const [first] = unanswered(started, answered);
    answered.add(first.payload.packetId);
    await fulfill(started, first);
    // Every packet in flight is lost, and the deadline passes.
    context.mock.timers.tick(20_000 + LOST_PACKET_GRACE_MS);

    const send = started.producer.send.bind(started.producer);
    started.producer.send = async (message) => {
      const all = Array.isArray(message) ? message : [message];
      if (all.some((m) => m.msgName === ILPPaymentFailedEvent.name)) {
        started.producer.send = send;
        throw new Error('broker unavailable');
      }
      return send(message);
    };
    await assert.rejects(wake(started), /broker unavailable/);
    assert.equal(outcome(started), undefined);

    await wake(started);
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed?.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.reason, 'EXPIRED');
    assert.equal(failed.payload.sentAmount, '10');
  });
});

describe('IlpCommandHandler — a final error (RZB-2)', () => {
  test('ends the payment once the packets in flight are answered, counting them', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const [refused, ...others] = unanswered(started, answered);
    answered.add(refused.payload.packetId);
    await reject(started, refused, 'F02');

    assert.equal(outcome(started), undefined, 'three are still in flight');
    const before = dispatched(started).length;
    for (const other of others) {
      answered.add(other.payload.packetId);
      await fulfill(started, other);
    }
    assert.equal(dispatched(started).length, before, 'nothing new leaves');

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.rejectCode, 'F02');
    assert.equal(failed.payload.sentAmount, '30');
  });
});

describe('IlpCommandHandler — the payment deadline (RZB-2)', () => {
  test('ends the payment partly paid, with what it sent', async (context) => {
    const started = await startPayment(context, {
      deadlineMs: 10 * MINUTE,
      sendOptions: { maxPacketsInFlight: 1 }
    });
    const answered = await limitTo10(started);
    for (let i = 0; i < 3; i++) {
      const [next] = unanswered(started, answered);
      answered.add(next.payload.packetId);
      await fulfill(started, next);
    }
    // The next packet times out, and the payment backs off past its deadline.
    const [late] = unanswered(started, answered);
    answered.add(late.payload.packetId);
    await reject(started, late, 'T04');
    context.mock.timers.tick(10 * MINUTE);
    await wake(started);

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.reason, 'EXPIRED');
    assert.equal(failed.payload.sentAmount, '30');
  });

  test('waits for packets still in flight at the deadline', async (context) => {
    const started = await startPayment(context, { deadlineMs: 20_000 });
    const answered = await limitTo10(started);
    context.mock.timers.tick(20_000);
    await wake(started);
    assert.equal(outcome(started), undefined, 'four are in flight');

    // The connector expires them at the deadline; each is a timeout, and
    // nothing goes again past the deadline.
    for (const pending of unanswered(started, answered)) {
      answered.add(pending.payload.packetId);
      await started.consumer.deliver([
        new ExpirePacketCmd({
          peerId: 'peer-1',
          packetId: pending.payload.packetId,
          expiredAt: new Date().toISOString()
        })
      ]);
    }
    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.payload.reason, 'EXPIRED');
    assert.equal(failed.payload.sentAmount, '0');
  });
});

describe('IlpCommandHandler — a late Fulfill in a multi-packet payment (RZB-4)', () => {
  test('fails only that packet: it is kept as late, and the payment carries on', async (context) => {
    const started = await startPayment(context, {
      sendOptions: { maxPacketsInFlight: 1 }
    });
    const answered = await limitTo10(started);
    const [first] = unanswered(started, answered);
    answered.add(first.payload.packetId);
    await fulfill(started, first);

    // The second packet's Fulfill comes after it expired.
    const [second] = unanswered(started, answered);
    answered.add(second.payload.packetId);
    context.mock.timers.tick(31_000);
    await fulfill(started, second);

    assert.equal(outcome(started), undefined, 'the payment carries on');
    const packet = await started.repo.fetchPacketById(second.payload.packetId);
    assert.equal(packet?.state, 'EXPIRED');
    assert.ok(
      packet?.kind === 'PAYMENT' && packet.lateFulfilledAt,
      'the late Fulfill is kept'
    );
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.sentAmount, '10', 'the late packet is not counted');

    context.mock.timers.tick(RETRY_BACKOFF_BASE_MS);
    await wake(started);
    while (!outcome(started)) {
      const [next] = unanswered(started, answered);
      answered.add(next.payload.packetId);
      await fulfill(started, next);
    }
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '100');
  });
});

describe('IlpCommandHandler — a late Fulfill with other packets in flight (RZB-4)', () => {
  test('fails only that packet; the others carry the payment on', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const inFlight = unanswered(started, answered);
    assert.equal(inFlight.length, 4);

    // Three are fulfilled 20 s in, so three more leave then. The first's
    // Fulfill then comes after it expired, while those three are on time.
    const [late, ...early] = inFlight;
    context.mock.timers.tick(20_000);
    for (const packet of early) {
      answered.add(packet.payload.packetId);
      await fulfill(started, packet);
    }
    const onTime = unanswered(started, answered).filter(
      (d) => d.payload.packetId !== late.payload.packetId
    );
    assert.equal(onTime.length, 3);

    context.mock.timers.tick(10_500);
    answered.add(late.payload.packetId);
    await fulfill(started, late);
    for (const packet of onTime) {
      answered.add(packet.payload.packetId);
      await fulfill(started, packet);
    }

    const packet = await started.repo.fetchPacketById(late.payload.packetId);
    assert.ok(packet?.kind === 'PAYMENT' && packet.lateFulfilledAt);
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.sentAmount, '60', 'the six on time count');

    context.mock.timers.tick(RETRY_BACKOFF_BASE_MS);
    await wake(started);
    while (!outcome(started)) {
      const [next] = unanswered(started, answered);
      answered.add(next.payload.packetId);
      await fulfill(started, next);
    }
    const confirmed = outcome(started) as ILPPaymentConfirmedEvent;
    assert.equal(confirmed.msgName, ILPPaymentConfirmedEvent.name);
    assert.equal(confirmed.payload.destinationAmount, '100');
  });
});

describe('IlpCommandHandler — the receiver refuses a round for lack of room (RZB-2, RZB-3)', () => {
  test('four packets in flight refused for room count as one refusal, and the payment carries on', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const inFlight = unanswered(started, answered);
    assert.equal(inFlight.length, 4);

    // Another payer took the room: 5 is left, and each packet of 10 is
    // refused.
    for (const packet of inFlight) {
      answered.add(packet.payload.packetId);
      await refuseForRoom(started, packet, {
        arrived: '10',
        receiveMax: '100',
        totalReceived: '95'
      });
    }

    assert.equal(outcome(started), undefined, 'the refusals do not end it');
    const next = unanswered(started, answered);
    assert.deepEqual(
      next.map((d) => d.payload.amount),
      ['5']
    );
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.resentForRoom, 0, 'none was sized within the room');
  });
});

describe("IlpCommandHandler — the sender's own packets fill the receiver's room (RZB-2, RZB-3)", () => {
  test('a packet refused because of them is a refusal for room, not a final error', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const inFlight = unanswered(started, answered);
    assert.equal(inFlight.length, 4);

    // 25 left to receive. The receiver has taken the first two, not yet
    // counted, and refuses the third: its reply leaves them out.
    answered.add(inFlight[2].payload.packetId);
    await refuseForRoom(started, inFlight[2], {
      arrived: '10',
      receiveMax: '25',
      totalReceived: '0'
    });

    // Read as final, it would end the payment once the others are answered.
    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(send?.ending, undefined, 'the refusal does not end it');
    for (const packet of [inFlight[0], inFlight[1], inFlight[3]]) {
      answered.add(packet.payload.packetId);
      await fulfill(started, packet);
    }
    assert.equal(outcome(started), undefined);
    assert.ok(unanswered(started, answered).length > 0, 'the rest goes');
  });
});

describe('IlpCommandHandler — a relative error other than a timeout (RZB-2)', () => {
  test('an R01 ends the payment rather than being sent again until the deadline', async (context) => {
    const started = await startPayment(context, {
      sendOptions: { maxPacketsInFlight: 1 }
    });
    const answered = await limitTo10(started);
    const [refused] = unanswered(started, answered);
    await reject(started, refused, 'R01');

    const failed = outcome(started) as ILPPaymentFailedEvent;
    assert.equal(failed.msgName, ILPPaymentFailedEvent.name);
    assert.equal(failed.payload.rejectCode, 'R01');
    assert.equal(dispatched(started).length, 2, 'nothing goes again');
  });
});

describe('IlpCommandHandler — an answer that comes again', () => {
  test('does not dispatch the packets in flight again', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const [first] = unanswered(started, answered);
    await fulfill(started, first);
    const before = dispatched(started).length;

    // The connector may have forgotten the others: sent again, they could
    // reach the peer twice.
    await fulfill(started, first);
    assert.equal(dispatched(started).length, before);
  });
});

describe('IlpCommandHandler — a final error while backing off', () => {
  test('stops the backoff, so the timer does not wake it every second', async (context) => {
    const started = await startPayment(context);
    const answered = await limitTo10(started);
    const [temporary, final] = unanswered(started, answered);
    answered.add(temporary.payload.packetId);
    await reject(started, temporary, 'T04');
    answered.add(final.payload.packetId);
    await reject(started, final, 'F02');

    const send = await started.repo.fetchPaymentSend('pay-1');
    assert.ok(send?.ending, 'ending once the others are answered');
    assert.equal(send?.retryAt, undefined);
    const woken = await started.repo.fetchWakeablePaymentSends(
      new Date(Date.now() + RETRY_BACKOFF_BASE_MS),
      100
    );
    assert.deepEqual(woken, []);
  });
});

describe('IlpCommandHandler — a send saved by two commands at once', () => {
  test('the second save is refused, so neither change is lost', async (context) => {
    const started = await startPayment(context);
    const a = await started.repo.fetchPaymentSend('pay-1');
    const b = await started.repo.fetchPaymentSend('pay-1');
    await started.repo.savePaymentSend({ ...a!, sentAmount: '10' });
    await assert.rejects(
      started.repo.savePaymentSend({ ...b!, sentAmount: '20' }),
      PaymentSendConflict
    );
    const kept = await started.repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.sentAmount, '10');
  });
});

describe('PaymentSendTimer', () => {
  test('wakes the sends whose backoff ended or whose deadline passed, and no others', async (context) => {
    const started = await startPayment(context);
    const producer = new MockProducer();
    const timer = new PaymentSendTimer(
      started.repo,
      producer,
      new ConsoleLogger(),
      { intervalMs: 1_000, limit: 100 }
    );

    await timer.check(new Date());
    assert.equal(producer.sent.length, 0, 'nothing to wake yet');

    const answered = await limitTo10(started);
    const [refused] = unanswered(started, answered);
    await reject(started, refused, 'T04');
    await timer.check(new Date());
    assert.equal(producer.sent.length, 0, 'still backing off');

    await timer.check(new Date(Date.now() + RETRY_BACKOFF_BASE_MS));
    assert.equal(producer.sent.length, 1);
    const woken = producer.sent[0] as WakePaymentSendCmd;
    assert.equal(woken.msgName, WakePaymentSendCmd.name);
    assert.deepEqual(woken.payload, {
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      paymentId: 'pay-1'
    });
    assert.equal(woken.msgKey, 'intent-1', 'in turn with its answers');
  });

  test('wakes a send whose packet in flight is lost', async (context) => {
    const started = await startPayment(context);
    const producer = new MockProducer();
    const timer = new PaymentSendTimer(
      started.repo,
      producer,
      new ConsoleLogger(),
      { intervalMs: 1_000, limit: 100 }
    );
    await timer.check(new Date(Date.now() + 30_000));
    assert.equal(producer.sent.length, 0, 'expired, not yet lost');
    await timer.check(new Date(Date.now() + 30_000 + LOST_PACKET_GRACE_MS));
    assert.equal(producer.sent.length, 1);
  });

  test('leaves a send it woke alone for a while, unless it is due again at another time', async (context) => {
    const started = await startPayment(context);
    const producer = new MockProducer();
    const timer = new PaymentSendTimer(
      started.repo,
      producer,
      new ConsoleLogger(),
      { intervalMs: 1_000, limit: 100, cooldownMs: 5_000 }
    );
    const lost = Date.now() + 30_000 + LOST_PACKET_GRACE_MS;
    await timer.check(new Date(lost));
    // Its wake-up waits behind other commands: the send is still due.
    await timer.check(new Date(lost + 1_000));
    assert.equal(producer.sent.length, 1, 'woken once');
    await timer.check(new Date(lost + 5_000));
    assert.equal(producer.sent.length, 2, 'woken again after the cooldown');
  });

  test('wakes a send past its deadline', async (context) => {
    const started = await startPayment(context, { deadlineMs: 10 * MINUTE });
    const producer = new MockProducer();
    const timer = new PaymentSendTimer(
      started.repo,
      producer,
      new ConsoleLogger(),
      { intervalMs: 1_000, limit: 100 }
    );
    await timer.check(new Date(Date.now() + 10 * MINUTE));
    assert.equal(producer.sent.length, 1);
  });
});
