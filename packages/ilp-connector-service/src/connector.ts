import {
  ConsoleLogger,
  ILogger,
  IMessage,
  IMessageProducer,
  MessageTypes
} from 'common-types-lib';
import {
  DispatchFulfillPacketCmd,
  DispatchPreparePacketCmd,
  DispatchRejectPacketCmd,
  ProcessFulfillPacketCmd,
  ProcessLateFulfillPacketCmd,
  ProcessPreparePacketCmd,
  ProcessRejectPacketCmd
} from 'ilp-domain-lib';
import { ITransportCorrelationStore } from './correlation/store';
import { OutboundPacketCorrelation } from './correlation/types';
import { IConnectorTransport, WirePrepare, WireResponse } from './transport';

export class IlpConnector {
  constructor(
    private readonly _producer: IMessageProducer,
    private readonly _transport: IConnectorTransport,
    private readonly _correlationStore: ITransportCorrelationStore,
    private readonly _logger: ILogger = new ConsoleLogger(),
    private readonly _ilpAddress?: string
  ) {}

  init(): void {
    this._transport.onResponse((response) =>
      this._handleWireResponse(response)
    );
    this._transport.onInboundPrepare((prepare) =>
      this._handleInboundPrepare(prepare)
    );
    this._transport.onOutboundPrepareAccepted?.((prepare) =>
      this._onOutboundPrepareAccepted(prepare)
    );
  }

  async handleConnectorCommands(messages: IMessage[]): Promise<void> {
    const unhandled: string[] = [];
    const dispatches: Promise<void>[] = [];

    for (const msg of messages) {
      if (msg.msgType !== MessageTypes.COMMAND) continue;

      switch (msg.msgName) {
        case DispatchPreparePacketCmd.name:
          dispatches.push(
            this._handleDispatchPrepare(
              (msg as DispatchPreparePacketCmd).payload
            )
          );
          break;
        case DispatchFulfillPacketCmd.name: {
          const payload = (msg as DispatchFulfillPacketCmd).payload;
          dispatches.push(
            this._transport.sendFulfill(
              {
                kind: 'FULFILL',
                packetId: payload.packetId,
                fulfillment: payload.fulfillment,
                data: payload.data
              },
              payload.peerId,
              payload.callbackDeadline
            )
          );
          break;
        }
        case DispatchRejectPacketCmd.name: {
          const payload = (msg as DispatchRejectPacketCmd).payload;
          dispatches.push(
            this._transport.sendReject(
              {
                kind: 'REJECT',
                packetId: payload.packetId,
                rejectCode: payload.rejectCode,
                rejectMessage: payload.rejectMessage,
                triggeredBy: payload.triggeredBy,
                data: payload.data
              },
              payload.peerId,
              payload.callbackDeadline
            )
          );
          break;
        }
        default:
          unhandled.push(msg.msgName);
          break;
      }
    }

    if (unhandled.length > 0) {
      this._logger.warn(
        `Unhandled connector command(s): ${[...new Set(unhandled)].join(', ')}`
      );
    }

    const results = await Promise.allSettled(dispatches);
    for (const result of results) {
      if (result.status === 'rejected') {
        this._logger.warn(
          `Connector command dispatch failed: ${result.reason}`
        );
      }
    }
  }

  // Called by OutboundExpiryWorker. Claims due packetIds from the shared
  // store, then takeOutboundCorrelation. If a peer callback already took the
  // entry, this is a no-op. One packet whose R00 can't be produced doesn't
  // stop the others claimed with it: its correlation is put back, with its
  // expiry, so a later poll tries it again.
  async processExpiredOutboundPackets(): Promise<void> {
    const packetIds = await this._correlationStore.claimExpiredOutbound(100);
    const failed: string[] = [];
    for (const packetId of packetIds) {
      try {
        await this._handleWireResponse({
          kind: 'REJECT',
          packetId,
          rejectCode: 'R00',
          rejectMessage: 'no fulfill/reject callback received before expiry',
          triggeredBy: this._ilpAddress
        });
      } catch (err) {
        failed.push(packetId);
        this._logger.warn(
          `Expiry of packet ${packetId} failed, it will be tried again: ${(err as Error).message}`
        );
      }
    }
    if (failed.length > 0) {
      throw new Error(
        `expiry failed for ${failed.length} of ${packetIds.length} packets`
      );
    }
  }

