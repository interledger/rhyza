import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IMessage, IMessageConsumer, IMessageProducer } from 'common-types-lib';
import { GrantRevokedBy, GrantRevokedEvent } from 'auth-domain-lib';
import {
  CreateNotificationCmd,
  NotificationType
} from 'notifications-domain-lib';
import { PaymentIntentCompletedEvent } from 'payments-public-types-lib';
import { IntegrationEventHandler } from '../src/handlers/integration-event-handler';

/** Starts a handler and returns a way to deliver events and see what it sent. */
async function startedHandler() {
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

  const handler = new IntegrationEventHandler(consumer, producer);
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
  test('sends one notification per event, with the source event id', async () => {
    const { sent, deliver } = await startedHandler();
    const message = event(PaymentIntentCompletedEvent.name);

    await deliver(message);

    assert.deepEqual(
      sent.map((cmd) => cmd.payload),
      [
        {
          id: message.msgId,
          type: NotificationType.PaymentIntentCompleted,
          data: message.payload
        }
      ]
    );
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
