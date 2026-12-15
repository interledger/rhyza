import {
  IPalWalletAddressPasskeyCreateDto,
  IPalWalletAddressPasskeyDto,
  PASSKEY_CREDENTIAL_ID_MAX_LENGTH,
  isValidPasskeyCredentialId
} from 'pal-public-types-lib';
import {
  InvalidWalletAddressPasskeyError,
  WalletAddressPasskeyAlreadyRevokedError
} from '../errors';

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validate(passkey: IPalWalletAddressPasskeyCreateDto): void {
  if (!isValidPasskeyCredentialId(passkey.credentialId)) {
    throw new InvalidWalletAddressPasskeyError(
      `credentialId must be a base64url string of at most ${PASSKEY_CREDENTIAL_ID_MAX_LENGTH} characters`
    );
  }
  if (
    !isNonEmptyString(passkey.publicKey) ||
    !BASE64URL_PATTERN.test(passkey.publicKey)
  ) {
    throw new InvalidWalletAddressPasskeyError(
      'publicKey must be a base64url string'
    );
  }
  if (!isNonEmptyString(passkey.rpId)) {
    throw new InvalidWalletAddressPasskeyError('rpId must not be empty');
  }
  if (
    passkey.transports !== undefined &&
    (!Array.isArray(passkey.transports) ||
      !passkey.transports.every(isNonEmptyString))
  ) {
    throw new InvalidWalletAddressPasskeyError(
      'transports must be a list of strings'
    );
  }
}

// A WebAuthn credential used for Secure Payment Confirmation. Rhyza stores
// the public key as an opaque base64url string and does not parse it.
export class PalWalletAddressPasskey {
  private readonly _walletAddressId: string;
  private readonly _credentialId: string;
  private readonly _publicKey: string;
  private readonly _rpId: string;
  private readonly _transports?: string[];
  private _revoked: boolean;
  private _revokedAt?: Date;

  private constructor(
    walletAddressId: string,
    passkey: IPalWalletAddressPasskeyCreateDto,
    revoked: boolean,
    revokedAt?: Date
  ) {
    this._walletAddressId = walletAddressId;
    this._credentialId = passkey.credentialId;
    this._publicKey = passkey.publicKey;
    this._rpId = passkey.rpId;
    this._transports = passkey.transports ? [...passkey.transports] : undefined;
    this._revoked = revoked;
    this._revokedAt = revokedAt;
  }

  static create(
    walletAddressId: string,
    passkey: IPalWalletAddressPasskeyCreateDto
  ): PalWalletAddressPasskey {
    validate(passkey);
    return new PalWalletAddressPasskey(walletAddressId, passkey, false);
  }

  static fromObject(
    json: IPalWalletAddressPasskeyDto
  ): PalWalletAddressPasskey {
    return new PalWalletAddressPasskey(
      json.walletAddressId,
      json,
      json.revoked === true,
      json.revokedAt ? new Date(json.revokedAt) : undefined
    );
  }

  revoke(): Date {
    if (this._revoked) {
      throw new WalletAddressPasskeyAlreadyRevokedError(
        `Passkey ${this._credentialId} is already revoked`
      );
    }

    this._revoked = true;
    this._revokedAt = new Date();
    return this._revokedAt;
  }

  toObject(): IPalWalletAddressPasskeyDto {
    return {
      walletAddressId: this._walletAddressId,
      credentialId: this._credentialId,
      publicKey: this._publicKey,
      rpId: this._rpId,
      ...(this._transports ? { transports: [...this._transports] } : {}),
      revoked: this._revoked,
      ...(this._revokedAt ? { revokedAt: this._revokedAt } : {})
    };
  }

  get walletAddressId(): string {
    return this._walletAddressId;
  }

  get credentialId(): string {
    return this._credentialId;
  }

  get publicKey(): string {
    return this._publicKey;
  }

  get rpId(): string {
    return this._rpId;
  }

  get transports(): string[] | undefined {
    return this._transports ? [...this._transports] : undefined;
  }

  get revoked(): boolean {
    return this._revoked;
  }

  get revokedAt(): Date | undefined {
    return this._revokedAt;
  }
}
