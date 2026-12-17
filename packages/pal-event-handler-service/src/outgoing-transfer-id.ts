import { createHash } from 'node:crypto';

// Must never change: an approval that comes again after an upgrade has to get
// the same id as before.
const NAMESPACE = '6f0b7c1e-3d0a-4a53-9a5e-2c8f4b1d7e90';

/**
 * The ledger transfer id of an outgoing payment, as a UUID v5. An approval that
 * comes again gets the same id, so its amount is held once (RHY-293). It is made
 * of both ids because Payments checks a payment id only within its intent.
 */
export function outgoingTransferId(
  paymentIntentId: string,
  paymentId: string
): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replaceAll('-', ''), 'hex'))
    .update(JSON.stringify([paymentIntentId, paymentId]))
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC variant
  return hash
    .toString('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
