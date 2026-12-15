'use strict';

import {
  AuthenticatedClient,
  IncomingPaymentWithPaymentMethods,
  OpenPaymentsClientError,
  isFinalizedGrantWithAccessToken
} from '@interledger/open-payments';

/** A token is replaced this long before it expires. */
const EXPIRY_MARGIN_MS = 30_000;

type OpenPaymentsReadClient = {
  grant: Pick<AuthenticatedClient['grant'], 'request'>;
  incomingPayment: Pick<AuthenticatedClient['incomingPayment'], 'get'>;
};

type TokenEntry = {
  token: Promise<string>;
  /** Set once the grant is issued, when it names an expiry. */
  refreshAt?: number;
};

export interface IGrantedIncomingPaymentReader {
  /** Reads a remote incoming payment with a grant from `authServer`. */
  read(
    url: string,
    authServer: string
  ): Promise<IncomingPaymentWithPaymentMethods>;
}

/**
 * Reads remote incoming payments with a `read-all` grant and signed requests.
 * Tokens are kept in memory, one per auth server, because one payment reads
 * its incoming payment several times.
 */
export class GrantedIncomingPaymentReader
  implements IGrantedIncomingPaymentReader
{
  private readonly _tokens = new Map<string, TokenEntry>();

  constructor(
    private readonly _client: OpenPaymentsReadClient,
    private readonly _now: () => number = Date.now
  ) {}

  async read(
    url: string,
    authServer: string
  ): Promise<IncomingPaymentWithPaymentMethods> {
    const entry = this._tokenFor(authServer);
    const accessToken = await entry.token;
    try {
      return await this._client.incomingPayment.get({ url, accessToken });
    } catch (err) {
      if (!isTokenRefused(err)) throw err;
    }

    // The auth server may have revoked the token: try once with a new one.
    this._discard(authServer, entry);
    return await this._client.incomingPayment.get({
      url,
      accessToken: await this._tokenFor(authServer).token
    });
  }

  private _tokenFor(authServer: string): TokenEntry {
    this._dropExpired();
    const kept = this._tokens.get(authServer);
    if (kept) return kept;

    // The promise is kept, so reads at the same time share one grant request.
    const entry: TokenEntry = { token: Promise.resolve('') };
    entry.token = this._requestToken(authServer, entry);
    entry.token.catch(() => this._discard(authServer, entry));
    this._tokens.set(authServer, entry);
    return entry;
  }

  private async _requestToken(
    authServer: string,
    entry: TokenEntry
  ): Promise<string> {
    const requestedAt = this._now();
    const grant = await this._client.grant.request(
      { url: authServer },
      {
        access_token: {
          access: [
            {
              type: 'incoming-payment',
              actions: ['read-all']
            }
          ]
        }
      }
    );
    if (!isFinalizedGrantWithAccessToken(grant)) {
      throw new Error(
        `The grant from ${authServer} to read incoming payments requires interaction`
      );
    }

    const { value, expires_in: expiresIn } = grant.access_token;
    if (expiresIn !== undefined) {
      entry.refreshAt = requestedAt + expiresIn * 1000 - EXPIRY_MARGIN_MS;
    }
    return value;
  }

  private _dropExpired(): void {
    const now = this._now();
    for (const [authServer, entry] of this._tokens) {
      if (entry.refreshAt !== undefined && entry.refreshAt <= now) {
        this._tokens.delete(authServer);
      }
    }
  }

  /** Forgets `entry`, unless another read has already replaced it. */
  private _discard(authServer: string, entry: TokenEntry): void {
    if (this._tokens.get(authServer) === entry) {
      this._tokens.delete(authServer);
    }
  }
}

function isTokenRefused(err: unknown): boolean {
  return (
    err instanceof OpenPaymentsClientError &&
    (err.status === 401 || err.status === 403)
  );
}
