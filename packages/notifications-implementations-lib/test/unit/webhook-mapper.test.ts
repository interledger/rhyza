import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Notification, NotificationType } from 'notifications-domain-lib';
import {
  PaymentFailedPayload,
  PaymentIntentExpiredPayload
} from 'payments-public-types-lib';
import { notificationToWebhookBody } from '../../src/webhook-mapper';

test('maps a failed payment to a payment.failed webhook body', () => {
  const createdAt = new Date().toISOString();
  const payload: PaymentFailedPayload = {
    id: randomUUID(),
    paymentIntentId: randomUUID(),
    senderWalletAddress: 'https://wallet.example/alice',
    senderWalletAddressId: randomUUID(),
    debitAmount: '1000',
    receiveAmount: '900',
    sentAmount: '0',
    state: 'FAILED',
    createdAt,
    assetCode: 'USD',
    assetScale: 2,
    receiveAssetCode: 'EUR',
    receiveAssetScale: 2,
    reason: 'Insufficient funds'
  };
  const notification = new Notification(
    randomUUID(),
    NotificationType.PaymentFailed,
    { data: payload }
  );

  const body = notificationToWebhookBody(notification);

  assert.deepEqual(body, {
    id: notification.id,
    type: NotificationType.PaymentFailed,
    data: {
      id: payload.id,
      paymentIntentId: payload.paymentIntentId,
      walletAddressId: payload.senderWalletAddressId,
      createdAt,
      debitAmount: { value: '1000', assetCode: 'USD', assetScale: 2 },
      sentAmount: { value: '0', assetCode: 'USD', assetScale: 2 },
      receiveAmount: { value: '900', assetCode: 'EUR', assetScale: 2 },
      state: 'FAILED',
      failReason: 'Insufficient funds'
    }
  });
});

test('omits failReason when the payment failed without a reason', () => {
  const notification = new Notification(
    randomUUID(),
    NotificationType.PaymentFailed,
    {
      data: {
        id: randomUUID(),
        paymentIntentId: randomUUID(),
        senderWalletAddress: 'https://wallet.example/alice',
        senderWalletAddressId: randomUUID(),
        debitAmount: '1000',
        receiveAmount: null,
        sentAmount: '0',
        state: 'FAILED',
        createdAt: new Date().toISOString(),
        assetCode: 'USD',
        assetScale: 2,
        receiveAssetCode: 'USD',
        receiveAssetScale: 2
      } satisfies PaymentFailedPayload
    }
  );

  const body = notificationToWebhookBody(notification);

  assert.equal('failReason' in body.data, false);
});

test('maps an expired payment intent to a payment_intent.expired webhook body with what it received', () => {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const expiresAt = new Date('2026-01-02T00:00:00.000Z');
  const payload: PaymentIntentExpiredPayload = {
    id: randomUUID(),
    createdAt,
    expiresAt,
    incomingAmount: '1000',
    receivedAmount: '400',
    state: 'EXPIRED',
    receiverWalletAddress: 'https://wallet.example/alice',
    receiverWalletAddressId: randomUUID(),
    destination: 'LOCAL',
    assetCode: 'USD',
    assetScale: 2,
    metadata: { description: 'invoice 7' }
  };
  const notification = new Notification(
    randomUUID(),
    NotificationType.PaymentIntentExpired,
    { data: payload }
  );

  const body = notificationToWebhookBody(notification);

  assert.deepEqual(body, {
    id: notification.id,
    type: 'payment_intent.expired',
    data: {
      id: payload.id,
      walletAddressId: payload.receiverWalletAddressId,
      createdAt,
      expiresAt,
      receivedAmount: { value: '400', assetCode: 'USD', assetScale: 2 },
      incomingAmount: { value: '1000', assetCode: 'USD', assetScale: 2 },
      state: 'EXPIRED',
      metadata: { description: 'invoice 7' }
    }
  });
});
