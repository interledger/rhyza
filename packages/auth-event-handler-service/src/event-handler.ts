import { RevertGrantSpentAmountCmd } from 'auth-domain-lib';
import {
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  ILogger,
  DomainEventTopics
} from 'common-types-lib';
import {
  PaymentCreateFailedEvent,
  PaymentFailedEvent,
  PaymentCompleteFailedEvent,
  PaymentCancelledEvent
} from 'payments-public-types-lib';

export class AuthEventHandler {
  private _msgConsumer: IMessageConsumer;
  private _msgProducer: IMessageProducer;
  private _logger: ILogger;

  constructor(
    msgConsumer: IMessageConsumer,
    msgProducer: IMessageProducer,
    logger: ILogger
  ) {
    this._msgConsumer = msgConsumer;
    this._msgProducer = msgProducer;
    this._logger = logger;
  }

  async start(): Promise<void> {
    // TODO: subscribe to the relevant event topics once handling is implemented.
    this._msgConsumer.setTopics([DomainEventTopics.PaymentEvents]);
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

  private async _handleEvent(message: IMessage): Promise<void> {
    switch (message.msgName) {
      case PaymentCreateFailedEvent.name: {
        const payload = message.payload as PaymentCreateFailedEvent['payload'];
        if (payload.errorType === 'AlreadyExists') return;
        if (!payload.grantId) return;
        const cmd = new RevertGrantSpentAmountCmd(
          {
            id: payload.grantId,
            debitAmountValue: payload.debitAmountValue
              ? String(payload.debitAmountValue)
              : undefined,
            receiveAmountValue: payload.receiveAmountValue
              ? String(payload.receiveAmountValue)
              : undefined,
            createdAt: payload.createdAt
          },
          crypto.randomUUID()
        );
        await this._msgProducer.send(cmd);
        break;
      }
      case PaymentCompleteFailedEvent.name: {
        const payload =
          message.payload as PaymentCompleteFailedEvent['payload'];
        if (!payload.grantId) return;
        if (!payload.debitAmount && !payload.receiveAmount) return;
        if (!payload.createdAt) return;
        const cmd = new RevertGrantSpentAmountCmd(
          {
            id: payload.grantId,
            debitAmountValue: payload.debitAmount,
            receiveAmountValue: payload.receiveAmount,
            createdAt: payload.createdAt
          },
          crypto.randomUUID()
        );
        await this._msgProducer.send(cmd);
        break;
      }
      case PaymentCancelledEvent.name: {
        const payload = message.payload as PaymentCancelledEvent['payload'];
        if (!payload.grantId) return;
        const cmd = new RevertGrantSpentAmountCmd(
          {
            id: payload.grantId,
            debitAmountValue: payload.debitAmountValue,
            receiveAmountValue: payload.receiveAmountValue,
            createdAt: payload.createdAt
          },
          crypto.randomUUID()
        );
        await this._msgProducer.send(cmd);
        break;
      }
      case PaymentFailedEvent.name: {
        const payload = message.payload as PaymentFailedEvent['payload'];
        if (!payload.grantId) return;
        const unsent = unsentAmounts(payload);
        const cmd = new RevertGrantSpentAmountCmd(
          {
            id: payload.grantId,
            debitAmountValue: unsent.debitAmount,
            receiveAmountValue: unsent.receiveAmount,
            createdAt: payload.createdAt
          },
          crypto.randomUUID()
        );
        await this._msgProducer.send(cmd);
        break;
      }
      default:
        this._logger.warn(`Unhandled event — msgName: ${message.msgName}`);
    }
  }
}

// A payment that failed after sending part of its amount spent that part of
// its grant, so only the rest goes back (RZB-2). The receive amount goes back
// in the same proportion, rounded so the grant never gets back more than was
// not sent.
export function unsentAmounts(
  payload: Pick<
    PaymentFailedEvent['payload'],
    'debitAmount' | 'receiveAmount' | 'sentAmount'
  >
): { debitAmount?: string; receiveAmount?: string } {
  const debit = payload.debitAmount ?? undefined;
  const receive = payload.receiveAmount ?? undefined;
  const sent = payload.sentAmount ? BigInt(payload.sentAmount) : 0n;
  if (sent <= 0n || debit === undefined || BigInt(debit) <= 0n) {
    return { debitAmount: debit, receiveAmount: receive };
  }
  const debitTotal = BigInt(debit);
  const unsentDebit = sent >= debitTotal ? 0n : debitTotal - sent;
  return {
    debitAmount: unsentDebit.toString(),
    receiveAmount:
      receive === undefined
        ? undefined
        : ((BigInt(receive) * unsentDebit) / debitTotal).toString()
  };
}
