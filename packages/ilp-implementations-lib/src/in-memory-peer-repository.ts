import {
  IPacketCorrelation,
  IPaymentSend,
  IPeer,
  IPeerRepository,
  PaymentSendConflict,
  wakeAtOf
} from 'ilp-domain-lib';

export class InMemoryPeerRepository implements IPeerRepository {
  private readonly _peers = new Map<string, IPeer>();
  private readonly _packets = new Map<string, IPacketCorrelation>();
  private readonly _sends = new Map<string, IPaymentSend>();

  constructor(seedPeers: IPeer[] = []) {
    for (const peer of seedPeers) {
      this._peers.set(peer.peerId, peer);
    }
  }

  async fetchById(peerId: string): Promise<IPeer | undefined> {
    return this._peers.get(peerId);
  }

  async fetchAll(): Promise<IPeer[]> {
    return Array.from(this._peers.values());
  }

  async store(peer: IPeer): Promise<void> {
    this._peers.set(peer.peerId, peer);
  }

  async update(peer: IPeer): Promise<void> {
    this._peers.set(peer.peerId, peer);
  }

  async fetchPacketById(
    packetId: string
  ): Promise<IPacketCorrelation | undefined> {
    return this._packets.get(packetId);
  }

  async storePacket(packet: IPacketCorrelation): Promise<void> {
    this._packets.set(packet.packetId, packet);
  }

  async updatePacket(packet: IPacketCorrelation): Promise<void> {
    this._packets.set(packet.packetId, packet);
  }

  async fetchPaymentSend(paymentId: string): Promise<IPaymentSend | undefined> {
    const send = this._sends.get(paymentId);
    return send ? { ...send } : undefined;
  }

  async savePaymentSend(send: IPaymentSend): Promise<void> {
    const saved = this._sends.get(send.paymentId);
    if (saved && saved.revision !== send.revision) {
      throw new PaymentSendConflict(
        `The send of payment ${send.paymentId} changed since it was read`
      );
    }
    const kept: IPaymentSend = {
      ...send,
      revision: (send.revision ?? 0) + 1
    };
    const wakeAt = wakeAtOf(send);
    if (wakeAt) kept.wakeAt = wakeAt;
    else delete kept.wakeAt;
    this._sends.set(send.paymentId, kept);
  }

  async fetchWakeablePaymentSends(
    now: Date,
    limit: number
  ): Promise<IPaymentSend[]> {
    return Array.from(this._sends.values())
      .filter(
        (send) =>
          send.state === 'SENDING' &&
          send.wakeAt !== undefined &&
          send.wakeAt.getTime() <= now.getTime()
      )
      .sort((a, b) => a.wakeAt!.getTime() - b.wakeAt!.getTime())
      .slice(0, limit)
      .map((send) => ({ ...send }));
  }

  async fetchLateFulfilledPackets(
    peerId: string,
    since: Date
  ): Promise<IPacketCorrelation[]> {
    return [...this._packets.values()]
      .filter(
        (packet) =>
          packet.peerId === peerId &&
          packet.kind === 'PAYMENT' &&
          packet.lateFulfilledAt !== undefined &&
          packet.lateFulfilledAt.getTime() >= since.getTime()
      )
      .sort((a, b) => lateFulfilledTime(a) - lateFulfilledTime(b));
  }
}

function lateFulfilledTime(packet: IPacketCorrelation): number {
  return packet.kind === 'PAYMENT' && packet.lateFulfilledAt
    ? packet.lateFulfilledAt.getTime()
    : 0;
}