  private async _handleDispatchPrepare(
    payload: DispatchPreparePacketCmd['payload']
  ): Promise<void> {
    this._logger.debug(
      `Dispatch outbound prepare — packet ${payload.packetId} peer ${payload.peerId} amount ${payload.amount}`
    );
    await this._correlationStore.storeOutboundCorrelation(payload.packetId, {
      peerId: payload.peerId,
      paymentIntentId: payload.paymentIntentId,
      expiresAt: payload.expiresAt
    });

    await this._transport.sendPrepare({
      peerId: payload.peerId,
      packetId: payload.packetId,
      destinationIlpAddress: payload.destinationIlpAddress,
      amount: payload.amount,
      expiresAt: payload.expiresAt,
      executionCondition: payload.executionCondition,
      data: payload.data
    });
  }

  private async _onOutboundPrepareAccepted(
    prepare: WirePrepare
  ): Promise<void> {
    await this._correlationStore.scheduleOutboundExpiry(
      prepare.packetId,
      prepare.expiresAt
    );
  }

  // Resolves only once the command it produces is acknowledged, so the
  // transport answers a peer's callback with 2xx only when a failure can no
  // longer lose the response (RHY-287). If the command can't be produced,
  // the correlation taken for it is put back, with its expiry, and the error
  // is thrown: the peer retries its callback, and finds the packet as
  // before, or the expiry worker rejects it with R00.
  private async _handleWireResponse(response: WireResponse): Promise<void> {
    this._logger.debug(
      `Wire response — ${response.kind} packet ${response.packetId}` +
        (response.kind === 'REJECT' ? ` rejectCode ${response.rejectCode}` : '')
    );
    await this._correlationStore.cancelOutboundExpiry(response.packetId);

    const correlation = await this._correlationStore.takeOutboundCorrelation(
      response.packetId
    );
    if (!correlation) {
      if (response.kind === 'FULFILL' && response.peerId) {
        // Most often the Prepare expired and got its R00 first. The peer may
        // have paid it, so the aggregate records it (RZB-4).
        this._logger.warn(
          `Late fulfill for packetId ${response.packetId} from peer ${response.peerId}; recording it`
        );
        await this._producer.send(
          new ProcessLateFulfillPacketCmd({
            peerId: response.peerId,
            packetId: response.packetId,
            fulfilledAt: new Date().toISOString(),
            fulfillment: response.fulfillment
          })
        );
        return;
      }
      this._logger.warn(
        `Dropping wire response for unknown packetId ${response.packetId}`
      );
      return;
    }

    try {
      await this._producer.send(this._processCommand(response, correlation));
    } catch (err) {
      await this._restoreOutboundCorrelation(response.packetId, correlation);
      throw err;
    }
  }

  private _processCommand(
    response: WireResponse,
    correlation: OutboundPacketCorrelation
  ): ProcessFulfillPacketCmd | ProcessRejectPacketCmd {
    const common = {
      peerId: correlation.peerId,
      paymentIntentId: correlation.paymentIntentId,
      packetId: response.packetId
    };

    if (response.kind === 'FULFILL') {
      return new ProcessFulfillPacketCmd({
        ...common,
        fulfilledAt: new Date().toISOString(),
        fulfillment: response.fulfillment,
        data: response.data
      });
    }

    return new ProcessRejectPacketCmd({
      ...common,
      rejectCode: response.rejectCode,
      rejectMessage: response.rejectMessage ?? '',
      rejectedAt: new Date().toISOString(),
      data: response.data
    });
  }

  // Puts back a correlation taken for a response whose command wasn't
  // produced, so the peer's retry is matched to the packet again instead of
  // being taken for a late Fulfill. If that fails too, the retry is recorded
  // as a late Fulfill, or dropped for a Reject, and the packet waits for
  // its payment to expire.
  private async _restoreOutboundCorrelation(
    packetId: string,
    correlation: OutboundPacketCorrelation
  ): Promise<void> {
    try {
      await this._correlationStore.storeOutboundCorrelation(
        packetId,
        correlation
      );
      await this._correlationStore.scheduleOutboundExpiry(
        packetId,
        correlation.expiresAt
      );
    } catch (err) {
      this._logger.error(
        `Could not put back the correlation of packet ${packetId} after its response failed: ${(err as Error).message}`
      );
    }
  }

  private async _handleInboundPrepare(prepare: WirePrepare): Promise<void> {
    this._logger.debug(
      `Inbound prepare — packet ${prepare.packetId} peer ${prepare.peerId} amount ${prepare.amount} dest ${prepare.destinationIlpAddress}`
    );

    await this._producer.send(
      new ProcessPreparePacketCmd({
        peerId: prepare.peerId,
        packetId: prepare.packetId,
        destinationIlpAddress: prepare.destinationIlpAddress,
        amount: prepare.amount,
        expiresAt: prepare.expiresAt,
        executionCondition: prepare.executionCondition,
        data: prepare.data
      })
    );
  }
}
