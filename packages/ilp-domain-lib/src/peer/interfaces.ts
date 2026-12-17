import type { IPacketCorrelation } from '../packet/interfaces';
import type { IPaymentSend } from '../send';

// ILP peer connector configuration
// The ILP BC only owns the connector configuration needed to exchange packets
// with the peer. `peerId` references the PAL peer.
export interface PeerHttpOutgoingConfig {
  // Where we POST prepares to this peer.
  endpoint: string;
  // Where we POST fulfills/rejects for prepares this peer sent us.
  callbackEndpoint: string;
  authToken: string;
}

export interface PeerHttpIncomingConfig {
  authToken?: string;
}

export interface PeerHttpConfig {
  outgoing: PeerHttpOutgoingConfig;
  incoming?: PeerHttpIncomingConfig;
}

export interface IPeer {
  peerId: string;
  http: PeerHttpConfig;
  isActive?: boolean;
  packetCorrelations?: IPacketCorrelation[];
}

export interface IPeerReader {
  fetchById(peerId: string): Promise<IPeer | undefined>;
  fetchAll(): Promise<IPeer[]>;
  // Outbound payment packets of a peer whose Fulfill came after Rhyza had
  // given up on the packet, expired or rejected (RZB-4), with lateFulfilledAt
  // at or after `since`, oldest first.
  fetchLateFulfilledPackets(
    peerId: string,
    since: Date
  ): Promise<IPacketCorrelation[]>;
}

export interface IPeerStore extends IPeerReader {
  store(peer: IPeer): Promise<void>;
  update(peer: IPeer): Promise<void>;
  // `fresh` reads past any cache, for a decision a stale packet would get wrong.
  fetchPacketById(
    packetId: string,
    options?: { fresh?: boolean }
  ): Promise<IPacketCorrelation | undefined>;
  storePacket(packet: IPacketCorrelation): Promise<void>;
  updatePacket(packet: IPacketCorrelation): Promise<void>;
  // An outgoing payment's send, by its payment id (RZB-2).
  fetchPaymentSend(paymentId: string): Promise<IPaymentSend | undefined>;
  // Saves the send if no other save came since it was read, by its
  // revision, and throws PaymentSendConflict if one did.
  savePaymentSend(send: IPaymentSend): Promise<void>;
  // Sends still sending that wait on the clock: their backoff has ended,
  // their deadline has passed, or a packet in flight is lost (isLost), at
  // `now`. At most `limit`.
  fetchWakeablePaymentSends(now: Date, limit: number): Promise<IPaymentSend[]>;
}

export type IPeerRepository = IPeerStore;
