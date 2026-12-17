import {
  CommandMsg,
  DomainEventTopics,
  ILogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  ActivatePeerCmd,
  DeactivatePeerCmd,
  FulfillInboundPaymentCmd,
  RejectInboundPaymentCmd,
  RespondToRemoteQuoteCmd,
  StartRemotePaymentCmd,
  StartRemoteQuoteCmd
} from 'ilp-domain-lib';
import {
  RemoteQuoteCalculatedEvent,
  RemoteQuoteCalculationFailedEvent,
  RemoteQuoteRequestedEvent,
  RemotePaymentPreparedEvent,
  InboundPaymentAcceptedEvent,
  InboundPaymentValidationFailedEvent,
  InboundPaymentReserveFailedEvent,
  InboundPaymentAcceptFailedEvent,
  InboundPaymentFulfillFailedEvent,
  InboundPaymentStepFailedPayload
} from 'payments-public-types-lib';
import { PeerActivatedEvent, PeerDeactivatedEvent } from 'pal-public-types-lib';

/**
 * Refusals that sending the packet again can't change. Any other one, such as a
 * missing FX rate, may pass, so it gets the aggregate's temporary code.
 */
const FINAL_VALIDATION_ERRORS: ReadonlySet<string> = new Set([
  'PaymentIntentNotFoundError',
  'PaymentIntentInvalidState',
  'PaymentIntentExpired',
  'InvalidPaymentAmountError'
]);
const REJECT_CODE_FINAL = 'F99';

export class IlpEventHandler {
  constructor(
    private readonly _msgConsumer: IMessageConsumer,
    private readonly _msgProducer: IMessageProducer,
    private readonly _logger: ILogger
  ) {}

  async start(): Promise<void> {
    this._msgConsumer.setTopics([
      DomainEventTopics.PaymentEvents,
      DomainEventTopics.PeerEvents
    ]);
    this._msgConsumer.setBatchCallbackFn(this._handleBatch.bind(this));
    await this._msgConsumer.connect();
    await this._msgConsumer.startAndWaitForRebalance();
  }

  async stop(): Promise<void> {
    await this._msgConsumer.stop();
    await this._msgConsumer.disconnect(true);
  }

  private async _handleBatch(messages: IMessage[]): Promise<void> {
    const commands = messages
      .map((m) => this._toCommand(m))
      .filter((c): c is CommandMsg => c !== undefined);

    if (commands.length > 0) {
      await this._msgProducer.send(commands);
    }
  }

