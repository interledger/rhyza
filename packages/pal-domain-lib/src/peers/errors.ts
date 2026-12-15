export class CannotCreateDuplicatePeerError extends Error {}
export class PeerNotFoundError extends Error {}
export class PeerAlreadyActiveError extends Error {}
export class PeerAlreadyInactiveError extends Error {}
export class InvalidRoutePrefixError extends Error {}
export class DuplicateRoutePrefixError extends Error {}

export class InvalidFxRateError extends Error {}

export class AseExchangeServiceUnknownError extends Error {}
export class AseExchangeServiceTimeoutError extends Error {}
export class AseExchangeServiceRateNotFoundError extends Error {}
