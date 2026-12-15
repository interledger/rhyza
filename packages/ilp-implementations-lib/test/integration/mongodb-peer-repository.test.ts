'use strict';

import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Db, MongoClient } from 'mongodb';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { ConsoleLogger } from 'common-types-lib';
import { IPacketCorrelation } from 'ilp-domain-lib';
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
});
