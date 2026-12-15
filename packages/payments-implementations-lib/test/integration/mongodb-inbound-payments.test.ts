'use strict';

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { ConsoleLogger } from 'common-types-lib';
import { IInboundPayment, IPaymentIntent } from 'payments-domain-lib';
import { MongoDbPaymentIntentRepo } from '../../src';

const MONGO_IMAGE = 'mongo:8';
const MONGO_PORT = 27017;

describe('MongoDbPaymentIntentRepo inbound payments', () => {
  let container: StartedTestContainer;
  let repo: MongoDbPaymentIntentRepo;

  before(async () => {
    container = await new GenericContainer(MONGO_IMAGE)
      .withExposedPorts(MONGO_PORT)
      .start();
    repo = new MongoDbPaymentIntentRepo(
      `mongodb://${container.getHost()}:${container.getMappedPort(MONGO_PORT)}`,
      new ConsoleLogger()
    );
    await repo.init();
  });

  after(async () => {
    await repo?.destroy();
    await container?.stop();
  });

  async function roundTrip(
    streamRef: string | undefined
  ): Promise<IInboundPayment> {
    const intentId = randomUUID();
    const inboundPayment: IInboundPayment = {
      id: randomUUID(),
      state: 'VALIDATED',
      paymentIntentId: intentId,
      packetId: randomUUID(),
      peerId: 'peer-1',
      peerAssetCode: 'USD',
      peerAssetScale: 2,
      sourceAmount: 100n,
      receiveAmount: 100n,
      createdAt: new Date(),
      streamRef
    };
    const intent: IPaymentIntent = {
      id: intentId,
      receivedAmount: 0n,
      receiverWalletAddress: 'domain.com/alice',
      receiverWalletAddressId: 'wallet-1',
      assetCode: 'USD',
      assetScale: 2,
      state: 'CREATED',
      destination: 'LOCAL',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      incomingAmount: 1000n,
      quotes: [],
      sentPayments: [],
      inboundPayments: [inboundPayment]
    };
    await repo.storeMany([intent]);
    await repo.storeInboundPayments([
      { inboundPaymentIds: [inboundPayment.id], paymentIntent: intent }
    ]);
    const [stored] = await repo.fetchByIdsWithPayments([intentId]);
    assert.equal(stored.inboundPayments.length, 1);
    return stored.inboundPayments[0];
  }

  test('keeps the stream an inbound payment paid into', async () => {
    assert.equal(
      (await roundTrip('connection-a:1')).streamRef,
      'connection-a:1'
    );
  });

  test('reads back undefined, not null, when it named no stream', async () => {
    assert.equal((await roundTrip(undefined)).streamRef, undefined);
  });
});
