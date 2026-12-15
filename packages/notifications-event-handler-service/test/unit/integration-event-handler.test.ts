import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NotificationType } from 'notifications-domain-lib';
import {
  PaymentIntentCompletedEvent,
  PaymentIntentExpiredEvent,
  PaymentIntentExpiredPayload
} from 'payments-public-types-lib';
import { notificationTypeFor } from '../../src/handlers/integration-event-handler';

function expiredEvent(
  overrides: Partial<PaymentIntentExpiredPayload> = {}
): PaymentIntentExpiredEvent {
  return new PaymentIntentExpiredEvent({
    id: randomUUID(),
    createdAt: new Date(),
    expiresAt: new Date(),
    incomingAmount: '1000',
    receivedAmount: '0',
    state: 'EXPIRED',
    receiverWalletAddress: 'https://wallet.example/alice',
    receiverWalletAddressId: randomUUID(),
    destination: 'LOCAL',
    assetCode: 'USD',
    assetScale: 2,
    ...overrides
  });
}

describe('notificationTypeFor', () => {
  it('notifies a LOCAL payment intent that expired after receiving money', () => {
    assert.equal(
      notificationTypeFor(expiredEvent({ receivedAmount: '400' })),
      NotificationType.PaymentIntentExpired
    );
  });

  it('does not notify a payment intent that expired without receiving money', () => {
    assert.equal(
      notificationTypeFor(expiredEvent({ receivedAmount: '0' })),
      undefined
    );
  });

  it('does not notify a REMOTE payment intent that expired', () => {
    assert.equal(
      notificationTypeFor(
        expiredEvent({
          destination: 'REMOTE',
          receiverWalletAddress: undefined,
          receiverWalletAddressId: undefined,
          receivedAmount: '400'
        })
      ),
      undefined
    );
  });

  it('notifies a completed payment intent as before', () => {
    const completed = new PaymentIntentCompletedEvent({
      id: randomUUID(),
      createdAt: new Date(),
      expiresAt: new Date(),
      incomingAmount: '1000',
      receivedAmount: '1000',
      state: 'COMPLETED',
      receiverWalletAddress: 'https://wallet.example/alice',
      receiverWalletAddressId: randomUUID(),
      destination: 'LOCAL',
      assetCode: 'USD',
      assetScale: 2
    });

    assert.equal(
      notificationTypeFor(completed),
      NotificationType.PaymentIntentCompleted
    );
  });

  it('ignores events it does not notify', () => {
    const other = { ...expiredEvent(), msgName: 'SomethingElseEvent' };

    assert.equal(notificationTypeFor(other), undefined);
  });
});