  private _toCommand(message: IMessage): CommandMsg | undefined {
    switch (message.msgName) {
      case RemoteQuoteRequestedEvent.name: {
        const payload = message.payload as RemoteQuoteRequestedEvent['payload'];
        this._logger.debug(
          `Starting remote quote for paymentIntent ${payload.paymentIntentId} to peer ${payload.peerId}`
        );
        return new StartRemoteQuoteCmd(
          {
            peerId: payload.peerId,
            paymentIntentId: payload.paymentIntentId,
            quoteId: payload.quoteId,
            destinationIlpAddress: payload.destinationIlpAddress,
            sourceAmount: payload.sourceAmount,
            sourceAssetCode: payload.senderAssetCode,
            sourceAssetScale: payload.senderAssetScale,
            sharedSecret: payload.sharedSecret
          },
          payload.requestId
        );
      }
      case RemoteQuoteCalculatedEvent.name: {
        const payload =
          message.payload as RemoteQuoteCalculatedEvent['payload'];
        this._logger.debug(
          `Calculated quote for packet ${payload.packetId}; responding to peer ${payload.peerId}`
        );
        return new RespondToRemoteQuoteCmd({
          peerId: payload.peerId,
          packetId: payload.packetId,
          destinationAmount: payload.receiveAmount,
          destinationAssetCode: payload.receiveAssetCode,
          destinationAssetScale: payload.receiveAssetScale,
          streamTotals: payload.streamTotals
        });
      }
      case RemoteQuoteCalculationFailedEvent.name: {
        const payload =
          message.payload as RemoteQuoteCalculationFailedEvent['payload'];
        this._logger.debug(
          `Quote calculation failed for packet ${payload.packetId}; sending generic reject`
        );
        // Omitting destinationAmount makes the aggregate emit the generic
        // "could not respond" reject without leaking the reason to the peer.
        return new RespondToRemoteQuoteCmd({
          peerId: payload.peerId,
          packetId: payload.packetId
        });
      }
      case RemotePaymentPreparedEvent.name: {
        const payload =
          message.payload as RemotePaymentPreparedEvent['payload'];
        this._logger.debug(
          `Starting remote payment ${payload.paymentId} to peer ${payload.peerId}`
        );
        return new StartRemotePaymentCmd(
          {
            peerId: payload.peerId,
            paymentIntentId: payload.paymentIntentId,
            paymentId: payload.paymentId,
            destinationIlpAddress: payload.destinationIlpAddress,
            amount: payload.debitAmount,
            assetCode: payload.assetCode,
            assetScale: payload.assetScale,
            expiresAt: payload.expiresAt,
            sharedSecret: payload.sharedSecret,
            minDestinationAmount: payload.receiveAmount ?? undefined
          },
          payload.requestId
        );
      }
      case InboundPaymentAcceptedEvent.name: {
        const payload =
          message.payload as InboundPaymentAcceptedEvent['payload'];
        this._logger.debug(
          `Inbound payment accepted for packet ${payload.packetId}; dispatching fulfillment`
        );
        return new FulfillInboundPaymentCmd({
          peerId: payload.peerId,
          packetId: payload.packetId,
          paymentIntentId: payload.paymentIntentId,
          inboundPaymentId: payload.inboundPaymentId,
          requestId: payload.requestId,
          receiveAmount: payload.receiveAmount,
          receiveAssetCode: payload.receiveAssetCode,
          receiveAssetScale: payload.receiveAssetScale,
          streamTotals: payload.streamTotals
        });
      }
      case InboundPaymentValidationFailedEvent.name: {
        const payload =
          message.payload as InboundPaymentValidationFailedEvent['payload'];
        // A redelivered packet. The peer matches replies by Request-Id, so a
        // reject would settle the first delivery, which may yet be fulfilled.
        if (payload.errorName === 'DuplicatePaymentIdError') {
          this._logger.debug(
            `Packet ${payload.packetId} was already received; skipping wire reject`
          );
          return undefined;
        }
        this._logger.debug(
          `Packet ${payload.packetId} refused for ${payload.paymentIntentId} (${payload.errorName}: ${payload.message}); dispatching reject`
        );
        return new RejectInboundPaymentCmd({
          peerId: payload.peerId,
          packetId: payload.packetId,
          paymentIntentId: payload.paymentIntentId,
          inboundPaymentId: payload.inboundPaymentId,
          requestId: message.requestId ?? crypto.randomUUID(),
          rejectCode: FINAL_VALIDATION_ERRORS.has(payload.errorName)
            ? REJECT_CODE_FINAL
            : undefined,
          overIncomingAmount: payload.overIncomingAmount
        });
      }
      case InboundPaymentReserveFailedEvent.name:
      case InboundPaymentAcceptFailedEvent.name:
      case InboundPaymentFulfillFailedEvent.name: {
        const payload = message.payload as InboundPaymentStepFailedPayload;
        this._logger.debug(
          `${message.msgName} for packet ${payload.packetId} (${payload.reason}); dispatching reject`
        );
        return new RejectInboundPaymentCmd({
          peerId: payload.peerId,
          packetId: payload.packetId,
          paymentIntentId: payload.paymentIntentId,
          inboundPaymentId: payload.inboundPaymentId,
          requestId: payload.requestId,
          rejectCode: payload.paymentIntentEnded
            ? REJECT_CODE_FINAL
            : undefined,
          rejectMessage: payload.reason
        });
      }
      case PeerActivatedEvent.name: {
        const payload = message.payload as PeerActivatedEvent['payload'];
        this._logger.debug(
          `Mirroring PAL activation for peer ${payload.peerId}`
        );
        return new ActivatePeerCmd(
          { peerId: payload.peerId },
          message.requestId ?? crypto.randomUUID()
        );
      }
      case PeerDeactivatedEvent.name: {
        const payload = message.payload as PeerDeactivatedEvent['payload'];
        this._logger.debug(
          `Mirroring PAL deactivation for peer ${payload.peerId}`
        );
        return new DeactivatePeerCmd(
          { peerId: payload.peerId },
          message.requestId ?? crypto.randomUUID()
        );
      }
      default:
        return undefined;
    }
  }
}
