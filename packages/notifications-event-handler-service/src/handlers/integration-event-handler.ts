import {
  CardAuthorizationFailedEvent,
  CardAuthorizationRequestedEvent,
  GrantRevokedBy,
  GrantRevokedEvent
} from 'auth-domain-lib';
import {
  DomainEventTopics,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  CreateNotificationCmd,
  notificationId,
  NotificationType
} from 'notifications-domain-lib';
import {
  PaymentCompletedEvent,
  PaymentCreatedEvent,
  PaymentFailedEvent,
  PaymentIntentCompletedEvent,
  PaymentIntentCreatedEvent
} from 'payments-public-types-lib';

export class IntegrationEventHandler {
  private _msgConsumer: IMessageConsumer;
  private _msgProducer: IMessageProducer;
  private _webhookUrl: string;
  private _merchantCardPaymentsEnabled: boolean;
  private _merchantApiWebhookUrl?: string;

  constructor(
    msgConsumer: IMessageConsumer,
    msgProducer: IMessageProducer,
    options: {
      webhookUrl: string;
      merchantCardPaymentsEnabled?: boolean;
      merchantApiWebhookUrl?: string;
    }
  ) {
    this._msgConsumer = msgConsumer;
    this._msgProducer = msgProducer;
    this._webhookUrl = options.webhookUrl;
    this._merchantCardPaymentsEnabled =
      options.merchantCardPaymentsEnabled ?? false;
    this._merchantApiWebhookUrl = options.merchantApiWebhookUrl;

    if (this._merchantCardPaymentsEnabled && !this._merchantApiWebhookUrl) {
      throw new Error(
        'merchantApiWebhookUrl is required when merchantCardPaymentsEnabled is true'
      );
    }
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

  private readonly messageToNotificationType: Record<string, NotificationType> =
    {
      [PaymentIntentCreatedEvent.name]: NotificationType.PaymentIntentCreated,
      [PaymentIntentCompletedEvent.name]:
        NotificationType.PaymentIntentCompleted,
      [PaymentCreatedEvent.name]: NotificationType.PaymentCreated,
      [PaymentCompletedEvent.name]: NotificationType.PaymentCompleted,
      [PaymentFailedEvent.name]: NotificationType.PaymentFailed,
      [GrantRevokedEvent.name]: NotificationType.GrantRevoked,
      [CardAuthorizationRequestedEvent.name]:
        NotificationType.CardAuthorizationRequested,
      [CardAuthorizationFailedEvent.name]:
        NotificationType.CardAuthorizationFailed
    };

  private async _handleEvent(message: IMessage) {
    const type = this.messageToNotificationType[message.msgName];

    if (!type) {
      return;
    }

    // The ASE revoked the grant itself through the Admin API, so it isn't told.
    if (
      type === NotificationType.GrantRevoked &&
      (message as GrantRevokedEvent).payload.revokedBy !==
        GrantRevokedBy.OPEN_PAYMENTS_CLIENT
    ) {
      return;
    }

    await this.handleNotificationMessage(message, type);
  }

  private async handleNotificationMessage(
    message: IMessage,
    type: NotificationType
  ) {
    console.log(`${message.msgName} received with id ${message.msgId}`);

    const cmds: CreateNotificationCmd[] = [];

    cmds.push(
      new CreateNotificationCmd(
        {
          id: notificationId(message.msgId, this._webhookUrl),
          type,
          data: message.payload,
          targetUrl: this._webhookUrl
        },
        message.requestId
      )
    );

    if (
      this._merchantCardPaymentsEnabled &&
      this._merchantApiWebhookUrl &&
      type === NotificationType.PaymentIntentCompleted
    ) {
      cmds.push(
        new CreateNotificationCmd(
          {
            id: notificationId(message.msgId, this._merchantApiWebhookUrl),
            type,
            data: message.payload,
            targetUrl: this._merchantApiWebhookUrl
          },
          message.requestId
        )
      );
    }

    await this._msgProducer.send(cmds);
  }
}
