import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Notification, NotificationType } from 'notifications-domain-lib';
import { PaymentFailedPayload } from 'payments-public-types-lib';
import { notificationToWebhookBody } from '../src/webhook-mapper';

describe('notificationToWebhookBody', () => {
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

  test('maps card_authorization.requested', () => {
    const id = randomUUID();
    const grantId = randomUUID();
    const cardAuthorization = {
      tlvData: '9F02060000000001009F1A020840',
      requestId: randomUUID(),
      pinBlock: 'pin-block',
      pwk: { key: 'key', kvc: 'kvc', iv: 'iv' }
    };
    const notification = new Notification(
      id,
      NotificationType.CardAuthorizationRequested,
      {
        data: {
          id: grantId,
          identifier: 'https://wallet.example/alice',
          client: 'https://merchant.example/pos',
          limits: {
            receiver: 'https://merchant.example/incoming-payments/1',
            receiveAmount: '100',
            assetCode: 'USD',
            assetScale: 2
          },
          cardAuthorization,
          cardAuthorizationDeadline: '2026-01-01T00:00:10.000Z'
        }
      }
    );

    assert.deepEqual(notificationToWebhookBody(notification), {
      id,
      type: 'card_authorization.requested',
      data: {
        id: grantId,
        identifier: 'https://wallet.example/alice',
        client: 'https://merchant.example/pos',
        limits: {
          receiver: 'https://merchant.example/incoming-payments/1',
          receiveAmount: { value: '100', assetCode: 'USD', assetScale: 2 }
        },
        cardAuthorization,
        cardAuthorizationDeadline: '2026-01-01T00:00:10.000Z'
      }
    });
  });

  test('maps card_authorization.failed', () => {
    const id = randomUUID();
    const notification = new Notification(
      id,
      NotificationType.CardAuthorizationFailed,
      {
        data: {
          grantId: randomUUID(),
          errorName: 'UnauthorizedRequestError',
          errorType: 'PermissionDenied',
          message: 'invalid signature',
          identifier: 'https://wallet.example/alice',
          client: 'https://merchant.example/pos',
          cardAuthorization: {
            requestId: 'request-1',
            tlvData: '9F02060000000001009F1A020840'
          }
        }
      }
    );

    assert.deepEqual(notificationToWebhookBody(notification), {
      id,
      type: 'card_authorization.failed',
      data: {
        errorName: 'UnauthorizedRequestError',
        message: 'invalid signature',
        identifier: 'https://wallet.example/alice',
        client: 'https://merchant.example/pos',
        cardAuthorization: {
          requestId: 'request-1',
          tlvData: '9F02060000000001009F1A020840'
        }
      }
    });
  });

  test('leaves revokedBy out of grant.revoked', () => {
    const grantId = randomUUID();
    const notification = new Notification(
      randomUUID(),
      NotificationType.GrantRevoked,
      {
        data: {
          id: grantId,
          status: 'REVOKED',
          createdAt: '2026-01-01T00:00:00.000Z',
          revokedBy: 'OPEN_PAYMENTS_CLIENT'
        }
      }
    );

    assert.deepEqual(notificationToWebhookBody(notification).data, {
      id: grantId,
      status: 'REVOKED',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
  });
});
