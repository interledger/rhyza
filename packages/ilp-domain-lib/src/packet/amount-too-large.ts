export const REJECT_CODE_AMOUNT_TOO_LARGE = 'F08';

export interface AmountTooLargeData {
  receivedAmount: bigint;
  maximumAmount: bigint;
}

// RFC 27: an F08's data is the amount the rejecting connector received and
// the most it would have taken, each a UInt64, in that connector's units.
export function decodeAmountTooLargeData(
  data: Buffer
): AmountTooLargeData | undefined {
  if (data.length < 16) return undefined;
  return {
    receivedAmount: data.readBigUInt64BE(0),
    maximumAmount: data.readBigUInt64BE(8)
  };
}

// The largest amount to send instead of `sent`, in the sender's units. The
// F08's amounts are in the rejecting connector's units, so only their ratio
// carries over. Undefined when the F08 gives nothing smaller to try.
export function amountWithinLimit(
  sent: bigint,
  limit: AmountTooLargeData
): bigint | undefined {
  const { receivedAmount, maximumAmount } = limit;
  if (receivedAmount <= 0n || maximumAmount >= receivedAmount) {
    return undefined;
  }
  const next = (sent * maximumAmount) / receivedAmount;
  return next > 0n && next < sent ? next : undefined;
}
