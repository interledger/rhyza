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
  // store and produces an R00 for each one that still has its correlation.
  // If a peer callback already took the entry, this is a no-op. Claiming
  // takes a packet off the expiry index, so one whose R00 can't be produced
  // is put back on it, due now, and the next poll tries it again. That
  // works while its correlation lives, up to a minute past its expiry.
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
        await this._retryExpiry(packetId, err as Error);
      }
    }
    if (failed.length > 0) {
      throw new Error(
        `expiry failed for ${failed.length} of ${packetIds.length} packets`
      );
    }
  }

  private async _retryExpiry(packetId: string, cause: Error): Promise<void> {
    try {
      await this._correlationStore.scheduleOutboundExpiry(
        packetId,
        new Date().toISOString()
      );
      this._logger.warn(
        `Expiry of packet ${packetId} failed, it will be tried again: ${cause.message}`
      );
    } catch (err) {
      this._logger.error(
        `Expiry of packet ${packetId} failed and could not be scheduled again, so the packet gets no R00: ${cause.message}; ${(err as Error).message}`
      );
    }
  }

  private async _handleDispatchPrepare(
    payload: DispatchPreparePacketCmd['payload']
  ): Promise<void> {
    this._logger.debug(
      `Dispatch outbound prepare — packet ${payload.packetId} peer ${payload.peerId} amount ${payload.amount}`
    );
    // A packet already on its way, dispatched again (the packetizing sender
    // sends its current packet again after a failure, RZB-2), isn't sent to
    // the peer twice, which could pay it twice.
    if (await this._correlationStore.hasOutboundCorrelation(payload.packetId)) {
      this._logger.debug(
        `Outbound prepare ${payload.packetId} already sent; not sending it again`
      );
      return;
    }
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
  // longer lose the response (RHY-287). The correlation is read, not taken,
  // until then: if the command isn't produced, or the process stops first,
  // the packet is as before. The peer's retry is matched to it again, or the
  // expiry worker rejects it with R00. A command produced twice, by a retry
  // or by a callback and the expiry worker racing, is ignored by the peer
  // aggregate the second time.
  private async _handleWireResponse(response: WireResponse): Promise<void> {
    this._logger.debug(
      `Wire response — ${response.kind} packet ${response.packetId}` +
        (response.kind === 'REJECT' ? ` rejectCode ${response.rejectCode}` : '')
    );

    const correlation = await this._correlationStore.getOutboundCorrelation(
      response.packetId
    );
    if (!correlation) {
      if (response.kind === 'FULFILL' && response.peerId) {
        // Most often the Prepare expired and got its R00 first, or this
        // repeats a Fulfill already processed. The peer may have paid it,
        // so the aggregate records it if it came after expiry (RZB-4), and
        // drops it otherwise.
        this._logger.warn(
          `Fulfill for packetId ${response.packetId} from peer ${response.peerId} with no correlation; passing it on as late`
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

    await this._producer.send(this._processCommand(response, correlation));

    // The response is stored. Taking the correlation also cancels the
    // expiry. If that fails, the answer stays 2xx: a retry, or the R00 that
    // the expiry still produces, is ignored by the aggregate.
    try {
      await this._correlationStore.takeOutboundCorrelation(response.packetId);
    } catch (err) {
      this._logger.warn(
        `Packet ${response.packetId} is processed, but its correlation could not be removed: ${(err as Error).message}`
      );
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
