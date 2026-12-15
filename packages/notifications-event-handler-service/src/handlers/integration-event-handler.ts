import { GrantRevokedEvent } from 'auth-domain-lib';
import {
  DomainEventTopics,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  CreateNotificationCmd,
  NotificationType
} from 'notifications-domain-lib';
import {
  PaymentCompletedEvent,
  PaymentCreatedEvent,
  PaymentFailedEvent,
  PaymentIntentCompletedEvent,
  PaymentIntentCreatedEvent,
  PaymentIntentExpiredEvent,
  PaymentIntentExpiredPayload
} from 'payments-public-types-lib';

const messageToNotificationType: Record<string, NotificationType> = {
  [PaymentIntentCreatedEvent.name]: NotificationType.PaymentIntentCreated,
  [PaymentIntentCompletedEvent.name]: NotificationType.PaymentIntentCompleted,
  [PaymentCreatedEvent.name]: NotificationType.PaymentCreated,
  [PaymentCompletedEvent.name]: NotificationType.PaymentCompleted,
  [PaymentFailedEvent.name]: NotificationType.PaymentFailed,
  [GrantRevokedEvent.name]: NotificationType.GrantRevoked
};

/**
 * The notification to send for an integration event, or undefined for none.
 * An expired incoming payment is notified only when it is LOCAL and received
 * money: the receiver keeps that money, and the FSP has to credit it.
 */
export function notificationTypeFor(
  message: IMessage
): NotificationType | undefined {
  if (message.msgName === PaymentIntentExpiredEvent.name) {
    const payload = message.payload as PaymentIntentExpiredPayload;
    return payload.destination === 'LOCAL' &&
      BigInt(payload.receivedAmount ?? '0') > 0n
      ? NotificationType.PaymentIntentExpired
      : undefined;
  }
  return messageToNotificationType[message.msgName];
}

export class IntegrationEventHandler {
  private _msgConsumer: IMessageConsumer;
  private _msgProducer: IMessageProducer;

  constructor(msgConsumer: IMessageConsumer, msgProducer: IMessageProducer) {
    this._msgConsumer = msgConsumer;
    this._msgProducer = msgProducer;
  }

  async start(): Promise<void> {
    this._msgConsumer.setTopics([
      DomainEventTopics.PaymentEvents,
      DomainEventTopics.AuthEvents
    ]);
    this._msgConsumer.setBatchCallbackFn(async (messages: IMessage[]) => {
      for (const message of messages) {
        await this._handleEvent(message);
      }
    });
    await this._msgConsumer.connect();
    await this._msgConsumer.startAndWaitForRebalance();
  }

  async stop(): Promise<void> {
    await this._msgConsumer.stop();
    await this._msgConsumer.disconnect(true);
  }

  private async _handleEvent(message: IMessage) {
    const type = notificationTypeFor(message);

    if (!type) {
      return;
    }

    await this.handleNotificationMessage(message, type);
  }

  private async handleNotificationMessage(
    message: IMessage,
    type: NotificationType
  ) {
    console.log(`${message.msgName} received with id ${message.msgId}`);
    const cmd = new CreateNotificationCmd(
      { id: message.msgId, type, data: message.payload },
      message.requestId
    );
    await this._msgProducer.send(cmd);
  }
}
