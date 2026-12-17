import { ILogger, IMessage } from 'common-types-lib';
import { StreamServer, type IncomingMoney } from '@interledger/stream-receiver';
import {
  ActivatePeerCmd,
  CreatePeerCmd,
  DeactivatePeerCmd,
  ExpirePacketCmd,
  FulfillInboundPaymentCmd,
  ProcessFulfillPacketCmd,
  ProcessLateFulfillPacketCmd,
  ProcessPreparePacketCmd,
  ProcessRejectPacketCmd,
  RejectInboundPaymentCmd,
  RejectInboundPaymentCmdPayload,
  RespondToRemoteQuoteCmd,
  StartRemotePaymentCmd,
  StartRemoteQuoteCmd,
  UpdatePeerCmd,
  WakePaymentSendCmd
} from '../commands';
import {
  IPacketCorrelation,
  IPeeringClient,
  InboundPrepareSnapshot,
  PacketCorrelation,
  QuoteProbe,
  QuoteResult
} from '../packet';
import {
  IPaymentSend,
  PaymentSendState,
  SendFailure,
  SentPacket,
  endSend,
  endingSend,
  inFlightOf,
  isFullySent,
  isInFlight,
  isLost,
  limitPacketSize,
  packetExpiry,
  nextPacket,
  receiverIsFull,
  recordPacketEnded,
  recordPacketFulfilled,
  recordPacketRetried,
  recordPacketSent,
  recordReply,
  recordRefusedForRoom,
  recordUnanswered,
  refusedForRoomInFlight
} from '../send';
import { PacketNotFound } from '../packet/errors';
import {
  REJECT_CODE_AMOUNT_TOO_LARGE,
  amountWithinLimit,
  decodeAmountTooLargeData
} from '../packet/amount-too-large';
import {
  decodeStreamReply,
  encodeOutgoingStreamPrepare,
  encodeStreamQuoteReply,
  rewriteStreamReplyAmount,
  inboundPrepareFrom,
  ResolveStreamCredentials,
  sha256,
  streamMaxMoneyFrame,
  streamRefFrom,
  toIlpPrepare
} from '../stream';
import { Peer } from './entity';
import { DuplicatePeer, UnknownPeer } from './errors';
import {
  ILPPeerCreatedEvent,
  ILPPeerCreationFailedEvent,
  ILPPeerUpdatedEvent,
  ILPPeerUpdateFailedEvent,
  ILPQuoteReceivedEvent,
  ILPQuoteFailedEvent,
  ILPPaymentConfirmedEvent,
  ILPPaymentFailedEvent,
  ILPQuoteRequestReceivedEvent,
  ILPPaymentReceivedEvent,
  ILPPaymentFulfillmentSentEvent,
  ILPPaymentFulfillmentFailedEvent,
  ILPPaymentFailureReason
} from './events';
import { IPeer, IPeerRepository } from './interfaces';

// ILP reject codes for inbound prepare / quote / receive-fail paths.
// F05 (wrong condition) is the only code stream-receiver uses for an
// unfulfillable probe, so it is the sole marker of an inbound quote request.
// F99 is the quote response we send back after Payments returns an amount, and
// the refusal of a packet that would pass the payment intent's incomingAmount;
// on an inbound prepare it means the peer closed the connection, which is a
// refusal and must not be mistaken for a probe. As the answer to a payment
// packet of ours, it can be that same refusal from the receiver, with the
// room it has left (RZB-3). T00 is the generic temporary reject
// (inactive peer, quote calc failure, post-accept receive fail). F06 / F03
// are final: bad STREAM credentials / invalid amount. R00 is wire timeout.
// F00 refuses a prepare whose packet id we already hold for another peer
// or for one of our own outbound packets.
const REJECT_CODE_BAD_REQUEST = 'F00';
const REJECT_CODE_QUOTE_RESPONSE = 'F99';
const REJECT_CODE_OVER_INCOMING_AMOUNT = 'F99';
const REJECT_CODE_WRONG_CONDITION = 'F05';
const REJECT_CODE_INTERNAL = 'T00';
const REJECT_CODE_UNEXPECTED_PAYMENT = 'F06';
const REJECT_CODE_INVALID_AMOUNT = 'F03';
const REJECT_CODE_TRANSFER_TIMED_OUT = 'R00';
// Each F08 names a smaller amount, so a few rounds reach any limit a path
// sets; a path that keeps refusing gets the quote failed instead.
const MAX_PROBE_RETRIES_AFTER_F08 = 3;
// The same bound for a payment's packets: F08s in a row, with no packet
// fulfilled between them, before the payment ends (RZB-2).
const MAX_PACKET_RESENDS_AFTER_F08 = 3;
// The same bound for packets the receiver refused for lack of room: each
// refusal reports the room, so the next packet fits unless the room or the
// rate moved again.
const MAX_PACKET_RESENDS_FOR_ROOM = 3;

// How the packetizing sender paces a payment (RZB-2).
export interface PaymentSendOptions {
  // The most packets of one payment in flight at once.
  maxPacketsInFlight?: number;
  // Each packet's lifetime. A packet never outlives its payment's deadline.
  packetExpiryMs?: number;
}
export const DEFAULT_MAX_PACKETS_IN_FLIGHT = 4;
export const DEFAULT_PACKET_EXPIRY_MS = 30_000;

function isIncomingMoney(
  reply: IncomingMoney | { code?: string; fulfillment?: Buffer }
): reply is IncomingMoney {
  return typeof (reply as IncomingMoney).accept === 'function';
}

function isFinalRejectCode(rejectCode: string | undefined): boolean {
  return rejectCode?.startsWith('F') === true;
}

// What a payment's packet may be sent again after (RZB-2): a temporary error,
// or a timeout.
function isRetryableRejectCode(rejectCode: string | undefined): boolean {
  return (
    rejectCode?.startsWith('T') === true ||
    rejectCode === REJECT_CODE_TRANSFER_TIMED_OUT
  );
}

function fulfillmentMatches(
  fulfillment: string | undefined,
  executionCondition: string | undefined
): boolean {
  const preimage = fulfillment
    ? Buffer.from(fulfillment, 'base64')
    : Buffer.alloc(0);
  const condition = executionCondition
    ? Buffer.from(executionCondition, 'base64')
    : Buffer.alloc(0);
  return (
    preimage.length > 0 &&
    condition.length > 0 &&
    sha256(preimage).equals(condition)
  );
}

// The time a reply was received, as the connector stamped it; now if that
// isn't a time.
function timeOf(iso: string): Date {
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? at : new Date();
}

function packetHasExpired(expiresAt: Date | string): boolean {
  const deadline =
    expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(expiresAt);
  return !Number.isFinite(deadline) || deadline <= Date.now();
}

function parseSharedSecret(
  sharedSecret: string | undefined
): Buffer | undefined {
  if (!sharedSecret) {
    return undefined;
  }
  return Buffer.from(sharedSecret, 'base64url');
}

// What a Fulfill makes of an unanswered packet whose payment it no longer
// moves on. As for one that does: a wrong Fulfill rejects the packet, and one
// processed after expiry expires it and is kept as late (RZB-4).
function answerOfUncounted(
  packet: PacketCorrelation,
  payload: ProcessFulfillPacketCmd['payload']
): PacketCorrelation {
  const stored = packet.toObject();
  if (stored.kind !== 'PAYMENT') return packet.fulfill();
  const matches = fulfillmentMatches(
    payload.fulfillment,
    stored.executionCondition
  );
  if (packetHasExpired(stored.expiresAt)) {
    const expired = packet.expire();
    return matches
      ? expired.recordLateFulfill(timeOf(payload.fulfilledAt))
      : expired;
  }
  return matches ? packet.fulfill() : packet.reject();
}

export class IlpPeerAggregate {
  constructor(
    private readonly peerRepo: IPeerRepository,
    private readonly peeringClient: IPeeringClient,
    private readonly resolveStreamCredentials: ResolveStreamCredentials,
    private readonly streamServer: StreamServer,
    /** This node's ILP address — used as `triggeredBy` on locally originated rejects. */
    private readonly ilpAddress: string,
    private readonly logger: ILogger,
    sendOptions: PaymentSendOptions = {}
  ) {
    this.maxPacketsInFlight = Math.max(
      1,
      sendOptions.maxPacketsInFlight ?? DEFAULT_MAX_PACKETS_IN_FLIGHT
    );
    this.packetExpiryMs =
      sendOptions.packetExpiryMs ?? DEFAULT_PACKET_EXPIRY_MS;
  }

  private readonly maxPacketsInFlight: number;
  private readonly packetExpiryMs: number;

