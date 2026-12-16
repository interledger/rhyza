import { OutboundPacketCorrelation } from './types';

export interface ITransportCorrelationStore {
  storeOutboundCorrelation(
    packetId: string,
    correlation: OutboundPacketCorrelation
  ): Promise<void>;
  hasOutboundCorrelation(packetId: string): Promise<boolean>;
  // Reads without deleting: a response's correlation is kept until the
  // command made from it is acknowledged, then taken.
  getOutboundCorrelation(
    packetId: string
  ): Promise<OutboundPacketCorrelation | undefined>;
  takeOutboundCorrelation(
    packetId: string
  ): Promise<OutboundPacketCorrelation | undefined>;

  // Shared outbound expiry index (Redis ZSET otherwise in-memory in tests).
  // Any replica can claim due packetIds. takeOutboundCorrelation is atomic,
  // but a callback and the expiry worker can both read the correlation and
  // both produce a command: the peer aggregate ignores the one that comes
  // second.
  scheduleOutboundExpiry(packetId: string, expiresAt: string): Promise<void>;
  cancelOutboundExpiry(packetId: string): Promise<void>;
  claimExpiredOutbound(limit?: number): Promise<string[]>;
}
