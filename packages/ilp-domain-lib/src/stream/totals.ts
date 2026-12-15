'use strict';

import { createHash } from 'node:crypto';
import {
  Frame,
  FrameType,
  Packet,
  StreamMaxMoneyFrame
} from 'ilp-protocol-stream/dist/src/packet.js';
import { decryptStreamData, ENCRYPTION_KEY_STRING, hmacSha256 } from './decode';

const MAX_UINT64 = 2n ** 64n - 1n;

/** What a reply tells the sender about its stream, in the receiving asset. */
export interface StreamTotals {
  totalReceived: string;
  /** The most the stream may deliver in total. Absent when there is no limit. */
  receiveMax?: string;
}

/**
 * The stream a prepare's money goes to, or undefined when it names none or
 * splits over several: one amount then can't be put down to one stream.
 */
function moneyStreamId(
  sharedSecret: Buffer,
  prepareData: Buffer
): string | undefined {
  let frames: Frame[];
  try {
    frames = Packet._deserializeUnencrypted(
      decryptStreamData(
        hmacSha256(sharedSecret, ENCRYPTION_KEY_STRING),
        prepareData
      )
    ).frames;
  } catch {
    return undefined;
  }

  const ids = new Set<string>();
  for (const frame of frames) {
    if (frame.type === FrameType.StreamMoney) {
      ids.add(frame.streamId.toString());
    }
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

/**
 * Names one stream of one connection, so that Payments can total what it
 * delivered without knowing STREAM. The destination address identifies the
 * connection, and is hashed because it stands for its credentials.
 */
export function streamRefFrom(input: {
  sharedSecret: Buffer;
  destinationIlpAddress: string;
  prepareData: Buffer;
}): string | undefined {
  const streamId = moneyStreamId(input.sharedSecret, input.prepareData);
  if (streamId === undefined) {
    return undefined;
  }
  const connectionId = createHash('sha256')
    .update(input.destinationIlpAddress, 'ascii')
    .digest('hex');
  return `${connectionId}:${streamId}`;
}

/** The `StreamMaxMoney` frame that answers a prepare, when there are totals. */
export function streamMaxMoneyFrame(input: {
  sharedSecret: Buffer;
  prepareData: Buffer;
  totals?: StreamTotals;
}): StreamMaxMoneyFrame | undefined {
  if (!input.totals) {
    return undefined;
  }
  const streamId = moneyStreamId(input.sharedSecret, input.prepareData);
  if (streamId === undefined) {
    return undefined;
  }
  const { receiveMax, totalReceived } = input.totals;
  return new StreamMaxMoneyFrame(
    streamId,
    toUint64(receiveMax ?? MAX_UINT64),
    toUint64(totalReceived)
  );
}

function toUint64(value: string | bigint): string {
  const amount = BigInt(value);
  return String(amount > MAX_UINT64 ? MAX_UINT64 : amount);
}
