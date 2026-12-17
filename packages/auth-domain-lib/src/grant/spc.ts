import { randomBytes } from 'crypto';
import {
  AccessAction,
  AccessType,
  IAccessItem,
  IAccessLimit,
  IGrant,
  InteractiveAccessType,
  ISpcAccount,
  ISpcInteraction,
  ISpcOrigins
} from './interfaces';

const SPC_CHALLENGE_BYTES = 32;
const SPC_CHALLENGE_EXPIRY_MS = 600_000; // 10 minutes

/**
 * SPC requires an icon, and the browser must be able to load it.
 */
export const DEFAULT_SPC_INSTRUMENT_ICON =
  'data:image/png;base64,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';

export function hasStartMethod(
  startMethods: readonly string[] | undefined,
  method: 'REDIRECT' | 'SPC'
): boolean {
  return !!startMethods?.some((value) => value.toUpperCase() === method);
}

export function isHttpsOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}

type SpcGrantInput = Pick<IGrant, 'accesses' | 'subjectIds'>;

const SPC_ACTIONS: AccessAction[] = [
  AccessAction.CREATE,
  AccessAction.READ,
  AccessAction.LIST
];

/**
 * Returns the access item that SPC confirms, if the dialog can show everything
 * the grant asks the RO to approve, otherwise undefined. Only interactive items
 * need the RO's approval, and the dialog only shows one amount, so the grant
 * must have a single interactive item, for outgoing payments. Non-interactive
 * items (quotes, incoming payments) can be granted alongside it.
 */
export function getSpcAccess(grant: SpcGrantInput): IAccessItem | undefined {
  if (grant.subjectIds?.length) return;

  const interactive = (grant.accesses ?? []).filter(({ type }) =>
    InteractiveAccessType.includes(type)
  );
  if (interactive.length !== 1) return;

  const [access] = interactive;
  if (access.type !== AccessType.OUTGOING_PAYMENT) return;
  if (!access.actions.includes(AccessAction.CREATE)) return;
  if (!access.actions.every((action) => SPC_ACTIONS.includes(action))) return;

  return access;
}

/** Returns the wallet address that pays, if SPC can be offered for the grant. */
export function getSpcPayer(grant: SpcGrantInput): string | undefined {
  return getSpcAccess(grant)?.identifier;
}

const DURATION_UNITS: Record<string, string> = {
  Y: 'year',
  M: 'month',
  W: 'week',
  D: 'day',
  TH: 'hour',
  TM: 'minute',
  TS: 'second'
};

/**
 * Describes an ISO 8601 repeating interval (e.g. R12/2026-01-01T00:00:00Z/P1M)
 * as "per month, 12 times". Returns undefined for intervals it cannot describe,
 * such as durations with more than one unit.
 */
export function describeSpcInterval(interval: string): string | undefined {
  const [repeat, ...parts] = interval.split('/');
  const repetitions = /^R(\d*|-1)$/.exec(repeat)?.[1];
  if (repetitions === undefined || parts.length !== 2) return;

  const duration = parts.find((part) => part.startsWith('P'));
  const match = duration && /^P(T?)(\d+)([YMWDHS])$/.exec(duration);
  if (!match) return;
  const unit = DURATION_UNITS[match[1] + match[3]];
  const count = Number(match[2]);
  if (!unit || count < 1) return;

  const every = count === 1 ? `per ${unit}` : `every ${count} ${unit}s`;
  if (repetitions === '' || repetitions === '-1') return every;
  const times = Number(repetitions);
  return `${every}, ${times === 1 ? 'once' : `${times} times`}`;
}

/**
 * Describes what the RO approves beyond the one-time amount in `total`, for
 * the instrument's display name. The browser shows it and the passkey signs
 * it. Returns an empty string for a one-time debit amount, which `total`
 * already shows, and undefined if the terms cannot be described.
 */
function describeSpcTerms(
  limits: IAccessLimit | undefined,
  total: string
): string | undefined {
  if (!limits?.debitAmount && !limits?.receiveAmount) return 'no amount limit';

  const interval = limits.interval && describeSpcInterval(limits.interval);
  if (limits.interval && !interval) return;
  const recurring = interval ? ` ${interval}` : '';

  if (limits.debitAmount) return recurring && `${total}${recurring}`;
  return `receiver gets ${total}${recurring}, fees may apply`;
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
  payeeName: string | undefined,
  instrumentIcon: string,
  origins: ISpcOrigins | undefined
): ISpcInteraction | undefined {
  const access = getSpcAccess(grant);
  // SPC takes a single RP ID, so only offer the passkeys that share one.
  const rpId = account?.passkeys[0]?.rpId;
  if (!access || !account?.displayName || !rpId) return;
  if (!origins || !isHttpsOrigin(origins.origin)) return;
  if (origins.frameOrigin !== undefined && !isHttpsOrigin(origins.frameOrigin))
    return;

  const { limits } = access;
  const amount = limits?.debitAmount ?? limits?.receiveAmount;
  const currency = limits && amount ? limits.assetCode : account.assetCode;
  if (!/^[A-Z]{3}$/.test(currency)) return;
  const value =
    limits && amount ? formatSpcAmount(amount, limits.assetScale) : '0';

  const terms = describeSpcTerms(limits, `${value} ${currency}`);
  if (terms === undefined) return;

  return {
    challenge: randomBytes(SPC_CHALLENGE_BYTES).toString('base64url'),
    expiresAt: new Date(Date.now() + SPC_CHALLENGE_EXPIRY_MS),
    rpId,
    credentialIds: account.passkeys
      .filter((passkey) => passkey.rpId === rpId)
      .map((passkey) => passkey.credentialId),
    instrument: {
      displayName: terms
        ? `${account.displayName} · ${terms}`
        : account.displayName,
      icon: instrumentIcon
    },
    ...(payeeName && { payeeName }),
    payeeOrigin: origins.origin,
    ...(origins.frameOrigin && { frameOrigin: origins.frameOrigin }),
    total: { currency, value }
  };
}
