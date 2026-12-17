import {
  CommandTopics,
  ILogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  CreatePaymentIntentCmd,
  CompletePaymentIntentCmd,
  CreateQuoteCmd,
  CreatePaymentCmd,
  PaymentIntentAggregate,
  ApprovePaymentCmd,
  CancelPaymentCmd,
  CompleteRemoteQuoteCmd,
  FailRemoteQuoteCmd,
  CalculateRemoteQuoteCmd,
  PrepareRemotePaymentCmd,
  FailRemotePaymentCmd,
  ConfirmRemotePaymentCmd,
  RejectRemotePaymentCmd,
  CompleteRemotePaymentCmd,
  ValidateInboundPaymentCmd,
  AcceptInboundPaymentCmd,
  MarkInboundPaymentFulfilledCmd,
  FailInboundPaymentCmd,
  FinalizeInboundPaymentCmd,
  ExpirePaymentIntentCmd,
  FinishPaymentIntentCompletionCmd,
  ExpireRemotePaymentCmd
} from 'payments-domain-lib';

export class PaymentsCommandHandler {
  private _msgConsumer: IMessageConsumer;
  private _msgProducer: IMessageProducer;
  private _paymentIntentAggregate: PaymentIntentAggregate;
  private _logger: ILogger;

  constructor(
    msgConsumer: IMessageConsumer,
    msgProducer: IMessageProducer,
    paymentIntentAggregate: PaymentIntentAggregate,
    logger: ILogger
  ) {
    this._msgConsumer = msgConsumer;
    this._msgProducer = msgProducer;
    this._paymentIntentAggregate = paymentIntentAggregate;
    this._logger = logger;
  }

  async start(): Promise<void> {
    this._msgConsumer.setTopics([CommandTopics.PaymentCommands]);
    this._msgConsumer.setBatchCallbackFn(this._handleBatch.bind(this));
    await this._msgConsumer.connect();
    await this._msgConsumer.startAndWaitForRebalance();
  }

  async stop(): Promise<void> {
    await this._msgConsumer.stop();
    await this._msgConsumer.disconnect(true);
  }

  private async _handleBatch(messages: IMessage[]): Promise<void> {
    const commandMessages: IMessage[] = [];
    const unhandled: IMessage[] = [];

    for (const msg of messages) {
      switch (msg.msgName) {
        case CreatePaymentIntentCmd.name:
          commandMessages.push(msg);
          break;
        case CompletePaymentIntentCmd.name:
          commandMessages.push(msg);
          break;
        case CreateQuoteCmd.name:
          commandMessages.push(msg);
          break;
        case CreatePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case ApprovePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case CancelPaymentCmd.name:
          commandMessages.push(msg);
          break;
        case CompleteRemoteQuoteCmd.name:
          commandMessages.push(msg);
          break;
        case FailRemoteQuoteCmd.name:
          commandMessages.push(msg);
          break;
        case CalculateRemoteQuoteCmd.name:
          commandMessages.push(msg);
          break;
        case PrepareRemotePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case FailRemotePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case ConfirmRemotePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case RejectRemotePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case CompleteRemotePaymentCmd.name:
          commandMessages.push(msg);
          break;
        case ValidateInboundPaymentCmd.name:
          commandMessages.push(msg);
          break;
        case AcceptInboundPaymentCmd.name:
          commandMessages.push(msg);
          break;
        case MarkInboundPaymentFulfilledCmd.name:
          commandMessages.push(msg);
          break;
        case FailInboundPaymentCmd.name:
          commandMessages.push(msg);
          break;
        case FinalizeInboundPaymentCmd.name:
          commandMessages.push(msg);
          break;
        case ExpirePaymentIntentCmd.name:
          commandMessages.push(msg);
          break;
        case FinishPaymentIntentCompletionCmd.name:
          commandMessages.push(msg);
          break;
        case ExpireRemotePaymentCmd.name:
          commandMessages.push(msg);
          break;
        default:
          unhandled.push(msg);
          break;
      }
    }

    if (unhandled.length > 0) {
      this._logger.warn(
        `Unhandled command types: ${[...new Set(unhandled.map((m) => m.msgName))].join(', ')}`
      );
    }

    const eventsToPublish: IMessage[] = [];

    if (commandMessages.length > 0) {
      const { events } =
        await this._paymentIntentAggregate.handleBatch(commandMessages);
      eventsToPublish.push(...events);

      await this._paymentIntentAggregate.flush();
    }

    if (eventsToPublish.length > 0) {
      await this._msgProducer.send(eventsToPublish);
    }
  }
}
