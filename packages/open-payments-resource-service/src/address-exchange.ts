'use strict';

import { IJsonWebKey, ILogger } from 'common-types-lib';
import { isValidIlpAddress } from 'ilp-public-types-lib';

/**
 * The address-exchange hook: when the resource server hands an incoming
 * payment's `ilp` method to a grant's client, it offers that client and the
 * address it minted to a configured URL, and uses any address that comes
 * back. It knows nothing about who answers or why.
 *
 * Off unless `ADDRESS_EXCHANGE_URL` is set. Any answer but a usable address
 * leaves the minted one: the hook fails open, so no client is held up or
 * refused when the other side is down.
 */

/** The hook's configuration, from the environment. */
export interface AddressExchangeConfig {
  /** Where to POST: `ADDRESS_EXCHANGE_URL`. */
  url: string;
  /** Sent as `Authorization: Bearer <token>`: `ADDRESS_EXCHANGE_TOKEN`. */
  token: string;
  /** How long to wait for the answer: `ADDRESS_EXCHANGE_TIMEOUT_MS`. */
  timeoutMs: number;
}

/** What the hook is asked about. */
export interface AddressExchangeRequest {
  /** The grant's client: a wallet address, or the client's key. */
  client: string | IJsonWebKey;
  /** The address Rhyza minted for the incoming payment. */
  ilpAddress: string;
  assetCode: string;
  assetScale: number;
}

/** Gives the ILP address to hand out for `request`. Never throws. */
export type AddressExchange = (
  request: AddressExchangeRequest
) => Promise<string>;

export const DEFAULT_ADDRESS_EXCHANGE_TIMEOUT_MS = 3_000;

/**
 * The hook's configuration from `env`, or `null` when
 * `ADDRESS_EXCHANGE_URL` is unset or empty. Throws on a URL that isn't
 * http(s), a missing token, or a timeout that isn't a positive integer, so
 * a misconfigured hook stops the start rather than failing open forever.
 */
export function addressExchangeConfig(
  env: NodeJS.ProcessEnv = process.env
): AddressExchangeConfig | null {
  const url = env['ADDRESS_EXCHANGE_URL'];
  if (!url) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('ADDRESS_EXCHANGE_URL is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('ADDRESS_EXCHANGE_URL must be an http or https URL');
  }
  const token = env['ADDRESS_EXCHANGE_TOKEN'];
  if (!token) {
    throw new Error(
      'ADDRESS_EXCHANGE_TOKEN is required when ADDRESS_EXCHANGE_URL is set'
    );
  }
  const timeout = env['ADDRESS_EXCHANGE_TIMEOUT_MS'];
  let timeoutMs = DEFAULT_ADDRESS_EXCHANGE_TIMEOUT_MS;
  if (timeout !== undefined) {
    timeoutMs = Number(timeout);
    if (
      !/^\d+$/.test(timeout) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0
    ) {
      throw new Error(
        'ADDRESS_EXCHANGE_TIMEOUT_MS must be a positive whole number of milliseconds'
      );
    }
  }
  return { url, token, timeoutMs };
}

/** The last segment of an ILP address: the incoming payment's token. */
function lastSegment(address: string): string {
  return address.slice(address.lastIndexOf('.') + 1);
}

/**
 * The hook for `config`. It POSTs `{client, ilpAddress, assetCode,
 * assetScale}` as JSON, a key client as its JSON text, and takes a `200`
 * whose body's `ilpAddress` is a valid ILP address ending in the minted
 * address's token. Anything else (`204`, `503`, another status, another
 * body, a failure, no answer within the timeout) gives the minted address.
 * `204` is logged at no level and `503` at info: both are routine answers.
 */
export function createAddressExchange(
  config: AddressExchangeConfig,
  logger: ILogger,
  fetchFn: typeof fetch = fetch
): AddressExchange {
  return async (request) => {
    const minted = request.ilpAddress;
    const client =
      typeof request.client === 'string'
        ? request.client
        : JSON.stringify(request.client);
    let response: Response;
    let body: unknown;
    try {
      response = await fetchFn(config.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          client,
          ilpAddress: minted,
          assetCode: request.assetCode,
          assetScale: request.assetScale
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(config.timeoutMs)
      });
      if (response.status !== 200) {
        // 204 is "not mine", and 503 "can't give an address right now":
        // both are routine. Anything else is a failure. None changes the
        // address. The body isn't needed.
        await response.body?.cancel();
        if (response.status === 503) {
          logger.info(
            'address exchange answered HTTP 503: handing out the minted address'
          );
        } else if (response.status !== 204) {
          logger.warn(
            `address exchange answered HTTP ${response.status}: handing out the minted address`
          );
        }
        return minted;
      }
      body = await response.json();
    } catch (err) {
      logger.warn(
        `address exchange failed (${(err as Error).name}): handing out the minted address`
      );
      return minted;
    }
    const given = (body as { ilpAddress?: unknown } | null)?.ilpAddress;
    if (
      !isValidIlpAddress(given) ||
      lastSegment(given) !== lastSegment(minted)
    ) {
      logger.warn(
        'address exchange answered with an unusable address: handing out the minted address'
      );
      return minted;
    }
    return given;
  };
}