  async createPeer(input: IPeer): Promise<IPeer> {
    const existing = await this.peerRepo.fetchById(input.peerId);
    if (existing) {
      throw new DuplicatePeer(`Peer with id ${input.peerId} already exists`);
    }

    const entity = Peer.create({
      peerId: input.peerId,
      http: input.http,
      isActive: input.isActive
    });

    const stored = entity.toObject();
    await this.peerRepo.store(stored);
    return stored;
  }

  async updatePeer(input: IPeer): Promise<IPeer> {
    const existing = await this.peerRepo.fetchById(input.peerId);
    if (!existing) {
      throw new UnknownPeer(`Peer ${input.peerId} not found`);
    }

    // Left out, the peer stays active or inactive as it is: a caller that
    // read it first could undo an activation mirrored from PAL since.
    const entity = Peer.create({
      peerId: input.peerId,
      http: input.http,
      isActive: input.isActive ?? existing.isActive
    });

    const stored = entity.toObject();
    await this.peerRepo.update(stored);
    return stored;
  }

  async getPeer(peerId: string): Promise<IPeer | undefined> {
    return this.peerRepo.fetchById(peerId);
  }

  async listPeers(): Promise<IPeer[]> {
    return this.peerRepo.fetchAll();
  }

  private async handleCreatePeerCmd(cmd: CreatePeerCmd): Promise<IMessage[]> {
    try {
      const peer = await this.createPeer({
        peerId: cmd.payload.peerId,
        http: cmd.payload.http,
        isActive: cmd.payload.isActive
      });
      return [
        new ILPPeerCreatedEvent(
          { peerId: peer.peerId, http: peer.http, isActive: peer.isActive },
          cmd.requestId
        )
      ];
    } catch (err) {
      return [
        new ILPPeerCreationFailedEvent(
          {
            peerId: cmd.payload.peerId,
            errorName: (err as Error).constructor.name,
            message: (err as Error).message
          },
          cmd.requestId
        )
      ];
    }
  }

  private async handleUpdatePeerCmd(cmd: UpdatePeerCmd): Promise<IMessage[]> {
    try {
      const peer = await this.updatePeer({
        peerId: cmd.payload.peerId,
        http: cmd.payload.http,
        isActive: cmd.payload.isActive
      });
      return [
        new ILPPeerUpdatedEvent(
          { peerId: peer.peerId, http: peer.http, isActive: peer.isActive },
          cmd.requestId
        )
      ];
    } catch (err) {
      return [
        new ILPPeerUpdateFailedEvent(
          {
            peerId: cmd.payload.peerId,
            errorName: (err as Error).constructor.name,
            message: (err as Error).message
          },
          cmd.requestId
        )
      ];
    }
  }

  // Activation state mirrors PAL (PAL is the source of truth)
  private async setPeerActive(
    peerId: string,
    isActive: boolean,
    requestId: string
  ): Promise<IMessage[]> {
    try {
      const existing = await this.peerRepo.fetchById(peerId);
      if (!existing) {
        throw new UnknownPeer(`Peer ${peerId} not found`);
      }

      const peer = await this.updatePeer({
        peerId: existing.peerId,
        http: existing.http,
        isActive
      });
      return [
        new ILPPeerUpdatedEvent(
          { peerId: peer.peerId, http: peer.http, isActive: peer.isActive },
          requestId
        )
      ];
    } catch (err) {
      return [
        new ILPPeerUpdateFailedEvent(
          {
            peerId,
            errorName: (err as Error).constructor.name,
            message: (err as Error).message
          },
          requestId
        )
      ];
    }
  }

  private async handleActivatePeerCmd(
    cmd: ActivatePeerCmd
  ): Promise<IMessage[]> {
    return this.setPeerActive(cmd.payload.peerId, true, cmd.requestId);
  }

  private async handleDeactivatePeerCmd(
    cmd: DeactivatePeerCmd
  ): Promise<IMessage[]> {
    return this.setPeerActive(cmd.payload.peerId, false, cmd.requestId);
  }

  async handleBatch(cmds: IMessage[]): Promise<{ events: IMessage[] }> {
    const events: IMessage[] = [];

    for (const cmd of cmds) {
      const emitted = await this.handleCommand(cmd);
      events.push(...emitted);
    }

    return { events };
  }

  private async handleCommand(cmd: IMessage): Promise<IMessage[]> {
    switch (cmd.msgName) {
      case CreatePeerCmd.name:
        return this.handleCreatePeerCmd(cmd as CreatePeerCmd);
      case UpdatePeerCmd.name:
        return this.handleUpdatePeerCmd(cmd as UpdatePeerCmd);
      case ActivatePeerCmd.name:
        return this.handleActivatePeerCmd(cmd as ActivatePeerCmd);
      case DeactivatePeerCmd.name:
        return this.handleDeactivatePeerCmd(cmd as DeactivatePeerCmd);
      case StartRemoteQuoteCmd.name:
        return this.handleStartRemoteQuote(cmd as StartRemoteQuoteCmd);
      case StartRemotePaymentCmd.name:
        return this.handleStartRemotePayment(cmd as StartRemotePaymentCmd);
      case ProcessPreparePacketCmd.name:
        return this.handleProcessPreparePacket(cmd as ProcessPreparePacketCmd);
      case RespondToRemoteQuoteCmd.name:
        return this.handleRespondToRemoteQuote(cmd as RespondToRemoteQuoteCmd);
      case FulfillInboundPaymentCmd.name:
        return this.handleFulfillInboundPayment(
          cmd as FulfillInboundPaymentCmd
        );
      case RejectInboundPaymentCmd.name:
        return this.handleRejectInboundPayment(cmd as RejectInboundPaymentCmd);
      case ProcessFulfillPacketCmd.name:
        return this.handleProcessFulfillPacket(cmd as ProcessFulfillPacketCmd);
      case ProcessLateFulfillPacketCmd.name:
        return this.handleProcessLateFulfillPacket(
          cmd as ProcessLateFulfillPacketCmd
        );
      case ProcessRejectPacketCmd.name:
        return this.handleProcessRejectPacket(cmd as ProcessRejectPacketCmd);
      case ExpirePacketCmd.name:
        return this.handleExpirePacket(cmd as ExpirePacketCmd);
      case WakePaymentSendCmd.name:
        return this.handleWakePaymentSend(cmd as WakePaymentSendCmd);
      default:
        throw new Error(`Unexpected command: ${cmd.msgName}`);
    }
  }

  private async handleStartRemoteQuote(
    cmd: StartRemoteQuoteCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const peer = await this.peerRepo.fetchById(payload.peerId);
    if (!peer) {
      return [
        new ILPQuoteFailedEvent(
          {
            peerId: payload.peerId,
            paymentIntentId: payload.paymentIntentId,
            quoteId: payload.quoteId,
            rejectMessage: `Peer ${payload.peerId} not found`
          },
          cmd.requestId
        )
      ];
    }

    const sharedSecret = parseSharedSecret(payload.sharedSecret);
    if (!sharedSecret) {
      return [
        new ILPQuoteFailedEvent(
          {
            peerId: payload.peerId,
            paymentIntentId: payload.paymentIntentId,
            quoteId: payload.quoteId,
            rejectMessage: 'missing STREAM shared secret'
          },
          cmd.requestId
        )
      ];
    }

    const { packet, data } = await this.storeProbe({
      peerId: peer.peerId,
      paymentIntentId: payload.paymentIntentId,
      quoteId: payload.quoteId,
      requestId: cmd.requestId,
      sharedSecret: payload.sharedSecret,
      probe: {
        destinationIlpAddress: payload.destinationIlpAddress,
        sourceAmount: payload.sourceAmount,
        sourceAssetCode: payload.sourceAssetCode,
        sourceAssetScale: payload.sourceAssetScale,
        retries: 0
      }
    });
    await this.dispatchProbe(packet, data);

    return [];
  }

  // Stores a new probe, and returns it with the data to send.
  private async storeProbe(args: {
    peerId: string;
    paymentIntentId: string;
    quoteId: string;
    requestId: string;
    sharedSecret: string;
    probe: QuoteProbe;
  }): Promise<{ packet: IPacketCorrelation; data: string }> {
    const { peerId, paymentIntentId, quoteId, requestId, probe } = args;
    const sharedSecret = parseSharedSecret(args.sharedSecret);
    if (!sharedSecret) {
      throw new Error('missing STREAM shared secret');
    }

    const packetId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30_000);
    // A probe cannot be fulfilled, so it asserts no minimum: we are asking
    // what arrives, not demanding a floor. Anything else risks the receiver
    // answering F04 (insufficient destination amount) instead of telling us
    // the rate.
    const encoded = encodeOutgoingStreamPrepare({
      sharedSecret,
      minDestinationAmount: '0'
    });

