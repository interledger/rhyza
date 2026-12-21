'use strict';

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { status } from '@grpc/grpc-js';
import { IJsonWebKey } from 'common-types-lib';
import { PaymentsClient, isGrpcServiceError } from '../../src';
import { PalClient } from 'pal-client-lib';

function assertGrpcServiceError(err: unknown, expectedCode: status): void {
  assert.ok(isGrpcServiceError(err), 'expected a gRPC ServiceError');
  assert.equal(err.code, expectedCode);
  assert.ok(
    err.details || err.message,
    'expected ServiceError to include a message'
  );
}

describe('Payments Client', () => {
  async function createPaymentIntent(incomingAmount?: number) {
    const id = randomUUID();
    await paymentsClient.createPaymentIntent(
      id,
      receiverWalletAddressId,
      RECEIVER_WALLET_ADDRESS,
      incomingAmount
    );
    return id;
  }

  const PAL_GRPC_URL = process.env['PAL_GRPC_URL'] || '0.0.0.0:50051';
  const PAYMENTS_GRPC_URL = process.env['PAYMENTS_GRPC_URL'] || '0.0.0.0:50052';

  const ASSET_CODE = 'USD';
  const ASSET_SCALE = 2;
  const RECEIVER_WALLET_ADDRESS =
    'http://open-payments-resource-service:3002/payments-client-receiver';
  const PUBLIC_NAME = 'Test Receiver';
  const SENDER_WALLET_ADDRESS =
    'http://open-payments-resource-service:3002/payments-client-sender';
  const SENDER_PUBLIC_NAME = 'Test Sender';
  const RECEIVER_PATH_NAME = 'payments-client-receiver';
  const SENDER_PATH_NAME = 'payments-client-sender';

  let palClient: PalClient;
  let paymentsClient: PaymentsClient;
  let receiverWalletAddressId: string;
  let senderWalletAddressId: string;

  before(async () => {
    palClient = new PalClient(PAL_GRPC_URL);
    await palClient.init();

    // Ensure asset exists
    try {
      await palClient.createAsset(ASSET_CODE, ASSET_SCALE);
    } catch {
      // already exists — fine for reruns
    }

    // Ensure wallet address exists (pathName-only alias, domain null)
    try {
      await palClient.createWalletAddress(
        null,
        RECEIVER_PATH_NAME,
        PUBLIC_NAME,
        ASSET_CODE
      );
    } catch {
      // already exists — fine for reruns
    }

    try {
      await palClient.createWalletAddress(
        null,
        SENDER_PATH_NAME,
        SENDER_PUBLIC_NAME,
        ASSET_CODE
      );
    } catch {
      // already exists — fine for reruns
    }

    const receiverWallet = await palClient.resolveWalletAddressByAlias(
      null,
      RECEIVER_PATH_NAME
    );

    assert.ok(receiverWallet, 'receiver wallet address alias must resolve');

    receiverWalletAddressId = receiverWallet.id;

    const senderWallet = await palClient.resolveWalletAddressByAlias(
      null,
      SENDER_PATH_NAME
    );

    assert.ok(senderWallet, 'sender wallet address alias must resolve');

    senderWalletAddressId = senderWallet.id;

    paymentsClient = new PaymentsClient(PAYMENTS_GRPC_URL);
    await paymentsClient.init();
  });

  after(async () => {
    await paymentsClient.disconnect();
    await palClient.disconnect();
  });

  test('create payment intent (required fields only)', async () => {
    const id = randomUUID();
    const result = await paymentsClient.createPaymentIntent(
      id,
      receiverWalletAddressId,
      RECEIVER_WALLET_ADDRESS
    );

    assert.equal(result.id, id);
    assert.equal(result.receiverWalletAddress, RECEIVER_WALLET_ADDRESS);
    assert.equal(result.state, 'CREATED');
    assert.equal(result.destination, 'LOCAL');
    assert.equal(result.receivedAmount, 0n);
    assert.equal(result.assetCode, ASSET_CODE);
    assert.equal(result.assetScale, ASSET_SCALE);
    assert.equal(result.incomingAmount, undefined);
    assert.ok(result.expiresAt);
    assert.ok(!Number.isNaN(Date.parse(result.expiresAt!)));
    assert.ok(result.createdAt);
    assert.ok(!Number.isNaN(Date.parse(result.createdAt)));
  });

  test('create payment intent (all fields)', async () => {
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 1000 * 60 * 5).toISOString(); // 5 minutes
    const metadata = { description: 'test' };
    const result = await paymentsClient.createPaymentIntent(
      id,
      receiverWalletAddressId,
      RECEIVER_WALLET_ADDRESS,
      100,
      expiresAt,
      metadata
    );

    assert.equal(result.id, id);
    assert.equal(result.receiverWalletAddress, RECEIVER_WALLET_ADDRESS);
    assert.equal(result.state, 'CREATED');
    assert.equal(result.destination, 'LOCAL');
    assert.equal(result.receivedAmount, 0n);
    assert.equal(result.assetCode, ASSET_CODE);
    assert.equal(result.assetScale, ASSET_SCALE);
    assert.equal(result.incomingAmount, 100n);
    assert.ok(result.expiresAt);
    assert.equal(
      new Date(result.expiresAt!).getTime(),
      new Date(expiresAt).getTime()
    );
    assert.ok(result.createdAt);
    assert.ok(!Number.isNaN(Date.parse(result.createdAt)));
  });

  test('duplicate id is rejected', async () => {
    const id = randomUUID();
    await paymentsClient.createPaymentIntent(
      id,
      receiverWalletAddressId,
      RECEIVER_WALLET_ADDRESS
    );

    try {
      await paymentsClient.createPaymentIntent(
        id,
        receiverWalletAddressId,
        RECEIVER_WALLET_ADDRESS
      );
      assert.fail('expected error for duplicate id');
    } catch (e) {
      assertGrpcServiceError(e, status.ALREADY_EXISTS);
    }
  });

  test('invalid uuid is rejected immediately', async () => {
    try {
      await paymentsClient.createPaymentIntent(
        'not-a-uuid',
        receiverWalletAddressId,
        RECEIVER_WALLET_ADDRESS
      );
      assert.fail('expected error for invalid uuid');
    } catch (e) {
      assertGrpcServiceError(e, status.INVALID_ARGUMENT);
    }
  });

  test('unknown wallet address id is rejected', async () => {
    try {
      await paymentsClient.createPaymentIntent(
        randomUUID(),
        randomUUID(), // nonexistent wallet address id
        RECEIVER_WALLET_ADDRESS
      );
      assert.fail('expected error for unknown wallet address');
    } catch (e) {
      assertGrpcServiceError(e, status.NOT_FOUND);
    }
  });

  describe('getPaymentIntent', () => {
    test('returns payment intent', async () => {
      const id = await createPaymentIntent(100);
      const result = await paymentsClient.getPaymentIntent(id);

      assert.equal(result.id, id);
      assert.equal(result.incomingAmount, 100n);
    });

    test('unknown id returns NOT_FOUND ServiceError', async () => {
      try {
        await paymentsClient.getPaymentIntent(randomUUID());
        assert.fail('expected NOT_FOUND ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });
  });

  describe('getQuote', () => {
    test('returns completed quote', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const quoteId = randomUUID();
      const created = await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS
      );

      const result = await paymentsClient.getQuote(paymentIntentId, quoteId);

      assert.equal(result.id, quoteId);
      assert.equal(result.paymentIntentId, paymentIntentId);
      assert.equal(result.state, 'COMPLETED');
      assert.equal(result.senderWalletAddress, SENDER_WALLET_ADDRESS);
      assert.equal(result.senderWalletAddressId, senderWalletAddressId);
      assert.equal(result.debitAmount, created.debitAmount);
      assert.equal(result.receiveAmount, created.receiveAmount);
      assert.equal(result.exchangeRate, created.exchangeRate);
      assert.equal(result.expiresAt, created.expiresAt);
      assert.ok(created.createdAt);
      assert.ok(!Number.isNaN(Date.parse(created.createdAt)));
      assert.equal(result.createdAt, created.createdAt);
      assert.ok(result.createdAt);
      assert.ok(!Number.isNaN(Date.parse(result.createdAt)));
      assert.equal(result.errorName, undefined);
      assert.equal(result.message, undefined);
    });

    test('unknown payment intent id returns NOT_FOUND ServiceError', async () => {
      try {
        await paymentsClient.getQuote(randomUUID(), randomUUID());
        assert.fail('expected NOT_FOUND ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('unknown quote id on an existing payment intent returns NOT_FOUND ServiceError', async () => {
      const paymentIntentId = await createPaymentIntent(100);

      try {
        await paymentsClient.getQuote(paymentIntentId, randomUUID());
        assert.fail('expected NOT_FOUND ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('quote id on a different payment intent returns NOT_FOUND ServiceError', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const otherPaymentIntentId = await createPaymentIntent(100);
      const quoteId = randomUUID();
      await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS
      );

      try {
        await paymentsClient.getQuote(otherPaymentIntentId, quoteId);
        assert.fail('expected NOT_FOUND ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });
  });

  describe('completePaymentIntent', () => {
    test('invalid uuid returns INVALID_ARGUMENT ServiceError', async () => {
      try {
        await paymentsClient.completePaymentIntent('not-a-uuid');
        assert.fail('expected INVALID_ARGUMENT ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.INVALID_ARGUMENT);
      }
    });

    test('unknown id returns NOT_FOUND ServiceError', async () => {
      try {
        await paymentsClient.completePaymentIntent(randomUUID());
        assert.fail('expected NOT_FOUND ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('completes a CREATED local intent', async () => {
      const id = randomUUID();
      const incomingAmount = 100;
      const expiresAt = new Date(Date.now() + 1000 * 60 * 5).toISOString();
      await paymentsClient.createPaymentIntent(
        id,
        receiverWalletAddressId,
        RECEIVER_WALLET_ADDRESS,
        incomingAmount,
        expiresAt
      );

      const result = await paymentsClient.completePaymentIntent(id);

      assert.equal(result.id, id);
      assert.equal(result.state, 'COMPLETED');
      assert.equal(result.receiverWalletAddress, RECEIVER_WALLET_ADDRESS);
      assert.equal(result.destination, 'LOCAL');
      assert.equal(result.receivedAmount, 0n);
      assert.equal(result.assetCode, ASSET_CODE);
      assert.equal(result.assetScale, ASSET_SCALE);
      assert.equal(result.incomingAmount, BigInt(incomingAmount));
      assert.ok(result.expiresAt);
      assert.equal(
        new Date(result.expiresAt!).getTime(),
        new Date(expiresAt).getTime()
      );
    });

    test('completing an already COMPLETED intent returns FAILED_PRECONDITION ServiceError', async () => {
      const id = await createPaymentIntent();
      await paymentsClient.completePaymentIntent(id);

      try {
        await paymentsClient.completePaymentIntent(id);
        assert.fail('expected FAILED_PRECONDITION ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.FAILED_PRECONDITION);
      }
    });
  });

  describe('createQuote', () => {
    test('create quote with debitAmount', async () => {
      const paymentIntentId = await createPaymentIntent();
      const quoteId = randomUUID();
      const result = await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        100
      );

      assert.ok(result);
      assert.equal(result.id, quoteId);
      assert.ok(result.createdAt);
      assert.ok(!Number.isNaN(Date.parse(result.createdAt)));
    });

    test('create quote with receiveAmount', async () => {
      const paymentIntentId = await createPaymentIntent();
      const quoteId = randomUUID();
      const result = await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      assert.ok(result);
      assert.equal(result.id, quoteId);
      assert.ok(result.createdAt);
      assert.ok(!Number.isNaN(Date.parse(result.createdAt)));
    });

    test('create quote using incomingAmount', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const quoteId = randomUUID();
      const result = await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS
      );

      assert.ok(result);
      assert.equal(result.id, quoteId);
      assert.ok(result.createdAt);
      assert.ok(!Number.isNaN(Date.parse(result.createdAt)));
    });

    test('duplicate quote id is rejected', async () => {
      const paymentIntentId = await createPaymentIntent();
      const quoteId = randomUUID();
      await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        100
      );

      try {
        await paymentsClient.createQuote(
          quoteId,
          { paymentIntentId },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS,
          100
        );
        assert.fail('expected error for duplicate quote id');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('unknown payment intent id is rejected', async () => {
      try {
        await paymentsClient.createQuote(
          randomUUID(),
          { paymentIntentId: randomUUID() },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS,
          100
        );
        assert.fail('expected error for unknown incoming payment');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('quote by url without openPaymentsUrl throws FAILED_PRECONDITION ServiceError', async () => {
      const clientWithoutUrl = new PaymentsClient(PAYMENTS_GRPC_URL);
      await clientWithoutUrl.init();
      try {
        await clientWithoutUrl.createQuote(
          randomUUID(),
          {
            paymentIntentUrl: 'https://remote.example.com/incoming-payments/123'
          },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS
        );
        assert.fail('expected FAILED_PRECONDITION ServiceError');
      } catch (e) {
        assert.ok(isGrpcServiceError(e));
        assert.equal(e.code, status.FAILED_PRECONDITION);
        assert.equal(e.name, 'OpenPaymentsUrlNotConfigured');
      } finally {
        await clientWithoutUrl.disconnect();
      }
    });

    test('unknown sender wallet address id is rejected', async () => {
      const paymentIntentId = await createPaymentIntent();
      try {
        await paymentsClient.createQuote(
          randomUUID(),
          { paymentIntentId },
          randomUUID(),
          SENDER_WALLET_ADDRESS,
          100
        );
        assert.fail('expected error for unknown wallet address');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });
  });

  describe('createPayment', () => {
    test('create payment with quoteId', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const quoteId = randomUUID();
      await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS
      );

      const paymentId = randomUUID();
      const result = await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        quoteId
      );

      assert.ok(result);
      assert.equal(result.id, paymentId);
      assert.equal(result.paymentIntentId, paymentIntentId);
    });

    test('create payment with debitAmount', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const paymentId = randomUUID();
      const result = await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      assert.ok(result);
      assert.equal(result.id, paymentId);
      assert.equal(result.paymentIntentId, paymentIntentId);
    });

    test('create payment with grantId', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const paymentId = randomUUID();
      const result = await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined, // quoteId
        100,
        undefined, // createdAt
        'grant-1'
      );

      assert.equal(result.id, paymentId);
    });

    test('duplicate id is rejected', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const paymentId = randomUUID();
      await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      try {
        await paymentsClient.createPayment(
          paymentId,
          { paymentIntentId },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS,
          undefined,
          100
        );
        assert.fail('expected error for duplicate id');
      } catch (e) {
        assertGrpcServiceError(e, status.ALREADY_EXISTS);
      }
    });

    test('unknown payment intent id is rejected', async () => {
      try {
        await paymentsClient.createPayment(
          randomUUID(),
          { paymentIntentId: randomUUID() },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS,
          undefined,
          100
        );
        assert.fail('expected error for unknown incoming payment');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('unknown wallet address id is rejected', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      try {
        await paymentsClient.createPayment(
          randomUUID(),
          { paymentIntentId },
          randomUUID(),
          SENDER_WALLET_ADDRESS,
          undefined,
          100
        );
        assert.fail('expected error for unknown wallet address');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('url without configured openPaymentsUrl is rejected', async () => {
      const clientWithoutUrl = new PaymentsClient(PAYMENTS_GRPC_URL);
      try {
        await clientWithoutUrl.createPayment(
          randomUUID(),
          { paymentIntentUrl: 'https://other.example.com/incoming/abc' },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS,
          undefined,
          100
        );
        assert.fail('expected error for unconfigured openPaymentsUrl');
      } catch (e) {
        assertGrpcServiceError(e, status.FAILED_PRECONDITION);
        assert.equal((e as Error).name, 'OpenPaymentsUrlNotConfigured');
      }
    });
  });

  describe('approvePayment', () => {
    test('approve payment', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const paymentId = randomUUID();
      await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      const result = await paymentsClient.approvePayment(
        paymentIntentId,
        paymentId
      );

      assert.ok(result);
      assert.equal(result.id, paymentId);
    });

    test('duplicate approval is rejected', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const paymentId = randomUUID();
      await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      await paymentsClient.approvePayment(paymentIntentId, paymentId);

      try {
        await paymentsClient.approvePayment(paymentIntentId, paymentId);
        assert.fail('expected error for duplicate approval');
      } catch (e) {
        assertGrpcServiceError(e, status.FAILED_PRECONDITION);
      }
    });

    test('unknown payment id is rejected', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      try {
        await paymentsClient.approvePayment(paymentIntentId, randomUUID());
        assert.fail('expected error for unknown payment');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('unknown payment intent id is rejected', async () => {
      const paymentIntentId = await createPaymentIntent(100);
      const paymentId = randomUUID();
      await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      try {
        await paymentsClient.approvePayment(randomUUID(), paymentId);
        assert.fail('expected error for unknown payment intent');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });
  });

  describe('getPaymentIntentsPage', () => {
    // Fresh wallet address per test run so pagination assertions are
    // isolated from data left behind by earlier runs.
    const PAGE_RECEIVER_PATH = `page-receiver-${randomUUID()}`;
    const PAGE_RECEIVER_ADDRESS = `http://open-payments-resource-service:3002/${PAGE_RECEIVER_PATH}`;
    let pageReceiverWalletAddressId: string;
    const intentIds: string[] = [];

    before(async () => {
      await palClient.createWalletAddress(
        null,
        PAGE_RECEIVER_PATH,
        'Page Receiver',
        ASSET_CODE
      );

      const wallet = await palClient.resolveWalletAddressByAlias(
        null,
        PAGE_RECEIVER_PATH
      );
      assert.ok(wallet, 'page receiver wallet address alias must resolve');
      pageReceiverWalletAddressId = wallet.id;

      for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        await paymentsClient.createPaymentIntent(
          id,
          pageReceiverWalletAddressId,
          PAGE_RECEIVER_ADDRESS,
          100
        );
        intentIds.push(id);
      }
    });

    test('walks forward through all intents without gaps or duplicates', async () => {
      const page1 = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: pageReceiverWalletAddressId,
        first: 2
      });
      assert.equal(page1.items.length, 2);
      assert.equal(page1.pagination.hasNextPage, true);
      assert.equal(page1.pagination.hasPreviousPage, false);
      assert.ok(page1.pagination.startCursor);
      assert.ok(page1.pagination.endCursor);
      assert.notEqual(page1.pagination.startCursor, page1.items[0].id);

      const page2 = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: pageReceiverWalletAddressId,
        first: 2,
        cursor: page1.pagination.endCursor
      });
      assert.equal(page2.items.length, 2);
      assert.equal(page2.pagination.hasNextPage, true);
      assert.equal(page2.pagination.hasPreviousPage, true);

      const page3 = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: pageReceiverWalletAddressId,
        first: 2,
        cursor: page2.pagination.endCursor
      });
      assert.equal(page3.items.length, 1);
      assert.equal(page3.pagination.hasNextPage, false);
      assert.equal(page3.pagination.hasPreviousPage, true);

      const walked = [...page1.items, ...page2.items, ...page3.items];
      assert.equal(walked.length, 5);
      assert.deepEqual(
        new Set(walked.map((intent) => intent.id)),
        new Set(intentIds)
      );
      for (const intent of walked) {
        assert.ok(intent.createdAt, 'expected createdAt on page items');
      }
    });

    test('walks backward with last + cursor', async () => {
      const forward = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: pageReceiverWalletAddressId,
        first: 5
      });
      assert.equal(forward.items.length, 5);

      const backward = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: pageReceiverWalletAddressId,
        last: 2,
        cursor: forward.pagination.endCursor
      });
      assert.equal(backward.items.length, 2);
      // the two items immediately before the boundary, still ascending
      assert.deepEqual(
        backward.items.map((intent) => intent.id),
        forward.items.slice(2, 4).map((intent) => intent.id)
      );
      assert.equal(backward.pagination.hasNextPage, true);
      assert.equal(backward.pagination.hasPreviousPage, true);
    });

    test('first and last together are rejected', async () => {
      try {
        await paymentsClient.getPaymentIntentsPage({
          first: 1,
          last: 1,
          cursor: intentIds[0]
        });
        assert.fail('expected INVALID_ARGUMENT ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.INVALID_ARGUMENT);
      }
    });

    test('last without cursor is rejected', async () => {
      try {
        await paymentsClient.getPaymentIntentsPage({ last: 1 });
        assert.fail('expected INVALID_ARGUMENT ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.INVALID_ARGUMENT);
      }
    });

    test('unknown cursor is rejected', async () => {
      try {
        await paymentsClient.getPaymentIntentsPage({
          walletAddressId: pageReceiverWalletAddressId,
          cursor: randomUUID(),
          first: 2
        });
        assert.fail('expected INVALID_ARGUMENT ServiceError');
      } catch (e) {
        assertGrpcServiceError(e, status.INVALID_ARGUMENT);
      }
    });

    test('filtering by an unknown wallet address returns an empty page', async () => {
      const page = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: randomUUID(),
        first: 10
      });
      assert.equal(page.items.length, 0);
      assert.equal(page.pagination.hasNextPage, false);
      assert.equal(page.pagination.hasPreviousPage, false);
      assert.equal(page.pagination.startCursor, undefined);
      assert.equal(page.pagination.endCursor, undefined);
    });
  });

  describe('getPaymentsPage', () => {
    // Fresh sender wallet address per test run isolates these payments.
    const PAGE_SENDER_PATH = `page-sender-${randomUUID()}`;
    const PAGE_SENDER_ADDRESS = `http://open-payments-resource-service:3002/${PAGE_SENDER_PATH}`;
    let pageSenderWalletAddressId: string;
    const paymentIds: string[] = [];
    let firstIntentId: string;

    before(async () => {
      await palClient.createWalletAddress(
        null,
        PAGE_SENDER_PATH,
        'Page Sender',
        ASSET_CODE
      );

      const wallet = await palClient.resolveWalletAddressByAlias(
        null,
        PAGE_SENDER_PATH
      );
      assert.ok(wallet, 'page sender wallet address alias must resolve');
      pageSenderWalletAddressId = wallet.id;

      // three payments across two intents
      firstIntentId = await createPaymentIntent(100);
      const secondIntentId = await createPaymentIntent(100);
      for (const intentId of [firstIntentId, firstIntentId, secondIntentId]) {
        const paymentId = randomUUID();
        await paymentsClient.createPayment(
          paymentId,
          { paymentIntentId: intentId },
          pageSenderWalletAddressId,
          PAGE_SENDER_ADDRESS,
          undefined, // quoteId
          100
        );
        paymentIds.push(paymentId);
      }
    });

    test('walks forward through all payments with hydrated amounts', async () => {
      const page1 = await paymentsClient.getPaymentsPage({
        walletAddressId: pageSenderWalletAddressId,
        first: 2
      });
      assert.equal(page1.items.length, 2);
      assert.equal(page1.pagination.hasNextPage, true);
      assert.equal(page1.pagination.hasPreviousPage, false);

      const page2 = await paymentsClient.getPaymentsPage({
        walletAddressId: pageSenderWalletAddressId,
        first: 2,
        cursor: page1.pagination.endCursor
      });
      assert.equal(page2.items.length, 1);
      assert.equal(page2.pagination.hasNextPage, false);
      assert.equal(page2.pagination.hasPreviousPage, true);

      const walked = [...page1.items, ...page2.items];
      assert.deepEqual(
        new Set(walked.map((payment) => payment.id)),
        new Set(paymentIds)
      );

      for (const payment of walked) {
        assert.equal(payment.senderWalletAddressId, pageSenderWalletAddressId);
        assert.ok(payment.createdAt, 'expected createdAt on page items');
        // debit/sent amounts in the sender-side asset
        assert.deepEqual(payment.debitAmount, {
          value: 100n,
          assetCode: ASSET_CODE,
          assetScale: ASSET_SCALE
        });
        assert.equal(payment.sentAmount.value, 0n);
        assert.equal(payment.sentAmount.assetCode, ASSET_CODE);
        // receiveAmount hydrated with the parent intent's (receive-side)
        assert.ok(
          payment.receiveAmount,
          'expected receiveAmount on page items'
        );
        assert.equal(payment.receiveAmount.assetCode, ASSET_CODE);
        assert.equal(payment.receiveAmount.assetScale, ASSET_SCALE);
        // LOCAL parent intents have no remote url
        assert.equal(payment.remotePaymentIntentUrl, undefined);
      }
    });

    test('filters by paymentIntentId', async () => {
      const page = await paymentsClient.getPaymentsPage({
        walletAddressId: pageSenderWalletAddressId,
        paymentIntentId: firstIntentId,
        first: 10
      });
      assert.equal(page.items.length, 2);
      for (const payment of page.items) {
        assert.equal(payment.paymentIntentId, firstIntentId);
      }
    });
  });

  describe('client filter', () => {
    const WALLET_CLIENT = 'https://client.example/alice';
    const OTHER_WALLET_CLIENT = 'https://client.example/bob';
    const keyClient: IJsonWebKey = {
      kty: 'OKP',
      kid: 'key-1',
      alg: 'EdDSA',
      crv: 'Ed25519',
      x: 'client-key-x'
    };
    const sameXDifferentKid: IJsonWebKey = { ...keyClient, kid: 'key-2' };
    const otherKey: IJsonWebKey = { ...keyClient, x: 'other-key-x' };

    const CLIENT_RECEIVER_PATH = `client-receiver-${randomUUID()}`;
    const CLIENT_RECEIVER_ADDRESS = `http://open-payments-resource-service:3002/${CLIENT_RECEIVER_PATH}`;
    let clientReceiverWalletAddressId: string;

    before(async () => {
      await palClient.createWalletAddress(
        null,
        CLIENT_RECEIVER_PATH,
        'Client Receiver',
        ASSET_CODE
      );
      const wallet = await palClient.resolveWalletAddressByAlias(
        null,
        CLIENT_RECEIVER_PATH
      );
      assert.ok(wallet, 'client receiver wallet address alias must resolve');
      clientReceiverWalletAddressId = wallet.id;
    });

    async function createClientIntent(client?: string | IJsonWebKey) {
      const id = randomUUID();
      await paymentsClient.createPaymentIntent(
        id,
        clientReceiverWalletAddressId,
        CLIENT_RECEIVER_ADDRESS,
        100,
        undefined,
        undefined,
        client
      );
      return id;
    }

    test('reads a payment intent only for the wallet-address client that created it', async () => {
      const id = await createClientIntent(WALLET_CLIENT);

      const found = await paymentsClient.getPaymentIntent(id, WALLET_CLIENT);
      assert.equal(found.id, id);

      const unfiltered = await paymentsClient.getPaymentIntent(id);
      assert.equal(unfiltered.id, id);

      try {
        await paymentsClient.getPaymentIntent(id, OTHER_WALLET_CLIENT);
        assert.fail('expected NOT_FOUND for a different client');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('reads a payment intent for any key with the same x and rejects a different x', async () => {
      const id = await createClientIntent(keyClient);

      const found = await paymentsClient.getPaymentIntent(
        id,
        sameXDifferentKid
      );
      assert.equal(found.id, id);

      try {
        await paymentsClient.getPaymentIntent(id, otherKey);
        assert.fail('expected NOT_FOUND for a key with a different x');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }

      try {
        await paymentsClient.getPaymentIntent(id, WALLET_CLIENT);
        assert.fail('expected NOT_FOUND for a wallet-address client');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('reads a quote only for the client that created it', async () => {
      const paymentIntentId = await createClientIntent();
      const quoteId = randomUUID();
      await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        100,
        undefined,
        undefined,
        keyClient
      );

      const found = await paymentsClient.getQuote(
        paymentIntentId,
        quoteId,
        sameXDifferentKid
      );
      assert.equal(found.id, quoteId);

      try {
        await paymentsClient.getQuote(paymentIntentId, quoteId, otherKey);
        assert.fail('expected NOT_FOUND for a key with a different x');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('reads a payment only for the client that created it', async () => {
      const paymentIntentId = await createClientIntent();
      const paymentId = randomUUID();
      await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100,
        undefined,
        undefined,
        undefined,
        WALLET_CLIENT
      );

      const found = await paymentsClient.getPayment(
        paymentIntentId,
        paymentId,
        WALLET_CLIENT
      );
      assert.equal(found.id, paymentId);

      try {
        await paymentsClient.getPayment(
          paymentIntentId,
          paymentId,
          OTHER_WALLET_CLIENT
        );
        assert.fail('expected NOT_FOUND for a different client');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('pages payment intents by client and rejects a cursor whose client x differs', async () => {
      const walletIntentId = await createClientIntent(WALLET_CLIENT);
      const keyIntentId = await createClientIntent(keyClient);

      const walletPage = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: clientReceiverWalletAddressId,
        client: WALLET_CLIENT,
        first: 10
      });
      assert.ok(
        walletPage.items.some((intent) => intent.id === walletIntentId)
      );
      assert.ok(!walletPage.items.some((intent) => intent.id === keyIntentId));

      const keyPage = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: clientReceiverWalletAddressId,
        client: keyClient,
        first: 10
      });
      assert.ok(keyPage.pagination.endCursor);

      const continued = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: clientReceiverWalletAddressId,
        client: sameXDifferentKid,
        first: 10,
        cursor: keyPage.pagination.endCursor
      });
      assert.equal(continued.pagination.hasPreviousPage, true);

      try {
        await paymentsClient.getPaymentIntentsPage({
          walletAddressId: clientReceiverWalletAddressId,
          client: otherKey,
          first: 10,
          cursor: keyPage.pagination.endCursor
        });
        assert.fail(
          'expected INVALID_ARGUMENT for a cursor with a different x'
        );
      } catch (e) {
        assertGrpcServiceError(e, status.INVALID_ARGUMENT);
      }
    });

    test('pages payments by client and rejects a cursor for a different client', async () => {
      const paymentIntentId = await createClientIntent();
      const walletPaymentId = randomUUID();
      const keyPaymentId = randomUUID();
      for (const [id, client] of [
        [walletPaymentId, WALLET_CLIENT],
        [keyPaymentId, keyClient]
      ] as const) {
        await paymentsClient.createPayment(
          id,
          { paymentIntentId },
          senderWalletAddressId,
          SENDER_WALLET_ADDRESS,
          undefined,
          100,
          undefined,
          undefined,
          undefined,
          client
        );
      }

      const page = await paymentsClient.getPaymentsPage({
        paymentIntentId,
        client: WALLET_CLIENT,
        first: 10
      });
      assert.deepEqual(
        page.items.map((payment) => payment.id),
        [walletPaymentId]
      );
      assert.ok(page.pagination.endCursor);

      try {
        await paymentsClient.getPaymentsPage({
          paymentIntentId,
          client: OTHER_WALLET_CLIENT,
          first: 10,
          cursor: page.pagination.endCursor
        });
        assert.fail(
          'expected INVALID_ARGUMENT for a cursor with a different client'
        );
      } catch (e) {
        assertGrpcServiceError(e, status.INVALID_ARGUMENT);
      }
    });

    test('hides a payment intent with no client when the read sets a client', async () => {
      const id = await createClientIntent();

      const unfiltered = await paymentsClient.getPaymentIntent(id);
      assert.equal(unfiltered.id, id);

      try {
        await paymentsClient.getPaymentIntent(id, WALLET_CLIENT);
        assert.fail('expected NOT_FOUND for a payment intent with no client');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }

      const page = await paymentsClient.getPaymentIntentsPage({
        walletAddressId: clientReceiverWalletAddressId,
        client: WALLET_CLIENT,
        first: 10
      });
      assert.equal(
        page.items.some((intent) => intent.id === id),
        false
      );
    });

    test('hides a quote with no client when the read sets a client', async () => {
      const paymentIntentId = await createClientIntent();
      const quoteId = randomUUID();
      await paymentsClient.createQuote(
        quoteId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        100
      );

      const unfiltered = await paymentsClient.getQuote(
        paymentIntentId,
        quoteId
      );
      assert.equal(unfiltered.id, quoteId);

      try {
        await paymentsClient.getQuote(paymentIntentId, quoteId, WALLET_CLIENT);
        assert.fail('expected NOT_FOUND for a quote with no client');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }
    });

    test('hides a payment with no client when the read sets a client', async () => {
      const paymentIntentId = await createClientIntent();
      const paymentId = randomUUID();
      await paymentsClient.createPayment(
        paymentId,
        { paymentIntentId },
        senderWalletAddressId,
        SENDER_WALLET_ADDRESS,
        undefined,
        100
      );

      const unfiltered = await paymentsClient.getPayment(
        paymentIntentId,
        paymentId
      );
      assert.equal(unfiltered.id, paymentId);

      try {
        await paymentsClient.getPayment(
          paymentIntentId,
          paymentId,
          WALLET_CLIENT
        );
        assert.fail('expected NOT_FOUND for a payment with no client');
      } catch (e) {
        assertGrpcServiceError(e, status.NOT_FOUND);
      }

      const page = await paymentsClient.getPaymentsPage({
        paymentIntentId,
        client: WALLET_CLIENT,
        first: 10
      });
      assert.equal(
        page.items.some((payment) => payment.id === paymentId),
        false
      );
    });
  });
});
