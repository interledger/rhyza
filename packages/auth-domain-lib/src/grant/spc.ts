import { randomBytes } from 'crypto';
import { AccessType, IGrant, ISpcAccount, ISpcInteraction } from './interfaces';

const SPC_CHALLENGE_BYTES = 32;
const SPC_CHALLENGE_EXPIRY_MS = 600_000; // 10 minutes

/** 1x1 transparent PNG: SPC requires an icon, and the browser must be able to load it. */
export const DEFAULT_SPC_INSTRUMENT_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+P+/HgAFhAJ/wlseKgAAAABJRU5ErkJggg==';

export function hasStartMethod(
  startMethods: readonly string[] | undefined,
  method: 'REDIRECT' | 'SPC'
): boolean {
  return !!startMethods?.some((value) => value.toUpperCase() === method);
}

type SpcGrantInput = Pick<IGrant, 'accesses' | 'subjectIds' | 'clientName'>;

/**
 * Returns the wallet address that pays if the SPC dialog can show everything
 * the grant asks for, otherwise undefined. The dialog only shows one payee and
 * one amount, so the grant must be for a single, one-time outgoing payment
 * with a debit limit, and nothing else.
 */
export function getSpcPayer(grant: SpcGrantInput): string | undefined {
  if (grant.subjectIds?.length || grant.accesses?.length !== 1) return;

  const [{ type, identifier, limits }] = grant.accesses;
  if (type !== AccessType.OUTGOING_PAYMENT || !limits) return;
  if (!limits.debitAmount || limits.interval) return;
  // The browser rejects currencies that are not 3-letter codes.
  if (!/^[A-Z]{3}$/.test(limits.assetCode)) return;

  return identifier;
}

/** Formats an amount as the decimal string that the Payment Request API requires. */
export function formatSpcAmount(
  value: bigint | string,
  assetScale: number
): string {
  if (assetScale === 0) return String(value);

  const digits = String(value).padStart(assetScale + 1, '0');
  return `${digits.slice(0, -assetScale)}.${digits.slice(-assetScale)}`;
}

/**
 * Builds the payment details the user confirms with a passkey, with a new
 * one-time challenge. Returns undefined if SPC cannot be offered.
 */
export function createSpcInteraction(
  grant: SpcGrantInput,
  account: ISpcAccount | undefined,
  instrumentIcon: string
): ISpcInteraction | undefined {
  const limits = getSpcPayer(grant) ? grant.accesses?.[0].limits : undefined;
  // SPC takes a single RP ID, so only offer the passkeys that share one.
  const rpId = account?.passkeys[0]?.rpId;
  if (!limits?.debitAmount || !account?.displayName || !rpId) return;

  // TODO: the spec wants the name of the receiver's wallet address, but a
  // public incoming payment does not say which wallet address it belongs to.
  // Until that is settled, show the client, as the redirect consent page does.
  const payeeName = grant.clientName;
  if (!payeeName) return;

  return {
    challenge: randomBytes(SPC_CHALLENGE_BYTES).toString('base64url'),
    expiresAt: new Date(Date.now() + SPC_CHALLENGE_EXPIRY_MS),
    rpId,
    credentialIds: account.passkeys
      .filter((passkey) => passkey.rpId === rpId)
      .map((passkey) => passkey.credentialId),
    instrument: { displayName: account.displayName, icon: instrumentIcon },
    payeeName,
    total: {
      currency: limits.assetCode,
      value: formatSpcAmount(limits.debitAmount, limits.assetScale)
    }
  };
}
