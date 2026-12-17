'use strict';

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { ConsoleLogger } from 'common-types-lib';
import {
  IInboundPayment,
  IPaymentIntent,
  IRefusedInboundPacket,
  PaymentIntent
} from 'payments-domain-lib';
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
      ledgerTransferId: randomUUID(),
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

  test('keeps the ledger transfer id from validation until the payment fails', async () => {
    const { id, paymentIntentId, ledgerTransferId } =
      await roundTrip(undefined);
    assert.ok(ledgerTransferId);

    await repo.storeFailedInboundPayments([
      { inboundPayments: [{ id, state: 'FAILED', failReason: 'not sent' }] }
    ]);

    const [intent] = await repo.fetchByIdsWithPayments([paymentIntentId]);
    const [stored] = intent.inboundPayments;
    assert.equal(stored.state, 'FAILED');
    assert.equal(stored.failReason, 'not sent');
    assert.equal(stored.ledgerTransferId, ledgerTransferId);
  });

  test('keeps the first refusal of a packet, and finds it by its packet', async () => {
    const refused: IRefusedInboundPacket = {
      paymentIntentId: randomUUID(),
      packetId: randomUUID(),
      peerId: 'peer-1',
      inboundPaymentId: randomUUID(),
      refusal: {
        errorName: 'RatesError',
        errorType: 'Internal',
        message: 'no rate',
        overIncomingAmount: undefined
      },
      createdAt: new Date()
    };
    await repo.storeRefusedInboundPackets([refused]);
    await repo.storeRefusedInboundPackets([
      { ...refused, inboundPaymentId: randomUUID() }
    ]);

    const { overIncomingAmount, ...refusal } = refused.refusal;
    assert.equal(overIncomingAmount, undefined);
    assert.deepEqual(await repo.fetchRefusedInboundPackets([refused]), [
      { ...refused, refusal }
    ]);
    assert.deepEqual(
      await repo.fetchRefusedInboundPackets([{ ...refused, peerId: 'peer-2' }]),
      []
    );
    assert.deepEqual(await repo.fetchRefusedInboundPackets([]), []);
  });

  // The driver hands back a stored bigint as a number unless told otherwise.
  // Past 2^53 a number can't hold it.
  for (const amount of [100n, 2n ** 60n + 1n]) {
    test(`reads every amount back as a bigint: ${amount}`, async () => {
      const id = randomUUID();
      const party = {
        senderWalletAddress: 'domain.com/bob',
        senderWalletAddressId: 'wallet-2',
        createdAt: new Date()
      };
      const intent: IPaymentIntent = {
        id,
        receivedAmount: amount,
        receiverWalletAddress: 'domain.com/alice',
        receiverWalletAddressId: 'wallet-1',
        assetCode: 'USD',
        assetScale: 2,
        state: 'CREATED',
        destination: 'LOCAL',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        incomingAmount: amount,
        quotes: [
          {
            ...party,
            id: randomUUID(),
            state: 'PENDING',
            debitAmount: amount,
            route: {
              peerId: 'peer-1',
              peerAssetCode: 'USD',
              peerAssetScale: 2,
              sourceAmount: amount,
              senderAssetCode: 'USD'
            }
          },
          {
            ...party,
            id: randomUUID(),
            state: 'COMPLETED',
            debitAmount: amount,
            receiveAmount: amount,
            exchangeRate: 1,
            expiresAt: new Date()
          }
        ],
        sentPayments: [
          {
            ...party,
            id: randomUUID(),
            state: 'CREATED',
            destination: 'LOCAL',
            paymentIntentId: id,
            assetCode: 'USD',
            assetScale: 2,
            debitAmount: amount,
            receiveAmount: amount,
            sentAmount: amount
          }
        ],
        inboundPayments: [
          {
            id: randomUUID(),
            state: 'VALIDATED',
            paymentIntentId: id,
            packetId: randomUUID(),
            ledgerTransferId: randomUUID(),
            peerId: 'peer-1',
            peerAssetCode: 'USD',
            peerAssetScale: 2,
            sourceAmount: amount,
            receiveAmount: amount,
            createdAt: new Date()
          }
        ]
      };
      await repo.storeMany([intent]);
      await repo.storeSentPayments([
        { paymentIds: [intent.sentPayments[0].id], paymentIntent: intent }
      ]);
      await repo.storeInboundPayments([
        {
          inboundPaymentIds: [intent.inboundPayments[0].id],
          paymentIntent: intent
        }
      ]);

      const [stored] = await repo.fetchByIdsWithPayments([id]);

      const [pending, completed] = stored.quotes;
      assert.ok(pending.state === 'PENDING' && completed.state === 'COMPLETED');
      const [sent] = stored.sentPayments;
      const [inbound] = stored.inboundPayments;
      assert.deepStrictEqual(
        {
          incomingAmount: stored.incomingAmount,
          receivedAmount: stored.receivedAmount,
          pendingDebit: pending.debitAmount,
          pendingSource: pending.route?.sourceAmount,
          completedDebit: completed.debitAmount,
          completedReceive: completed.receiveAmount,
          sentDebit: sent.debitAmount,
          sentReceive: sent.receiveAmount,
          sentAmount: sent.sentAmount,
          inboundSource: inbound.sourceAmount,
          inboundReceive: inbound.receiveAmount
        },
        {
          incomingAmount: amount,
          receivedAmount: amount,
          pendingDebit: amount,
          pendingSource: amount,
          completedDebit: amount,
          completedReceive: amount,
          sentDebit: amount,
          sentReceive: amount,
          sentAmount: amount,
          inboundSource: amount,
          inboundReceive: amount
        }
      );
      // A side the quote doesn't fix stays absent.
      assert.ok(pending.receiveAmount == null);
      assert.equal(stored.assetScale, 2);
    });
  }

  test('a stored payment intent takes a packet that fits and refuses one that does not', async () => {
    const id = randomUUID();
    const add = (intent: PaymentIntent, sourceAmount: bigint) =>
      intent.addInboundPayment({
        id: randomUUID(),
        packetId: randomUUID(),
        ledgerTransferId: randomUUID(),
        peerId: 'peer-1',
        peerAssetCode: 'USD',
        peerAssetScale: 2,
        sourceAmount,
        streamRef: 'connection-a:1'
      });
    await repo.storeMany([
      {
        id,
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
        inboundPayments: []
      }
    ]);
    const load = async () =>
      PaymentIntent.fromObject((await repo.fetchByIdsWithPayments([id]))[0]);

    const first = await load();
    const { id: inboundId } = add(first, 600n);
    await repo.storeInboundPayments([
      { inboundPaymentIds: [inboundId], paymentIntent: first.toObject() }
    ]);

    const second = await load();
    assert.throws(() => add(second, 401n), {
      name: 'IncomingAmountExceededError'
    });
    assert.deepEqual(second.streamTotals('connection-a:1'), {
      totalReceived: 0n,
      receiveMax: 1000n
    });
    add(second, 400n);
  });
});
