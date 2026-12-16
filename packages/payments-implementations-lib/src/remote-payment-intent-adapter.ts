'use strict';

import { isValidIlpAddress } from 'ilp-public-types-lib';
import {
  IRemotePaymentIntentService,
  PaymentIntentDestination,
  PaymentIntentState
} from 'payments-domain-lib';

import type { IRemotePaymentIntentDetails } from 'payments-domain-lib';
import type { IGrantedIncomingPaymentReader } from './granted-incoming-payment-reader';

type IncomingPaymentAmount = {
  value: string;
  assetCode: string;
  assetScale: number;
};

type IncomingPayment = {
  id: string;
  completed: boolean;
  createdAt: string;
  receivedAmount: IncomingPaymentAmount;
  incomingAmount?: IncomingPaymentAmount;
  expiresAt?: string;
  methods: {
    type: string;
    ilpAddress: string;
    sharedSecret: string;
  }[];
};

/**
 * What a read without a token returns. A Rhyza answers with the whole incoming
 * payment. Open Payments only asks for `receivedAmount` and `authServer`.
 */
type PublicIncomingPayment =
  | (IncomingPayment & { authServer?: string })
  | { authServer?: string; methods?: undefined };

/** How long the read without a token may take, its body included. */
const PUBLIC_READ_TIMEOUT_MS = 10_000;

const MAX_AUTH_SERVER_LENGTH = 2048;

/**
 * Reads without a token first, and with a grant only when that answer has no
 * `methods`. Without a `grantedReader`, only the public read is possible.
 */
export class RemotePaymentIntentAdapter implements IRemotePaymentIntentService {
  constructor(
    private readonly _grantedReader?: IGrantedIncomingPaymentReader,
    private readonly _timeoutMs: number = PUBLIC_READ_TIMEOUT_MS
  ) {}

  async fetchPaymentIntent(url: string): Promise<IRemotePaymentIntentDetails> {
    const answer = await this._readPublicly(url);
    const data: IncomingPayment =
      answer.methods === undefined
        ? await this._readWithGrant(url, answer.authServer)
        : answer;

    const ilpMethod = data.methods?.find((method) => method.type === 'ilp');
    if (!ilpMethod?.sharedSecret) {
      throw new Error(
        `Remote incoming payment ${url} response missing ILP sharedSecret`
      );
    }

    if (!ilpMethod.ilpAddress) {
      throw new Error(
        `Remote incoming payment ${url} response missing ILP ilpAddress`
      );
    }

    if (!isValidIlpAddress(ilpMethod.ilpAddress)) {
      throw new Error(
        `Remote incoming payment ${url} response has an invalid ILP ilpAddress`
      );
    }

    return {
      id: data.id,
      destination: PaymentIntentDestination.REMOTE,
      remoteUrl: url,
      state: data.completed
        ? PaymentIntentState.COMPLETED
        : PaymentIntentState.CREATED,
      assetCode: data.receivedAmount.assetCode,
      assetScale: data.receivedAmount.assetScale,
      createdAt: new Date(data.createdAt),
      expiresAt: data.expiresAt ? new Date(data.expiresAt) : undefined,
      incomingAmount: data.incomingAmount
        ? BigInt(data.incomingAmount.value)
        : null,
      receivedAmount: BigInt(data.receivedAmount.value),
      quotes: [],
      sentPayments: [],
      inboundPayments: [],
      destinationIlpAddress: ilpMethod.ilpAddress,
      sharedSecret: ilpMethod.sharedSecret
    };
  }

  private async _readPublicly(url: string): Promise<PublicIncomingPayment> {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this._timeoutMs)
      });

      if (!response.ok) {
        throw new Error(
          `Failed to fetch remote incoming payment at ${url}: ${response.status} ${response.statusText}`
        );
      }

      return (await response.json()) as PublicIncomingPayment;
    } catch (err) {
      if (!(err instanceof Error) || err.name !== 'TimeoutError') throw err;
      throw new Error(
        `Failed to fetch remote incoming payment at ${url}: no answer within ${this._timeoutMs} ms`,
        { cause: err }
      );
    }
  }

  private async _readWithGrant(
    url: string,
    authServer: string | undefined
  ): Promise<IncomingPayment> {
    if (!authServer) {
      throw new Error(
        `Remote incoming payment ${url} has no methods and names no authServer`
      );
    }
    if (!this._grantedReader) {
      throw new Error(
        `Remote incoming payment ${url} needs a grant, and no Open Payments client is configured`
      );
    }
    // The remote server chooses where Rhyza sends the grant request.
    const protocols = isWebUrl(url, ['https:'])
      ? ['https:']
      : ['https:', 'http:'];
    if (
      // The type is only what the answer should have.
      typeof authServer !== 'string' ||
      authServer.length > MAX_AUTH_SERVER_LENGTH ||
      !isWebUrl(authServer, protocols)
    ) {
      throw new Error(
        `Remote incoming payment ${url} names an authServer that is not an ${
          protocols.length === 1 ? 'https' : 'http or https'
        } URL of at most ${MAX_AUTH_SERVER_LENGTH} characters`
      );
    }
    return await this._grantedReader.read(url, authServer);
  }
}

function isWebUrl(url: string, protocols: string[]): boolean {
  return URL.canParse(url) && protocols.includes(new URL(url).protocol);
}