    const correlation = PacketCorrelation.createQuote({
      packetId,
      peerId,
      paymentIntentId,
      expiresAt,
      quoteId,
      requestId,
      sharedSecret: args.sharedSecret,
      probe
    });
    const packet = correlation.toObject();
    await this.peerRepo.storePacket(packet);
    return { packet, data: encoded.data.toString('base64') };
  }

  private async dispatchProbe(
    packet: IPacketCorrelation,
    data: string
  ): Promise<void> {
    if (packet.kind !== 'QUOTE' || !packet.probe) {
      throw new Error(`Packet ${packet.packetId} is not an outbound probe`);
    }
    await this.peeringClient.dispatch({
      type: 'QUOTE',
      peerId: packet.peerId,
      packetId: packet.packetId,
      paymentIntentId: packet.paymentIntentId,
      quoteId: packet.quoteId,
      destinationIlpAddress: packet.probe.destinationIlpAddress,
      sourceAmount: packet.probe.sourceAmount,
      sourceAssetCode: packet.probe.sourceAssetCode,
      sourceAssetScale: packet.probe.sourceAssetScale,
      expiresAt: packet.expiresAt.toISOString(),
      data
    });
  }

  // A probe refused with F08 is sent again at the amount the F08 names, so a
  // peer that limits packet size still gives us a rate (RZB-2). Returns
  // undefined when there is nothing smaller to try, or no retries left.
  //
  // The smaller probe is kept on the refused one before it leaves. A command
  // that comes again sends that same probe, which the connector sends only
  // once while it awaits the answer. One that expired unanswered may never have
  // left, so nothing else would end the quote.
  private async retryProbeWithinLimit(
    stored: IPacketCorrelation,
    sharedSecret: string | undefined,
    payload: ProcessRejectPacketCmd['payload']
  ): Promise<'sent' | 'expired' | undefined> {
    if (stored.kind === 'QUOTE' && stored.nextProbe) {
      const { packetId, data } = stored.nextProbe;
      const sent = await this.peerRepo.fetchPacketById(packetId);
      if (sent?.state !== 'PENDING') return 'sent';
      if (packetHasExpired(sent.expiresAt)) return 'expired';
      await this.dispatchProbe(sent, data);
      return 'sent';
    }
    if (
      stored.kind !== 'QUOTE' ||
      !stored.probe ||
      !sharedSecret ||
      payload.rejectCode !== REJECT_CODE_AMOUNT_TOO_LARGE ||
      !payload.data ||
      stored.probe.retries >= MAX_PROBE_RETRIES_AFTER_F08
    ) {
      return undefined;
    }
    const limit = decodeAmountTooLargeData(Buffer.from(payload.data, 'base64'));
    const next =
      limit && amountWithinLimit(BigInt(stored.probe.sourceAmount), limit);
    if (!next) return undefined;

    const { packet, data } = await this.storeProbe({
      peerId: stored.peerId,
      paymentIntentId: stored.paymentIntentId,
      quoteId: stored.quoteId,
      requestId: stored.requestId,
      sharedSecret,
      probe: {
        ...stored.probe,
        sourceAmount: next.toString(),
        retries: stored.probe.retries + 1
      }
    });
    await this.peerRepo.updatePacket(
      PacketCorrelation.fromObject(stored)
        .withNextProbe({ packetId: packet.packetId, data })
        .toObject()
    );
    await this.dispatchProbe(packet, data);
    return 'sent';
  }

  private async handleStartRemotePayment(
    cmd: StartRemotePaymentCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const peer = await this.peerRepo.fetchById(payload.peerId);
    if (!peer) {
      return [
        new ILPPaymentFailedEvent(
          {
            peerId: payload.peerId,
            paymentIntentId: payload.paymentIntentId,
            paymentId: payload.paymentId,
            failedAt: new Date().toISOString(),
            reason: ILPPaymentFailureReason.REJECTED,
            rejectMessage: `Peer ${payload.peerId} not found`
          },
          cmd.requestId
        )
      ];
    }

    const sharedSecret = parseSharedSecret(payload.sharedSecret);
    if (!sharedSecret) {
      return [
        new ILPPaymentFailedEvent(
          {
            peerId: payload.peerId,
            paymentIntentId: payload.paymentIntentId,
            paymentId: payload.paymentId,
            failedAt: new Date().toISOString(),
            reason: ILPPaymentFailureReason.REJECTED,
            rejectMessage: 'missing STREAM shared secret'
          },
          cmd.requestId
        )
      ];
    }

    // A redelivered start must not begin the payment again: its send
    // already counts what was sent. While it is still sending, its packets
    // in flight go again, in case the start came again because a dispatch
    // failed. Once it has failed, the failure is reported again.
    const existing = await this.peerRepo.fetchPaymentSend(payload.paymentId);
    if (existing) {
      return existing.state === PaymentSendState.SENDING
        ? this.resumeSend(existing)
        : this.failureEvents(existing);
    }

    return this.continueSend({
      paymentId: payload.paymentId,
      paymentIntentId: payload.paymentIntentId,
      peerId: peer.peerId,
      requestId: cmd.requestId,
      destinationIlpAddress: payload.destinationIlpAddress,
      assetCode: payload.assetCode,
      assetScale: payload.assetScale,
      amount: payload.amount,
      sentAmount: '0',
      deliveredAmount: '0',
      minDestinationAmount: payload.minDestinationAmount,
      sequence: 0,
      inFlight: [],
      sharedSecret: payload.sharedSecret,
      expiresAt: new Date(payload.expiresAt),
      state: PaymentSendState.SENDING
    });
  }

  // Sends what the payment can send now, or ends it (RZB-2):
  // - all of it fulfilled: it is confirmed;
  // - a final error, or its deadline, with no packet left in flight: it
  //   fails with what it sent;
  // - otherwise new packets leave, up to the in-flight limit, unless it is
  //   backing off, ending, or past its deadline.
  // The send is saved before its new packets are dispatched.
  private async continueSend(
    send: IPaymentSend,
    destinationAsset?: { assetCode?: string; assetScale?: number }
  ): Promise<IMessage[]> {
    const inFlight = inFlightOf(send) ?? [];
    if (isFullySent(send) && inFlight.length === 0) {
      await this.peerRepo.savePaymentSend(
        endSend(send, PaymentSendState.COMPLETED)
      );
      const delivered = BigInt(send.deliveredAmount);
      return [
        new ILPPaymentConfirmedEvent(
          {
            peerId: send.peerId,
            paymentIntentId: send.paymentIntentId,
            paymentId: send.paymentId,
            confirmedAt: new Date().toISOString(),
            ...(delivered > 0n && {
              destinationAmount: send.deliveredAmount,
              destinationAssetCode: destinationAsset?.assetCode,
              destinationAssetScale: destinationAsset?.assetScale
            })
          },
          send.requestId
        )
      ];
    }

    // The receiver has no room for another unit of the sender's asset: the
    // payment ends with what it sent (RZB-2), once what is in flight is
    // answered.
    if (!send.ending && receiverIsFull(send)) {
      return this.continueSend(
        endingSend(send, {
          failedAt: new Date().toISOString(),
          reason: ILPPaymentFailureReason.REJECTED,
          rejectMessage: 'the receiver has no room left'
        })
      );
    }

    // A final error ended it: what is in flight is waited for, so that the
    // amount reported sent counts it.
    if (send.ending) {
      if (inFlight.length === 0) return this.failSend(send, send.ending);
      await this.peerRepo.savePaymentSend(send);
      return [];
    }

    const now = new Date();
    // No packet leaves past the payment's deadline: the payment ends, partly
    // paid, once its packets in flight are answered. The first goes as it
    // always has, and the connector expires it.
    if (send.sequence > 0 && packetHasExpired(send.expiresAt)) {
      if (inFlight.length === 0) {
        return this.failSend(send, {
          failedAt: now.toISOString(),
          reason: ILPPaymentFailureReason.EXPIRED
        });
      }
      await this.peerRepo.savePaymentSend(send);
      return [];
    }

    let sending = send;
    if (sending.retryAt) {
      // Backing off: the send timer wakes it when the backoff ends.
      if (new Date(sending.retryAt).getTime() > now.getTime()) {
        await this.peerRepo.savePaymentSend(sending);
        return [];
      }
      sending = { ...sending };
      delete sending.retryAt;
    }

    const toDispatch: SentPacket[] = [];
    for (
      let next = nextPacket(sending, this.maxPacketsInFlight);
      next;
      next = nextPacket(sending, this.maxPacketsInFlight)
    ) {
      const sharedSecret = sending.sharedSecret
        ? parseSharedSecret(sending.sharedSecret)
        : undefined;
      if (!sharedSecret) {
        return this.continueSend(
          endingSend(sending, {
            failedAt: now.toISOString(),
            reason: ILPPaymentFailureReason.REJECTED,
            rejectMessage: 'missing STREAM shared secret'
          })
        );
      }

      const packetId = crypto.randomUUID();
      // Each packet lives a short while, and never past the payment's
      // deadline.
      const expiresAt = new Date(
        Math.min(
          now.getTime() + this.packetExpiryMs,
          new Date(sending.expiresAt).getTime()
        )
      );
      // The receiver must get at least the packet's share of the quote's
      // receive amount, in its own asset (RZB-2). Without a quote the floor
      // is the amount sent, which holds only on a same-asset direct link.
      const encoded = encodeOutgoingStreamPrepare({
        sharedSecret,
        minDestinationAmount: next.minDestinationAmount.toString(),
        sequence: next.sequence
      });

      const correlation = PacketCorrelation.createPayment({
        packetId,
        peerId: sending.peerId,
        paymentIntentId: sending.paymentIntentId,
        expiresAt,
        paymentId: sending.paymentId,
        requestId: sending.requestId,
        executionCondition: encoded.executionCondition.toString('base64'),
        sharedSecret: sending.sharedSecret,
        amount: next.amount.toString()
      });
      const sent: SentPacket = {
        packetId,
        amount: next.amount.toString(),
        executionCondition: encoded.executionCondition.toString('base64'),
        data: encoded.data.toString('base64'),
        expiresAt: expiresAt.toISOString()
      };
      await this.peerRepo.storePacket(correlation.toObject());
      sending = recordPacketSent(sending, next, sent);
      toDispatch.push(sent);
    }

    await this.peerRepo.savePaymentSend(sending);
    for (const sent of toDispatch) {
      await this.dispatchPaymentPacket(sending, sent);
    }
    return [];
  }

  private async dispatchPaymentPacket(
    send: IPaymentSend,
    sent: SentPacket
  ): Promise<void> {
    await this.peeringClient.dispatch({
      type: 'PAYMENT',
      peerId: send.peerId,
      packetId: sent.packetId,
      paymentIntentId: send.paymentIntentId,
      paymentId: send.paymentId,
      destinationIlpAddress: send.destinationIlpAddress,
      amount: sent.amount,
      assetCode: send.assetCode,
      assetScale: send.assetScale,
      expiresAt: packetExpiry(send, sent).toISOString(),
      sharedSecret: send.sharedSecret!,
      executionCondition: sent.executionCondition,
      data: sent.data
    });
  }

  // For a command that came again, perhaps because a dispatch failed or
  // what followed it wasn't saved (RZB-2). A packet in flight that expired,
  // or was answered as expired by a command that failed before it saved the
  // send, counts as a timeout: it may never have left, so nothing else would
  // answer it. A packet still within its expiry isn't dispatched again: the
  // connector forgets a packet once its answer is queued, so the peer could
  // get it twice. One whose dispatch failed goes again once it is lost, as
  // after a wake-up.
  private async resumeSend(send: IPaymentSend): Promise<IMessage[]> {
    const inFlight = inFlightOf(send);
    // A send saved before packets in flight were kept: nothing to send again.
    if (!inFlight) return [];
    let resumed = send;
    for (const current of inFlight) {
      const packet = await this.peerRepo.fetchPacketById(current.packetId);
      // Fulfilled or rejected: that answer carries the payment on.
      if (packet?.state !== 'PENDING' && packet?.state !== 'EXPIRED') continue;
      if (
        packet.state === 'EXPIRED' ||
        packetHasExpired(packetExpiry(send, current))
      ) {
        if (packet.state === 'PENDING') {
          await this.peerRepo.updatePacket(
            PacketCorrelation.fromObject(packet).expire().toObject()
          );
          resumed = recordUnanswered(resumed, current.packetId);
        }
        resumed = recordPacketRetried(resumed, current.packetId);
      }
    }
    return resumed === send ? [] : this.continueSend(resumed);
  }

  // The send timer's wake-up: the send's backoff has ended, its deadline has
  // passed, or a packet in flight is lost (RZB-2). It sends what it can, or
  // ends the payment. A packet whose answer never came, past its expiry and
  // the grace, counts as a timeout: the connector, which expires every
  // packet it holds, never held it. That is also how a packet saved by a
  // wake-up whose dispatch failed goes again. Packets still within their
  // expiry aren't dispatched again: the connector forgets a packet once its
  // answer is queued, so the peer could get it twice.
  private async handleWakePaymentSend(
    cmd: WakePaymentSendCmd
  ): Promise<IMessage[]> {
    const stored = await this.peerRepo.fetchPaymentSend(cmd.payload.paymentId);
    // A wake-up that ended the payment and comes again, because its event
    // never left, reports the failure again.
    if (stored?.state === PaymentSendState.FAILED) {
      return this.failureEvents(stored);
    }
    const send =
      stored?.state === PaymentSendState.SENDING ? stored : undefined;
    const inFlight = send ? inFlightOf(send) : undefined;
    if (!send || !inFlight) return [];
    const now = new Date();
    let woken = send;
    for (const current of inFlight) {
      if (!isLost(send, current, now)) continue;
      const packet = await this.peerRepo.fetchPacketById(current.packetId);
      if (packet?.state === 'PENDING') {
        await this.peerRepo.updatePacket(
          PacketCorrelation.fromObject(packet).expire().toObject()
        );
        woken = recordUnanswered(woken, current.packetId);
      }
      woken = recordPacketRetried(woken, current.packetId, now);
    }
    return this.continueSend(woken);
  }

  // How a payment packet's answer, a Fulfill, a Reject or an expiry, takes
  // part in its payment (RZB-2):
  // - `count`: the packet is in flight in the send, so its answer moves the
  //   payment on. `again` when the packet was answered before: the command
  //   came again because what followed it failed, and the answer counts
  //   now, without answering the packet a second time.
  // - `done`: the answer was counted before, or the packet never left (a
  //   packet stored before a failure, then replaced), or the payment has
  //   ended. It never moves the payment on. A command that came again
  //   counts the packets in flight that expired as timeouts (resumeSend), or
  //   reports again that the payment failed, rather than throwing on a
  //   packet already answered and blocking the commands behind it.
  // - `legacy`: no send, a packet sent before sends were kept, or not a
  //   payment packet: as before.
  private async answerFor(
    stored: IPacketCorrelation,
    answer: (packet: PacketCorrelation) => PacketCorrelation
  ): Promise<
    | { kind: 'count'; send: IPaymentSend; again: boolean }
    | { kind: 'done'; events: IMessage[] }
    | { kind: 'legacy' }
  > {
    if (stored.kind !== 'PAYMENT') return { kind: 'legacy' };
    const send = await this.peerRepo.fetchPaymentSend(stored.paymentId);
    if (!send) return { kind: 'legacy' };
    const answered = stored.state !== 'PENDING';
    const inFlight = inFlightOf(send);
    if (
      send.state === PaymentSendState.SENDING &&
      (inFlight === undefined || isInFlight(send, stored.packetId))
    ) {
      // A send saved before packets in flight were kept counts an answer
      // once, as before.
      if (answered && inFlight === undefined) {
        return { kind: 'legacy' };
      }
      return { kind: 'count', send, again: answered };
    }
    if (!answered) {
      await this.peerRepo.updatePacket(
        answer(PacketCorrelation.fromObject(stored)).toObject()
      );
      // A late Fulfill handled at the same time can write an answered packet
      // back as unanswered, so this can be a repeat too.
      return { kind: 'done', events: this.failureEvents(send) };
    }
    return {
      kind: 'done',
      events:
        send.state === PaymentSendState.SENDING
          ? await this.resumeSend(send)
          : this.failureEvents(send)
    };
  }

  // A temporary error or a timeout for one of the payment's packets: its
  // amount goes again once the send has backed off (RZB-2). A Fulfill that
  // came too late counts as a timeout (RZB-4). A packet with no send fails
  // its payment, as before.
  private async paymentPacketRetried(
    stored: IPacketCorrelation & { kind: 'PAYMENT' },
    route: { kind: 'count'; send: IPaymentSend } | { kind: 'legacy' },
    failure: SendFailure
  ): Promise<IMessage[]> {
    if (route.kind === 'count') {
      return this.continueSend(
        recordPacketRetried(route.send, stored.packetId)
      );
    }
    return this.paymentPacketFailed(stored, failure);
  }

  // A final error for one of the payment's packets: no new packet leaves,
  // and the payment fails once the packets in flight are answered (RZB-2).
  private async paymentPacketEnded(
    stored: IPacketCorrelation & { kind: 'PAYMENT' },
    route: { kind: 'count'; send: IPaymentSend } | { kind: 'legacy' },
    failure: SendFailure
  ): Promise<IMessage[]> {
    if (route.kind === 'count') {
      return this.continueSend(
        recordPacketEnded(route.send, stored.packetId, failure)
      );
    }
    return this.paymentPacketFailed(stored, failure);
  }

  // Ends the payment with what its fulfilled packets sent. A payment that
  // sent part of its amount fails with that part (RZB-2).
  private async failSend(
    send: IPaymentSend,
    failure: SendFailure
  ): Promise<IMessage[]> {
    const failed = { ...endSend(send, PaymentSendState.FAILED), failure };
    await this.peerRepo.savePaymentSend(failed);
    return this.failureEvents(failed);
  }

  // The event that says how a failed payment ended. The send is stored as
  // failed before this is sent, so a command can come again because it never
  // left. Payments accepts a repeat, but without any the payment waits until
  // it expires, and its reservation is never released.
  private failureEvents(send: IPaymentSend): IMessage[] {
    if (send.state !== PaymentSendState.FAILED || !send.failure) return [];
    return [
      new ILPPaymentFailedEvent(
        {
          peerId: send.peerId,
          paymentIntentId: send.paymentIntentId,
          paymentId: send.paymentId,
          ...send.failure,
          sentAmount: send.sentAmount
        },
        send.requestId
      )
    ];
  }

  // Ends an outbound probe with how it ended its quote, and reports that.
  private async endQuote(
    probe: PacketCorrelation,
    result: QuoteResult
  ): Promise<IMessage[]> {
    const ended = probe.withQuoteResult(result).toObject();
    await this.peerRepo.updatePacket(ended);
    return this.quoteResultEvents(ended);
  }

  // The event that says how a probe ended its quote: sent when it ends, and
  // again when a command for it comes again, since the first may never have
  // left. A probe sent again after an F08 has nothing to report.
  private quoteResultEvents(packet: IPacketCorrelation): IMessage[] {
    if (packet.kind !== 'QUOTE' || !packet.result) return [];
    const quote = {
      peerId: packet.peerId,
      paymentIntentId: packet.paymentIntentId,
      quoteId: packet.quoteId
    };
    return 'destinationAmount' in packet.result
      ? [
          new ILPQuoteReceivedEvent(
            {
              ...quote,
              destinationAmount: packet.result.destinationAmount,
              sourceAmount: packet.probe?.sourceAmount
            },
            packet.requestId
          )
        ]
      : [
          new ILPQuoteFailedEvent(
            { ...quote, ...packet.result },
            packet.requestId
          )
        ];
  }

  // A payment packet that failed ends its payment, for packets whose answer
  // doesn't go through the send's packets in flight. Packets sent before
  // payment sends were kept have no send, and fail as they always did.
  private async paymentPacketFailed(
    packet: IPacketCorrelation & { kind: 'PAYMENT' },
    failure: SendFailure
  ): Promise<IMessage[]> {
    const send = await this.peerRepo.fetchPaymentSend(packet.paymentId);
    if (send?.state === PaymentSendState.SENDING) {
      return this.failSend(send, failure);
    }
    // A start handled at the same time ended it already: it failed with what
    // it sent, which an event without a send would leave out.
    if (send) return this.failureEvents(send);
    return [
      new ILPPaymentFailedEvent(
        {
          peerId: packet.peerId,
          paymentIntentId: packet.paymentIntentId,
          paymentId: packet.paymentId,
          ...failure
        },
        packet.requestId
      )
    ];
  }

  private async activeSend(
    paymentId: string
  ): Promise<IPaymentSend | undefined> {
    const send = await this.peerRepo.fetchPaymentSend(paymentId);
    return send?.state === PaymentSendState.SENDING ? send : undefined;
  }

  private async handleProcessPreparePacket(
    cmd: ProcessPreparePacketCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;

    if (packetHasExpired(payload.expiresAt)) {
      await this.rejectInbound(payload, REJECT_CODE_TRANSFER_TIMED_OUT);
      return [];
    }

    const peer = await this.peerRepo.fetchById(payload.peerId);
    if (!peer || peer.isActive === false) {
      await this.rejectInbound(payload, REJECT_CODE_INTERNAL);
      return [];
    }

    const resolved = await this.resolveStreamCredentials(
      payload.destinationIlpAddress
    );
    if (!resolved) {
      await this.rejectInbound(payload, REJECT_CODE_UNEXPECTED_PAYMENT);
      return [];
    }

    if (!/^\d+$/.test(payload.amount)) {
      await this.rejectInbound(payload, REJECT_CODE_INVALID_AMOUNT);
      return [];
    }

    const inboundPrepare = inboundPrepareFrom(payload);
    const streamRef = streamRefFrom({
      sharedSecret: resolved.sharedSecret,
      destinationIlpAddress: inboundPrepare.destinationIlpAddress,
      prepareData: Buffer.from(inboundPrepare.data, 'base64')
    });
    const streamReply = this.streamServer.createReply(
      toIlpPrepare(inboundPrepare)
    );

    if (isIncomingMoney(streamReply)) {
      // resolveStreamCredentials and StreamServer derive the payment tag from
      // the same address by separate code paths. If they ever disagree the
      // packet would be credited to the wrong intent, so refuse it instead.
      if (
        streamReply.paymentTag !== undefined &&
        streamReply.paymentTag !== resolved.paymentIntentId
      ) {
        await this.rejectInbound(payload, REJECT_CODE_UNEXPECTED_PAYMENT);
        return [];
      }

      const paymentId = crypto.randomUUID();
      const requestId = cmd.requestId ?? crypto.randomUUID();
      const correlation = PacketCorrelation.createPayment({
        packetId: payload.packetId,
        peerId: peer.peerId,
        paymentIntentId: resolved.paymentIntentId,
        expiresAt: new Date(payload.expiresAt),
        paymentId,
        requestId,
        inboundPrepare
      });
      if (!(await this.storeInboundPacket(correlation.toObject()))) {
        return [];
      }
      return [
        new ILPPaymentReceivedEvent({
          peerId: peer.peerId,
          packetId: payload.packetId,
          paymentIntentId: resolved.paymentIntentId,
          paymentId,
          sourceAmount: payload.amount,
          requestId,
          expiresAt: payload.expiresAt,
          streamRef
        })
      ];
    }

    // Zero-amount connection probe with a valid condition: stream-receiver
    // fulfills it outright. No money moves, so Payments never hears about it.
    if ('fulfillment' in streamReply) {
      await this.peeringClient.dispatchFulfill({
        peerId: payload.peerId,
        packetId: payload.packetId,
        callbackDeadline: payload.expiresAt,
        fulfillment: streamReply.fulfillment.toString('base64'),
        data: streamReply.data.toString('base64')
      });
      return [];
    }

    // Everything except F05 is a genuine refusal — F02/F06/F00 for a packet we
    // cannot attribute, F04 for a short delivery, F99 for a peer closing the
    // connection. Echo the reply stream-receiver already built rather than
    // dragging it through the quote flow.
    if (streamReply.code !== REJECT_CODE_WRONG_CONDITION) {
      await this.rejectInbound(
        payload,
        streamReply.code,
        streamReply.data.length
          ? streamReply.data.toString('base64')
          : undefined
      );
      return [];
    }

    const correlation = PacketCorrelation.createQuote({
      packetId: payload.packetId,
      peerId: peer.peerId,
      paymentIntentId: resolved.paymentIntentId,
      expiresAt: new Date(payload.expiresAt),
      // Inbound quotes have no Payments quote id and packetId is unique per probe.
      quoteId: payload.packetId,
      requestId: cmd.requestId ?? crypto.randomUUID(),
      inboundPrepare
    });
    if (!(await this.storeInboundPacket(correlation.toObject()))) {
      return [];
    }

    return [
      new ILPQuoteRequestReceivedEvent({
        peerId: peer.peerId,
        packetId: payload.packetId,
        paymentIntentId: resolved.paymentIntentId,
        incomingAmount: payload.amount,
        expiresAt: payload.expiresAt,
        streamRef
      })
    ];
  }

  private async handleRespondToRemoteQuote(
    cmd: RespondToRemoteQuoteCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const stored = await this.peerRepo.fetchPacketById(payload.packetId);
    if (!stored?.inboundPrepare) {
      return [];
    }

    const inboundPrepare = stored.inboundPrepare;
    if (payload.destinationAmount === undefined) {
      await this.rejectInbound(stored, REJECT_CODE_INTERNAL);
      return [];
    }

    const resolved = await this.resolveStreamCredentials(
      inboundPrepare.destinationIlpAddress
    );
    if (!resolved) {
      await this.rejectInbound(stored, REJECT_CODE_INTERNAL);
      return [];
    }

    const prepareData = Buffer.from(inboundPrepare.data, 'base64');
    const data = encodeStreamQuoteReply({
      sharedSecret: resolved.sharedSecret,
      prepareData,
      prepareAmount: payload.destinationAmount,
      assetCode: payload.destinationAssetCode,
      assetScale: payload.destinationAssetScale,
      maxMoney: streamMaxMoneyFrame({
        sharedSecret: resolved.sharedSecret,
        prepareData,
        totals: payload.streamTotals
      })
    });
    if (!data) {
      await this.rejectInbound(stored, REJECT_CODE_INTERNAL);
      return [];
    }

    await this.peeringClient.dispatchReject({
      peerId: payload.peerId,
      packetId: payload.packetId,
      callbackDeadline: inboundPrepare.expiresAt,
      rejectCode: REJECT_CODE_QUOTE_RESPONSE,
      triggeredBy: this.ilpAddress,
      data: data.toString('base64')
    });
    if (stored.state === 'PENDING') {
      await this.peerRepo.updatePacket(
        PacketCorrelation.fromObject(stored).reject().toObject()
      );
    }
    return [];
  }

  private async handleFulfillInboundPayment(
    cmd: FulfillInboundPaymentCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const failedAt = new Date().toISOString();
    const fail = (reason: string, paymentId: string) => [
      new ILPPaymentFulfillmentFailedEvent({
        peerId: payload.peerId,
        packetId: payload.packetId,
        paymentIntentId: payload.paymentIntentId,
        paymentId,
        inboundPaymentId: payload.inboundPaymentId,
        failedAt,
        reason,
        requestId: payload.requestId
      })
    ];

    // Fresh, because a cached packet can lack the mark of an earlier try, and
    // failing it would release money the peer owes.
    const stored = await this.peerRepo.fetchPacketById(payload.packetId, {
      fresh: true
    });
    if (!stored || stored.kind !== 'PAYMENT') {
      return fail('packet_not_found', payload.inboundPaymentId);
    }

    const sent = () => [
      new ILPPaymentFulfillmentSentEvent({
        peerId: payload.peerId,
        packetId: payload.packetId,
        paymentIntentId: payload.paymentIntentId,
        paymentId: stored.paymentId,
        inboundPaymentId: payload.inboundPaymentId,
        fulfilledAt: new Date().toISOString(),
        requestId: payload.requestId
      })
    ];

    // A command delivered again. Reporting a failure would release the money
    // of a packet that was fulfilled.
    if (stored.state === 'FULFILLED') {
      return sent();
    }

    if (stored.state !== 'PENDING') {
      return fail(`packet_${stored.state.toLowerCase()}`, stored.paymentId);
    }

    if (!stored.inboundPrepare) {
      return fail('prepare_snapshot_missing', stored.paymentId);
    }

    const inboundPrepare = stored.inboundPrepare;
    const streamReply = this.streamServer.createReply(
      toIlpPrepare(inboundPrepare)
    );
    if (!isIncomingMoney(streamReply)) {
      return fail('not_fulfillable', stored.paymentId);
    }

    // accept() attaches a receipt for the stream's total when the credentials
    // carried receipt setup. The rewrite keeps that frame, replaces the hop
    // amount and adds the stream's totals.
    streamReply.setTotalReceived(
      payload.streamTotals?.totalReceived ?? payload.receiveAmount
    );
    const fulfill = streamReply.accept();

    const resolved = await this.resolveStreamCredentials(
      inboundPrepare.destinationIlpAddress
    );
    const streamData = resolved
      ? rewriteStreamReplyAmount({
          sharedSecret: resolved.sharedSecret,
          replyData: fulfill.data,
          prepareAmount: payload.receiveAmount,
          assetCode: payload.receiveAssetCode,
          assetScale: payload.receiveAssetScale,
          maxMoney: streamMaxMoneyFrame({
            sharedSecret: resolved.sharedSecret,
            prepareData: Buffer.from(inboundPrepare.data, 'base64'),
            totals: payload.streamTotals
          })
        })
      : undefined;

    // The peer has given up on an expired packet and may not owe its money, so
    // the packet fails, unless an earlier try may have sent the fulfill.
    let packet = PacketCorrelation.fromObject(stored);
    if (!stored.fulfillAttempted) {
      const attempted = packet.attemptFulfill();
      if (!packetHasExpired(stored.expiresAt)) {
        // Before sending, so that a later try knows this one may have sent it.
        await this.peerRepo.updatePacket(attempted.toObject());
      }
      // Checked after storing, which takes time. Nothing has been sent yet, so
      // the packet can still fail, and is stored without the mark.
      if (packetHasExpired(stored.expiresAt)) {
        await this.peerRepo.updatePacket(packet.expire().toObject());
        return fail('packet_expired', stored.paymentId);
      }
      packet = attempted;
    }

    // An error here is thrown on, so the command comes again: the fulfill may
    // have been sent, and reporting a failure would release the packet's money.
    // A peer that gets it twice matches both to one packet, by its id.
    await this.peeringClient.dispatchFulfill({
      peerId: payload.peerId,
      packetId: payload.packetId,
      callbackDeadline: inboundPrepare.expiresAt,
      fulfillment: fulfill.fulfillment.toString('base64'),
      data: streamData?.toString('base64')
    });

    await this.peerRepo.updatePacket(packet.fulfill().toObject());

    return sent();
  }

  private async handleRejectInboundPayment(
    cmd: RejectInboundPaymentCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const stored = await this.peerRepo.fetchPacketById(payload.packetId);
    if (!stored?.inboundPrepare) {
      return [];
    }

    // The peer already has its answer.
    if (stored.state !== 'PENDING') {
      return [];
    }

    await this.sendInboundReject(stored, stored.inboundPrepare, payload);
    // After sending, so that a command whose reject was lost sends it again.
    await this.peerRepo.updatePacket(
      PacketCorrelation.fromObject(stored).reject().toObject()
    );
    return [];
  }

  private async sendInboundReject(
    stored: IPacketCorrelation,
    inboundPrepare: InboundPrepareSnapshot,
    payload: RejectInboundPaymentCmdPayload
  ): Promise<void> {
    if (payload.overIncomingAmount) {
      await this.rejectOverIncomingAmount(
        stored,
        inboundPrepare,
        payload.overIncomingAmount
      );
      return;
    }

    const rejectCode = payload.rejectCode ?? REJECT_CODE_INTERNAL;
    const streamReply = this.streamServer.createReply(
      toIlpPrepare(inboundPrepare)
    );
    if (isIncomingMoney(streamReply)) {
      // Take the STREAM framing from the library — finalDecline adds the
      // ConnectionClose frame that tells the sender not to retry — but keep
      // the reject code Payments chose. temporaryDecline/finalDecline are
      // hardcoded to T00/F99, and collapsing every failure into one of those
      // loses why the payment was refused.
      const reply = isFinalRejectCode(rejectCode)
        ? streamReply.finalDecline()
        : streamReply.temporaryDecline();
      await this.rejectInbound(
        stored,
        rejectCode,
        reply.data.toString('base64')
      );
      return;
    }

    await this.rejectInbound(stored, rejectCode);
  }

  // No ConnectionClose frame: the sender may go on with packets that fit.
  private async rejectOverIncomingAmount(
    stored: IPacketCorrelation,
    inboundPrepare: InboundPrepareSnapshot,
    over: NonNullable<RejectInboundPaymentCmdPayload['overIncomingAmount']>
  ): Promise<void> {
    const resolved = await this.resolveStreamCredentials(
      inboundPrepare.destinationIlpAddress
    );
    const prepareData = Buffer.from(inboundPrepare.data, 'base64');
    const data =
      resolved &&
      encodeStreamQuoteReply({
        sharedSecret: resolved.sharedSecret,
        prepareData,
        prepareAmount: over.receiveAmount,
        assetCode: over.receiveAssetCode,
        assetScale: over.receiveAssetScale,
        maxMoney: streamMaxMoneyFrame({
          sharedSecret: resolved.sharedSecret,
          prepareData,
          totals: over.streamTotals
        })
      });
    await this.rejectInbound(
      stored,
      REJECT_CODE_OVER_INCOMING_AMOUNT,
      data?.toString('base64')
    );
  }

  // An inbound packet id is the peer's Request-Id, so it can match a packet
  // we already hold. Returns false when the prepare must go no further.
  // ProcessPreparePacketCmd is keyed by packetId, so no other prepare can
  // store this id between the check and the insert.
  private async storeInboundPacket(
    packet: IPacketCorrelation
  ): Promise<boolean> {
    const existing = await this.peerRepo.fetchPacketById(packet.packetId);
    if (!existing) {
      await this.peerRepo.storePacket(packet);
      return true;
    }

    // The same peer sending the same id again is a redelivered command or a
    // retried POST. The peer matches replies by Request-Id, so any reply here
    // would settle the packet we already hold
    if (existing.inboundPrepare && existing.peerId === packet.peerId) {
      return false;
    }
    await this.rejectInbound(packet, REJECT_CODE_BAD_REQUEST);
    return false;
  }

  private async rejectInbound(
    context: {
      peerId: string;
      packetId: string;
      expiresAt: Date | string;
    },
    rejectCode: string = REJECT_CODE_INTERNAL,
    data?: string
  ): Promise<void> {
    const callbackDeadline =
      context.expiresAt instanceof Date
        ? context.expiresAt.toISOString()
        : context.expiresAt;
    await this.peeringClient.dispatchReject({
      peerId: context.peerId,
      packetId: context.packetId,
      callbackDeadline,
      rejectCode,
      triggeredBy: this.ilpAddress,
      data
    });
  }

  private async handleProcessFulfillPacket(
    cmd: ProcessFulfillPacketCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const stored = await this.peerRepo.fetchPacketById(payload.packetId);
    if (!stored) {
      throw new PacketNotFound(`Packet ${payload.packetId} not found`);
    }
    const route = await this.answerFor(stored, (packet) =>
      answerOfUncounted(packet, payload)
    );
    if (route.kind === 'done') {
      await this.logIfUncounted(stored, payload);
      return [
        ...route.events,
        ...(await this.processFulfillForFinishedPacket(stored, payload))
      ];
    }
    if (route.kind === 'legacy' && stored.state !== 'PENDING') {
      return this.processFulfillForFinishedPacket(stored, payload);
    }
    const again = route.kind === 'count' && route.again;

    // Read before transitioning: going terminal drops the secret so it isn't
    // left at rest in the correlation. A packet answered before has dropped
    // it already; its send still has it.
    const paymentSecret =
      stored.kind === 'PAYMENT'
        ? (stored.sharedSecret ??
          (route.kind === 'count' ? route.send.sharedSecret : undefined))
        : undefined;

    if (stored.kind === 'PAYMENT' && again && stored.state !== 'FULFILLED') {
      // It failed before: it had expired, or its Fulfill didn't match.
      await this.processFulfillForFinishedPacket(stored, payload);
      return stored.state === 'EXPIRED'
        ? this.paymentPacketRetried(stored, route, {
            failedAt: payload.fulfilledAt,
            reason: 'EXPIRED'
          })
        : this.paymentPacketEnded(stored, route, {
            failedAt: payload.fulfilledAt,
            reason: 'REJECTED'
          });
    }

    if (stored.kind === 'PAYMENT' && !again) {
      if (packetHasExpired(stored.expiresAt)) {
        // Too late to deliver: the packet fails, and only this packet
        // (RZB-4). It counts as a timeout, so its amount goes again. A
        // Fulfill that matches is kept, since the peer may have paid it.
        let expired = PacketCorrelation.fromObject(stored).expire();
        if (
          fulfillmentMatches(payload.fulfillment, stored.executionCondition)
        ) {
          expired = expired.recordLateFulfill(timeOf(payload.fulfilledAt));
        }
        await this.peerRepo.updatePacket(expired.toObject());
        return this.paymentPacketRetried(stored, route, {
          failedAt: payload.fulfilledAt,
          reason: 'EXPIRED'
        });
      }

      if (!fulfillmentMatches(payload.fulfillment, stored.executionCondition)) {
        const rejected = PacketCorrelation.fromObject(stored)
          .reject()
          .toObject();
        await this.peerRepo.updatePacket(rejected);
        return this.paymentPacketEnded(stored, route, {
          failedAt: payload.fulfilledAt,
          reason: 'REJECTED'
        });
      }
    }

    const transitioned = again
      ? stored
      : PacketCorrelation.fromObject(stored).fulfill().toObject();
    if (!again) await this.peerRepo.updatePacket(transitioned);

    if (transitioned.kind === 'PAYMENT') {
      const streamReply =
        payload.data && paymentSecret
          ? decodeStreamReply(
              Buffer.from(paymentSecret, 'base64url'),
              Buffer.from(payload.data, 'base64')
            )
          : undefined;
      const destination =
        streamReply && !streamReply.connectionClosed
          ? {
              destinationAmount: streamReply.prepareAmount,
              destinationAssetCode: streamReply.assetCode,
              destinationAssetScale: streamReply.assetScale
            }
          : undefined;

      const send =
        route.kind === 'count'
          ? route.send
          : await this.peerRepo.fetchPaymentSend(transitioned.paymentId);
      // A start handled at the same time failed it at its deadline: one
      // packet's Fulfill doesn't confirm the whole payment.
      if (send?.state === PaymentSendState.FAILED) {
        this.logUncountedFulfill(transitioned);
        return this.failureEvents(send);
      }
      if (send?.state === PaymentSendState.SENDING) {
        // The receiver's room counts even from a reply that closed the
        // connection; its amount doesn't show a rate.
        const replied = streamReply
          ? recordReply(send, BigInt(transitioned.amount ?? '0'), {
              ...(!streamReply.connectionClosed && {
                prepareAmount: streamReply.prepareAmount
              }),
              receiveMax: streamReply.receiveMax,
              totalReceived: streamReply.totalReceived
            })
          : send;
        return this.continueSend(
          recordPacketFulfilled(
            replied,
            transitioned.packetId,
            BigInt(transitioned.amount ?? '0'),
            destination?.destinationAmount !== undefined
              ? BigInt(destination.destinationAmount)
              : undefined
          ),
          {
            assetCode: destination?.destinationAssetCode,
            assetScale: destination?.destinationAssetScale
          }
        );
      }

      return [
        new ILPPaymentConfirmedEvent(
          {
            peerId: transitioned.peerId,
            paymentIntentId: transitioned.paymentIntentId,
            paymentId: transitioned.paymentId,
            confirmedAt: payload.fulfilledAt,
            ...destination
          },
          transitioned.requestId
        )
      ];
    }

    // Quote probes don't fulfill
    return [];
  }

  // For a Fulfill whose payment had already ended: logs it when its packet
  // was fulfilled in time and never counted. It wasn't counted if this is
  // its first answer, or if the start that ended the payment found it
  // unanswered. A late one is kept on the packet instead (RZB-4).
  private async logIfUncounted(
    stored: IPacketCorrelation,
    payload: ProcessFulfillPacketCmd['payload']
  ): Promise<void> {
    if (
      stored.kind !== 'PAYMENT' ||
      !fulfillmentMatches(payload.fulfillment, stored.executionCondition)
    ) {
      return;
    }
    if (stored.state === 'PENDING') {
      if (!packetHasExpired(stored.expiresAt)) this.logUncountedFulfill(stored);
      return;
    }
    if (stored.state !== 'FULFILLED') return;
    const send = await this.peerRepo.fetchPaymentSend(stored.paymentId);
    if (send?.unansweredPacketIds?.includes(stored.packetId)) {
      this.logUncountedFulfill(stored);
    }
  }

  // The peer was paid a packet that the payment's failure leaves out of what
  // it sent, because a start ended the payment while the Fulfill was handled.
  private logUncountedFulfill(
    packet: IPacketCorrelation & { kind: 'PAYMENT' }
  ): void {
    this.logger.error(
      {
        packetId: packet.packetId,
        paymentId: packet.paymentId,
        paymentIntentId: packet.paymentIntentId,
        peerId: packet.peerId,
        amount: packet.amount
      },
      `Packet ${packet.packetId} was fulfilled after payment ${packet.paymentId} failed, and is not in its sent amount; needs reconciliation`
    );
  }

  // The connector produces a packet's command before it forgets the packet,
  // so a command can come twice: the peer retried its callback, or a send
  // that failed was written anyway. A Fulfill can also follow the R00 that
  // the expiry worker produced first. Throwing would only redeliver it, and
  // hold up the commands behind it.
  //
  // A payment's send is stored as completed before its confirmation is sent,
  // so a Fulfill can also come again because the confirmation never left. A
  // matching one confirms the payment again: Payments accepts a repeat, but
  // without any confirmation the sender is never debited. The repeat has no
  // destination amount, since the secret that decrypts it is gone. A
  // fulfilled packet doesn't confirm a payment that is still sending, or
  // that failed partly paid (RZB-2).
  //
  // On a packet that failed, a matching Fulfill is recorded as late, since
  // the peer may have paid it. Any other Fulfill is dropped.
  private async processFulfillForFinishedPacket(
    stored: IPacketCorrelation,
    payload: ProcessFulfillPacketCmd['payload']
  ): Promise<IMessage[]> {
    if (
      stored.kind !== 'PAYMENT' ||
      stored.inboundPrepare ||
      stored.state === 'PENDING' ||
      !fulfillmentMatches(payload.fulfillment, stored.executionCondition)
    ) {
      return [];
    }
    if (stored.state === 'FULFILLED') {
      // A packet sent before sends were kept has none, and was the whole
      // payment.
      const send = await this.peerRepo.fetchPaymentSend(stored.paymentId);
      if (send && send.state !== PaymentSendState.COMPLETED) return [];
      return [
        new ILPPaymentConfirmedEvent(
          {
            peerId: stored.peerId,
            paymentIntentId: stored.paymentIntentId,
            paymentId: stored.paymentId,
            confirmedAt: payload.fulfilledAt
          },
          stored.requestId
        )
      ];
    }
    const recorded = PacketCorrelation.fromObject(stored)
      .recordLateFulfill(timeOf(payload.fulfilledAt))
      .toObject();
    await this.peerRepo.updatePacket(recorded);
    return [];
  }

  // A Fulfill the connector got after it had given up on the packet. It
  // only records the packet as late-fulfilled: the payment has failed, or
  // will at its R00, so there is nothing to confirm. Anything that isn't a
  // matching Fulfill from the packet's own peer, processed after expiry, is
  // dropped: throwing would only redeliver it.
  private async handleProcessLateFulfillPacket(
    cmd: ProcessLateFulfillPacketCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const stored = await this.peerRepo.fetchPacketById(payload.packetId);
    if (
      !stored ||
      stored.peerId !== payload.peerId ||
      stored.kind !== 'PAYMENT' ||
      stored.inboundPrepare ||
      stored.state === 'FULFILLED' ||
      (stored.state === 'PENDING' && !packetHasExpired(stored.expiresAt)) ||
      !fulfillmentMatches(payload.fulfillment, stored.executionCondition)
    ) {
      return [];
    }
    const recorded = PacketCorrelation.fromObject(stored)
      .recordLateFulfill(timeOf(payload.fulfilledAt))
      .toObject();
    await this.peerRepo.updatePacket(recorded);
    return [];
  }

  private async handleProcessRejectPacket(
    cmd: ProcessRejectPacketCmd
  ): Promise<IMessage[]> {
    const payload = cmd.payload;
    const stored = await this.peerRepo.fetchPacketById(payload.packetId);
    if (!stored) {
      throw new PacketNotFound(`Packet ${payload.packetId} not found`);
    }
    const route = await this.answerFor(stored, (packet) => packet.reject());
    if (route.kind === 'done') return route.events;
    if (stored.kind === 'QUOTE')
      return this.processQuoteReject(stored, payload);
    // A Reject (an R00 included) that lost the race with the packet's
    // Fulfill, or a repeat for a packet that has no send: the packet's
    // outcome is already decided.
    if (
      stored.state === 'FULFILLED' ||
      (route.kind === 'legacy' && stored.state !== 'PENDING')
    ) {
      return [];
    }
    const again = route.kind === 'count' && route.again;
    if (!again) {
      await this.peerRepo.updatePacket(
        PacketCorrelation.fromObject(stored).reject().toObject()
      );
    }

    const send =
      route.kind === 'count'
        ? route.send
        : await this.activeSend(stored.paymentId);
    const refusedAmount = BigInt(stored.amount ?? '0');

    // A packet the receiver refused with F99 because it arrived as more than
    // the room it reports: something else took from the room, or the packet
    // was sized before the sender heard it fall. The next packet is sized to
    // that room, and the payment carries on (RZB-2, RZB-3). With no room
    // left, the payment ends with what it sent. Any other F99, or a reply
    // that closed the connection, ends it, as before.
    const paymentSecret =
      stored.kind === 'PAYMENT'
        ? (stored.sharedSecret ?? send?.sharedSecret)
        : undefined;
    const refusal =
      send &&
      payload.rejectCode === REJECT_CODE_OVER_INCOMING_AMOUNT &&
      payload.data &&
      paymentSecret
        ? decodeStreamReply(
            Buffer.from(paymentSecret, 'base64url'),
            Buffer.from(payload.data, 'base64')
          )
        : undefined;
    if (
      send &&
      refusal &&
      !refusal.connectionClosed &&
      refusedForRoomInFlight(send, stored.packetId, refusedAmount, refusal)
    ) {
      const refused = recordRefusedForRoom(
        send,
        stored.packetId,
        refusedAmount,
        refusal
      );
      if (
        receiverIsFull(refused) ||
        (refused.resentForRoom ?? 0) <= MAX_PACKET_RESENDS_FOR_ROOM
      ) {
        return this.continueSend(refused);
      }
    }

    // A packet refused with F08 is sent again, smaller, and every later
    // packet of the payment stays at or below what the F08 named (RZB-2).
    const limit =
      send &&
      payload.rejectCode === REJECT_CODE_AMOUNT_TOO_LARGE &&
      payload.data
        ? decodeAmountTooLargeData(Buffer.from(payload.data, 'base64'))
        : undefined;
    const smaller = limit && amountWithinLimit(refusedAmount, limit);
    if (send && smaller) {
      const limited = limitPacketSize(
        send,
        stored.packetId,
        refusedAmount,
        smaller
      );
      if ((limited.resentAfterF08 ?? 0) <= MAX_PACKET_RESENDS_AFTER_F08) {
        return this.continueSend(limited);
      }
    }

    const failure: SendFailure = {
      failedAt: payload.rejectedAt,
      reason:
        payload.rejectCode === REJECT_CODE_TRANSFER_TIMED_OUT
          ? 'EXPIRED'
          : 'REJECTED',
      rejectCode: payload.rejectCode,
      rejectMessage: payload.rejectMessage
    };
    // A temporary error (T04 among them) or a timeout (R00) backs off and
    // goes again (RZB-2). Anything else ends the payment: a final error, and
    // the other relative errors, R01 (too little source amount), R02 (too
    // little time) and R99, which a retry at the same rate and expiry would
    // only meet again until the deadline.
    return isRetryableRejectCode(payload.rejectCode)
      ? this.paymentPacketRetried(stored, route, failure)
      : this.paymentPacketEnded(stored, route, failure);
  }

  private async processQuoteReject(
    stored: IPacketCorrelation & { kind: 'QUOTE' },
    payload: ProcessRejectPacketCmd['payload']
  ): Promise<IMessage[]> {
    // Only our own probes get a reject from the peer.
    if (stored.inboundPrepare) return [];
    if (stored.state !== 'PENDING') return this.quoteResultEvents(stored);

    const rejected = PacketCorrelation.fromObject(stored).reject();
    // The smaller probe leaves before this one is stored as rejected. If it
    // fails to leave, the command comes again and finds this probe, and the
    // secret it needs, as they were.
    const retry = await this.retryProbeWithinLimit(
      stored,
      stored.sharedSecret,
      payload
    );
    if (retry === 'sent') {
      await this.peerRepo.updatePacket(rejected.toObject());
      return [];
    }
    if (retry === 'expired') return this.endQuote(rejected, { expired: true });

    const streamReply =
      payload.data && stored.sharedSecret
        ? decodeStreamReply(
            Buffer.from(stored.sharedSecret, 'base64url'),
            Buffer.from(payload.data, 'base64')
          )
        : undefined;
    // Decrypting under our secret proves the receiver sent it, but not that
    // it is an answer. A transient reject means "ask again" and a
    // ConnectionClose means the receiver refused.
    // Neither carries a rate
    const destinationAmount =
      streamReply &&
      !streamReply.connectionClosed &&
      isFinalRejectCode(payload.rejectCode)
        ? streamReply.prepareAmount
        : undefined;
    return this.endQuote(
      rejected,
      destinationAmount !== undefined
        ? { destinationAmount }
        : {
            rejectCode: payload.rejectCode,
            rejectMessage: payload.rejectMessage,
            expired: payload.rejectCode === REJECT_CODE_TRANSFER_TIMED_OUT
          }
    );
  }

  private async handleExpirePacket(cmd: ExpirePacketCmd): Promise<IMessage[]> {
    const payload = cmd.payload;
    const stored = await this.peerRepo.fetchPacketById(payload.packetId);
    if (!stored) {
      throw new PacketNotFound(`Packet ${payload.packetId} not found`);
    }
    const route = await this.answerFor(stored, (packet) => packet.expire());
    if (route.kind === 'done') return route.events;

    if (stored.kind === 'QUOTE') {
      if (stored.state !== 'PENDING') return this.quoteResultEvents(stored);
      const expired = PacketCorrelation.fromObject(stored).expire();
      if (stored.inboundPrepare) {
        await this.peerRepo.updatePacket(expired.toObject());
        return [];
      }
      return this.endQuote(expired, { expired: true });
    }

    // An expiry that lost the race with the packet's Fulfill, or a repeat for
    // a packet that has no send: the packet's outcome is already decided.
    if (
      stored.state === 'FULFILLED' ||
      (route.kind === 'legacy' && stored.state !== 'PENDING')
    ) {
      return [];
    }
    if (stored.state === 'PENDING') {
      await this.peerRepo.updatePacket(
        PacketCorrelation.fromObject(stored).expire().toObject()
      );
    }

    // A timeout: the packet's amount goes again, once the send has backed
    // off (RZB-2).
    return this.paymentPacketRetried(stored, route, {
      failedAt: payload.expiredAt,
      reason: 'EXPIRED'
    });
  }
}
