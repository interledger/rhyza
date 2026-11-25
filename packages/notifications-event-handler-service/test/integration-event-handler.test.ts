import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IMessage, IMessageConsumer, IMessageProducer } from 'common-types-lib';
import { GrantRevokedBy, GrantRevokedEvent } from 'auth-domain-lib';
import {
  CreateNotificationCmd,
  notificationId,
  NotificationType
} from 'notifications-domain-lib';
import {
  PaymentCreatedEvent,
  PaymentIntentCompletedEvent
} from 'payments-public-types-lib';
import { IntegrationEventHandler } from '../src/handlers/integration-event-handler';

const WEBHOOK_URL = 'https://fsp.example/webhooks';
const MERCHANT_API_WEBHOOK_URL = 'https://merchant.example/webhooks';

/** Starts a handler and returns a way to deliver events and see what it sent. */
async function startedHandler(merchantApiWebhookUrl?: string) {
  const merchantCardPaymentsEnabled = merchantApiWebhookUrl !== undefined;
  const sent: CreateNotificationCmd[] = [];
  let batchFn: (messages: IMessage[]) => Promise<void> = async () => {};
  const consumer = {
    setTopics: () => {},
    setBatchCallbackFn: (fn: typeof batchFn) => {
      batchFn = fn;
    },
    connect: async () => {},
    startAndWaitForRebalance: async () => {}
  } as unknown as IMessageConsumer;
  const producer = {
    send: async (msgs: IMessage | IMessage[]) => {
      sent.push(
        ...((Array.isArray(msgs) ? msgs : [msgs]) as CreateNotificationCmd[])
      );
      return [];
    }
  } as unknown as IMessageProducer;

  const handler = new IntegrationEventHandler(consumer, producer, {
    webhookUrl: WEBHOOK_URL,
    merchantCardPaymentsEnabled,
    merchantApiWebhookUrl
  });
  await handler.start();
  return { sent, deliver: (message: IMessage) => batchFn([message]) };
}

function event(msgName: string): IMessage {
  return {
    msgId: randomUUID(),
    msgName,
    requestId: randomUUID(),
    payload: { id: randomUUID() }
  } as unknown as IMessage;
}

describe('IntegrationEventHandler', () => {
  test('also sends payment_intent.completed to the Merchant API when enabled', async () => {
    const { sent, deliver } = await startedHandler(MERCHANT_API_WEBHOOK_URL);
    const message = event(PaymentIntentCompletedEvent.name);

    await deliver(message);

    assert.deepEqual(
      sent.map((cmd) => cmd.payload),
      [
        {
          id: notificationId(message.msgId, WEBHOOK_URL),
          type: NotificationType.PaymentIntentCompleted,
          data: message.payload,
          targetUrl: WEBHOOK_URL
        },
        {
          id: notificationId(message.msgId, MERCHANT_API_WEBHOOK_URL),
          type: NotificationType.PaymentIntentCompleted,
          data: message.payload,
          targetUrl: MERCHANT_API_WEBHOOK_URL
        }
      ]
    );
  });

  test('sends payment_intent.completed only to WEBHOOK_URL when disabled', async () => {
    const { sent, deliver } = await startedHandler();
    const message = event(PaymentIntentCompletedEvent.name);

    await deliver(message);

    assert.deepEqual(
      sent.map((cmd) => cmd.payload.id),
      [notificationId(message.msgId, WEBHOOK_URL)]
    );
    assert.equal(sent[0].payload.targetUrl, WEBHOOK_URL);
  });

  test('does not send to the Merchant API when the flag is off', async () => {
    const sent: CreateNotificationCmd[] = [];
    let batchFn: (messages: IMessage[]) => Promise<void> = async () => {};
    const consumer = {
      setTopics: () => {},
      setBatchCallbackFn: (fn: typeof batchFn) => {
        batchFn = fn;
      },
      connect: async () => {},
      startAndWaitForRebalance: async () => {}
    } as unknown as IMessageConsumer;
    const producer = {
      send: async (msgs: IMessage | IMessage[]) => {
        sent.push(
          ...((Array.isArray(msgs) ? msgs : [msgs]) as CreateNotificationCmd[])
        );
        return [];
      }
    } as unknown as IMessageProducer;

    // A URL is configured, but the flag is off.
    const handler = new IntegrationEventHandler(consumer, producer, {
      webhookUrl: WEBHOOK_URL,
      merchantCardPaymentsEnabled: false,
      merchantApiWebhookUrl: MERCHANT_API_WEBHOOK_URL
    });
    await handler.start();

    const message = event(PaymentIntentCompletedEvent.name);
    await batchFn([message]);

    assert.deepEqual(
      sent.map((cmd) => cmd.payload.targetUrl),
      [WEBHOOK_URL]
    );
  });

  test('requires a Merchant API URL when the flag is on', () => {
    const consumer = {
      setTopics: () => {},
      setBatchCallbackFn: () => {},
      connect: async () => {},
      startAndWaitForRebalance: async () => {}
    } as unknown as IMessageConsumer;
    const producer = { send: async () => [] } as unknown as IMessageProducer;

    assert.throws(
      () =>
        new IntegrationEventHandler(consumer, producer, {
          webhookUrl: WEBHOOK_URL,
          merchantCardPaymentsEnabled: true
        }),
      /merchantApiWebhookUrl is required/
    );
  });

  test('sends other webhooks only to WEBHOOK_URL when enabled', async () => {
    const { sent, deliver } = await startedHandler(MERCHANT_API_WEBHOOK_URL);
    const message = event(PaymentCreatedEvent.name);

    await deliver(message);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.type, NotificationType.PaymentCreated);
    assert.equal(sent[0].payload.targetUrl, WEBHOOK_URL);
  });

  test('sends grant.revoked when the Open Payments client revoked the grant', async () => {
    const { sent, deliver } = await startedHandler();
    const message = event(GrantRevokedEvent.name);
    message.payload.revokedBy = GrantRevokedBy.OPEN_PAYMENTS_CLIENT;

    await deliver(message);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.type, NotificationType.GrantRevoked);
  });

  test('does not send grant.revoked when the grant was revoked through the Admin API', async () => {
    const { sent, deliver } = await startedHandler();
    const message = event(GrantRevokedEvent.name);
    message.payload.revokedBy = GrantRevokedBy.ADMIN;

    await deliver(message);

    assert.equal(sent.length, 0);
  });
});
