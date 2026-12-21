import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IMessage, IMessageConsumer, IMessageProducer } from 'common-types-lib';
import {
  CreateNotificationCmd,
  NotificationType
} from 'notifications-domain-lib';
import {
  PaymentIntentExpiredEvent,
  PaymentIntentExpiredPayload
} from 'payments-public-types-lib';
import { IntegrationEventHandler } from '../../src/handlers/integration-event-handler';

async function startHandler() {
  let batchCallback: ((messages: IMessage[]) => Promise<void>) | undefined;
  const sent: IMessage[] = [];

  const consumer = {
    setTopics: () => {},
    setBatchCallbackFn: (fn: (messages: IMessage[]) => Promise<void>) => {
      batchCallback = fn;
    },
    connect: async () => {},
    startAndWaitForRebalance: async () => {}
  } as unknown as IMessageConsumer;
  const producer = {
    send: async (message: IMessage | IMessage[]) => {
      sent.push(...(Array.isArray(message) ? message : [message]));
      return [];
    }
  } as unknown as IMessageProducer;

  await new IntegrationEventHandler(consumer, producer).start();
  assert.ok(batchCallback);

  return { deliver: batchCallback, sent };
}

function expiredPayload(
  overrides: Partial<PaymentIntentExpiredPayload> = {}
): PaymentIntentExpiredPayload {
  return {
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
  };
}

describe('IntegrationEventHandler', () => {
  describe('PaymentIntentExpiredEvent', () => {
    it('creates a payment_intent.expired notification for a LOCAL intent', async () => {
      const { deliver, sent } = await startHandler();
      const payload = expiredPayload();
      const event = new PaymentIntentExpiredEvent(payload, randomUUID());

      await deliver([event]);

      assert.equal(sent.length, 1);
      const cmd = sent[0] as CreateNotificationCmd;
      assert.equal(cmd.msgName, CreateNotificationCmd.name);
      assert.equal(cmd.requestId, event.requestId);
      assert.deepEqual(cmd.payload, {
        id: event.msgId,
        type: NotificationType.PaymentIntentExpired,
        data: payload
      });
    });

    it('creates no notification for a REMOTE intent', async () => {
      const { deliver, sent } = await startHandler();
      const event = new PaymentIntentExpiredEvent(
        expiredPayload({
          destination: 'REMOTE',
          receiverWalletAddress: undefined,
          receiverWalletAddressId: undefined
        })
      );

      await deliver([event]);

      assert.equal(sent.length, 0);
    });
  });
});
