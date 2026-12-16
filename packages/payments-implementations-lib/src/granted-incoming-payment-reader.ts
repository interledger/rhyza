'use strict';

import {
  AuthenticatedClient,
  IncomingPaymentWithPaymentMethods,
  OpenPaymentsClientError,
  isFinalizedGrantWithAccessToken
} from '@interledger/open-payments';

/** A token is replaced this long before it expires. */
const EXPIRY_MARGIN_MS = 30_000;

/** How long a grant request or a read may take, the client's retries included. */
export const DEADLINE_MS = 10_000;

/** Remote servers choose the keys of the token map, so its size is limited. */
const MAX_TOKENS = 1000;

type OpenPaymentsReadClient = {
  grant: Pick<AuthenticatedClient['grant'], 'request'>;
  incomingPayment: Pick<AuthenticatedClient['incomingPayment'], 'get'>;
};

type TokenEntry = {
  token: Promise<string>;
  /** Whether the grant has been issued. */
  issued: boolean;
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
 * Tokens are kept in memory, because one payment reads its incoming payment
 * several times. Each is kept for one auth server and one resource server, so
 * a server that names another's auth server can't get its token refused. At
 * the size limit the oldest token goes, which costs its server a new grant.
 */
export class GrantedIncomingPaymentReader
  implements IGrantedIncomingPaymentReader
{
  private readonly _tokens = new Map<string, TokenEntry>();

  constructor(
    private readonly _client: OpenPaymentsReadClient,
    private readonly _now: () => number = Date.now,
    private readonly _deadlineMs: number = DEADLINE_MS
  ) {}

  async read(
    url: string,
    authServer: string
  ): Promise<IncomingPaymentWithPaymentMethods> {
    const key = `${authServer} ${new URL(url).origin}`;
    const entry = this._tokenFor(key, authServer);
    const wasKept = entry.issued;
    try {
      return await this._readWith(entry, key, url);
    } catch (err) {
      // After a new token was refused, another one would be refused as well.
      if (!wasKept || !isTokenRefused(err)) throw err;
    }

    // The auth server may have revoked the kept token: try once with a new one.
    return await this._readWith(this._tokenFor(key, authServer), key, url);
  }

  private async _readWith(
    entry: TokenEntry,
    key: string,
    url: string
  ): Promise<IncomingPaymentWithPaymentMethods> {
    const accessToken = await entry.token;
    try {
      return await this._attempt(
        `Granted read of ${url}`,
        this._client.incomingPayment.get({ url, accessToken })
      );
    } catch (err) {
      if (isTokenRefused(err) || isClientCrash(err)) {
        this._discard(key, entry);
      }
      throw err;
    }
  }

  private _tokenFor(key: string, authServer: string): TokenEntry {
    this._dropExpired();
    const kept = this._tokens.get(key);
    if (kept) return kept;

    // The promise is kept, so reads at the same time share one grant request.
    const entry: TokenEntry = { token: Promise.resolve(''), issued: false };
    entry.token = this._requestToken(authServer, entry);
    entry.token.catch(() => this._discard(key, entry));
    const oldest = this._tokens.keys().next();
    if (this._tokens.size >= MAX_TOKENS && !oldest.done) {
      this._tokens.delete(oldest.value);
    }
    this._tokens.set(key, entry);
    return entry;
  }

  private async _requestToken(
    authServer: string,
    entry: TokenEntry
  ): Promise<string> {
    const requestedAt = this._now();
    const grant = await this._attempt(
      `Grant request to ${new URL(authServer).origin}`,
      this._client.grant.request(
        { url: authServer },
        {
          access_token: {
            access: [{ type: 'incoming-payment', actions: ['read-all'] }]
          }
        }
      )
    );
    if (!isFinalizedGrantWithAccessToken(grant)) {
      throw new Error(
        `The grant from ${new URL(authServer).origin} to read incoming payments requires interaction`
      );
    }

    const { value, expires_in: expiresIn } = grant.access_token;
    if (!value) {
      // The client would send the read unsigned, and without its time limit.
      throw new Error(
        `The grant from ${new URL(authServer).origin} has an empty token`
      );
    }
    if (expiresIn !== undefined) {
      entry.refreshAt = requestedAt + expiresIn * 1000 - EXPIRY_MARGIN_MS;
    }
    entry.issued = true;
    return value;
  }

  /**
   * Limits how long `request` is waited for: the client obeys a remote
   * server's `Retry-After`, however long. It doesn't cancel the request:
   * each attempt ends by its own time limit (see `createGrantedReader`), and
   * the client may keep a retry waiting, as it has no way to turn that off.
   * A failure says what was attempted.
   */
  private async _attempt<T>(what: string, request: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(new DeadlineError(`no answer within ${this._deadlineMs} ms`)),
        this._deadlineMs
      );
    });
    try {
      return await Promise.race([request, deadline]);
    } catch (err) {
      throw new Error(`${what} failed: ${reason(err)}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }

  private _dropExpired(): void {
    const now = this._now();
    for (const [key, entry] of this._tokens) {
      if (entry.refreshAt !== undefined && entry.refreshAt <= now) {
        this._tokens.delete(key);
      }
    }
  }

  /** Forgets `entry`, unless another read has already replaced it. */
  private _discard(key: string, entry: TokenEntry): void {
    if (this._tokens.get(key) === entry) this._tokens.delete(key);
  }
}

class DeadlineError extends Error {}

function isTokenRefused(err: unknown): boolean {
  const cause = err instanceof Error ? err.cause : undefined;
  return (
    cause instanceof OpenPaymentsClientError &&
    (cause.status === 401 || cause.status === 403)
  );
}

/**
 * Whether the client failed on an answer it couldn't handle, such as a 401
 * with `null` as its body. It hides the status, so the token may be refused.
 */
function isClientCrash(err: unknown): boolean {
  const cause = err instanceof Error ? err.cause : undefined;
  return !(
    cause instanceof OpenPaymentsClientError || cause instanceof DeadlineError
  );
}

/**
 * Why a request failed. The remote server can write into an error's message
 * or description, and may repeat the token there, so those are left out.
 */
function reason(err: unknown): string {
  if (err instanceof DeadlineError) return err.message;
  if (!(err instanceof OpenPaymentsClientError)) return 'no usable answer';
  if (err.validationErrors) return 'the answer is not valid Open Payments';
  if (err.status === undefined) return 'no usable answer';
  // The type is only what the answer should have.
  const isPlainWord =
    typeof err.code === 'string' && /^[a-z_]{1,40}$/.test(err.code);
  return `status ${err.status}${isPlainWord ? ` (${err.code})` : ''}`;
}
