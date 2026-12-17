'use strict';

import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Db, MongoClient } from 'mongodb';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { ConsoleLogger } from 'common-types-lib';
import {
  IPacketCorrelation,
  IPaymentSend,
  PaymentSendConflict
} from 'ilp-domain-lib';
import { MongoDbPeerRepository } from '../../src/mongo/mongodb-peer-repository';

const MONGO_IMAGE = 'mongo:8';
const MONGO_PORT = 27017;

function outboundPayment(
  packetId: string,
  peerId: string,
  lateFulfilledAt?: Date
): IPacketCorrelation {
  return {
    kind: 'PAYMENT',
    state: 'REJECTED',
    packetId,
    peerId,
    paymentIntentId: 'intent-1',
    paymentId: `pay-${packetId}`,
    requestId: `req-${packetId}`,
    expiresAt: new Date(Date.now() - 1_000),
    executionCondition: Buffer.alloc(32).toString('base64'),
    amount: '10',
    ...(lateFulfilledAt ? { lateFulfilledAt } : {})
  };
}

describe('MongoDbPeerRepository.fetchLateFulfilledPackets', () => {
  let container: StartedTestContainer;
  let client: MongoClient;
  let db: Db;
  let repo: MongoDbPeerRepository;

  before(async () => {
    try {
      container = await new GenericContainer(MONGO_IMAGE)
        .withExposedPorts(MONGO_PORT)
        .start();
    } catch (e) {
      throw new Error(
        `Could not start ${MONGO_IMAGE} via testcontainers. ` +
          `This integration test needs a running Docker daemon. ` +
          `Cause: ${(e as Error).message}`
      );
    }
    const url = `mongodb://${container.getHost()}:${container.getMappedPort(MONGO_PORT)}`;
    client = new MongoClient(url);
    await client.connect();
    db = client.db('ilp');

    repo = new MongoDbPeerRepository(url, new ConsoleLogger());
    await repo.init();
  });

  beforeEach(async () => {
    await db.collection('packetCorrelations').deleteMany({});
    await db.collection('paymentSends').deleteMany({});
  });

  after(async () => {
    const results = await Promise.allSettled([
      repo?.destroy(),
      client?.close(),
      container?.stop()
    ]);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure && failure.status === 'rejected') throw failure.reason;
  });

  test("lists a peer's late-fulfilled packets since a time, oldest first", async () => {
    const t0 = new Date('2026-12-15T12:00:00.000Z');
    const at = (seconds: number) => new Date(t0.getTime() + seconds * 1_000);
    await repo.storePacket(outboundPayment('later', 'peer-1', at(20)));
    await repo.storePacket(outboundPayment('earlier', 'peer-1', at(10)));
    await repo.storePacket(outboundPayment('at-since', 'peer-1', at(0)));
    await repo.storePacket(outboundPayment('before', 'peer-1', at(-1)));
    await repo.storePacket(outboundPayment('in-time', 'peer-1'));
    await repo.storePacket(outboundPayment('other-peer', 'peer-2', at(5)));

    const late = await repo.fetchLateFulfilledPackets('peer-1', t0);

    assert.deepEqual(
      late.map((p) => p.packetId),
      ['at-since', 'earlier', 'later']
    );
    const first = late[0];
    assert.ok(first.kind === 'PAYMENT');
    assert.equal(first.amount, '10');
    assert.equal(first.requestId, 'req-at-since');
    assert.ok(first.lateFulfilledAt instanceof Date);
    assert.equal('_id' in first, false);
  });

  test('a packet updated with a late fulfill is listed', async () => {
    const t0 = new Date('2026-12-15T12:00:00.000Z');
    await repo.storePacket(outboundPayment('p1', 'peer-1'));
    assert.deepEqual(await repo.fetchLateFulfilledPackets('peer-1', t0), []);

    await repo.updatePacket(outboundPayment('p1', 'peer-1', t0));

    const late = await repo.fetchLateFulfilledPackets('peer-1', t0);
    assert.deepEqual(
      late.map((p) => p.packetId),
      ['p1']
    );
  });

  test('the late-fulfill index exists', async () => {
    const indexes = await db.collection('packetCorrelations').indexes();
    assert.ok(
      indexes.some(
        (index) => index.key.peerId === 1 && index.key.lateFulfilledAt === 1
      )
    );
  });

  // RZB-2: two commands for one payment can't overwrite each other's send.
  test('a send saved since it was read is not overwritten', async () => {
    await repo.savePaymentSend(paymentSend('pay-1'));
    const a = await repo.fetchPaymentSend('pay-1');
    const b = await repo.fetchPaymentSend('pay-1');
    assert.equal(a?.revision, 1);

    await repo.savePaymentSend({ ...a!, sentAmount: '10' });
    await assert.rejects(
      repo.savePaymentSend({ ...b!, sentAmount: '20' }),
      PaymentSendConflict
    );
    const kept = await repo.fetchPaymentSend('pay-1');
    assert.equal(kept?.sentAmount, '10');
    assert.equal(kept?.revision, 2);
  });

  test('a new send is not saved over one that exists', async () => {
    await repo.savePaymentSend(paymentSend('pay-1'));
    await assert.rejects(
      repo.savePaymentSend(paymentSend('pay-1')),
      PaymentSendConflict
    );
  });

  test('a send saved before sends had revisions is saved once more', async () => {
    const legacy = paymentSend('pay-1');
    await db.collection('paymentSends').insertOne({ ...legacy });
    const read = await repo.fetchPaymentSend('pay-1');
    assert.equal(read?.revision, undefined);

    await repo.savePaymentSend({ ...read!, sentAmount: '10' });
    const saved = await repo.fetchPaymentSend('pay-1');
    assert.equal(saved?.sentAmount, '10');
    assert.equal(saved?.revision, 1);
  });

  test('lists the sends whose backoff ended or whose deadline passed', async () => {
    const now = new Date('2026-12-16T12:00:00.000Z');
    const at = (seconds: number) => new Date(now.getTime() + seconds * 1_000);
    await repo.savePaymentSend(
      paymentSend('backoff-over', { retryAt: at(-1), expiresAt: at(600) })
    );
    await repo.savePaymentSend(
      paymentSend('backing-off', { retryAt: at(1), expiresAt: at(600) })
    );
    await repo.savePaymentSend(
      paymentSend('past-deadline', { expiresAt: at(0) })
    );
    await repo.savePaymentSend(paymentSend('sending', { expiresAt: at(600) }));
    await repo.savePaymentSend(
      paymentSend('packet-lost', {
        expiresAt: at(600),
        inFlight: [inFlightPacket('p1', at(-2))]
      })
    );
    await repo.savePaymentSend(
      paymentSend('packet-expired', {
        expiresAt: at(600),
        inFlight: [inFlightPacket('p2', at(-0.5))]
      })
    );
    await repo.savePaymentSend(
      paymentSend('ended', { expiresAt: at(-60), state: 'FAILED' })
    );

    const woken = await repo.fetchWakeablePaymentSends(now, 100);
    assert.deepEqual(woken.map((send) => send.paymentId).sort(), [
      'backoff-over',
      'packet-lost',
      'past-deadline'
    ]);
    assert.equal((await repo.fetchWakeablePaymentSends(now, 1)).length, 1);
  });
});

function paymentSend(
  paymentId: string,
  overrides: Partial<IPaymentSend> = {}
): IPaymentSend {
  return {
    paymentId,
    paymentIntentId: 'intent-1',
    peerId: 'peer-1',
    requestId: 'req-1',
    destinationIlpAddress: 'test.das.node.token',
    assetCode: 'USD',
    assetScale: 9,
    amount: '100',
    sentAmount: '0',
    deliveredAmount: '0',
    sequence: 0,
    inFlight: [],
    expiresAt: new Date(Date.now() + 600_000),
    state: 'SENDING',
    ...overrides
  };
}

function inFlightPacket(packetId: string, expiresAt: Date) {
  return {
    packetId,
    amount: '10',
    executionCondition: 'condition',
    data: 'data',
    expiresAt: expiresAt.toISOString()
  };
}
