import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConsoleLogger, ILogger } from 'common-types-lib';
import {
  deserializeIlpPrepare,
  deserializeIlpReply,
  isFulfill,
  serializeIlpFulfill,
  serializeIlpPrepare,
  serializeIlpReject
} from 'ilp-packet';
import { PeerDirectory } from './peer-directory';
import {
  IConnectorTransport,
  WireFulfill,
  WireInboundPrepareHandler,
  WireOutboundPrepareAcceptedHandler,
  WirePrepare,
  WireReject,
  WireResponse,
  WireResponseHandler
} from './transport';

const ILP_CONTENT_TYPE = 'application/octet-stream';
const DEFAULT_PATH = '/ilp';
const DEFAULT_CALLBACK_PATH = '/ilp/callback';
const DEFAULT_ACCEPT_TIMEOUT_MS = 5_000;
const DEFAULT_CALLBACK_RETRY_DELAY_MS = 500;
// The longest a callback is tried. The peer sets the deadline, so it can be far
// away, and the commands in the same batch wait for this one.
const DEFAULT_CALLBACK_MAX_RETRY_MS = 60_000;
// 4xx answers to a callback that can pass on a retry. A Rhyza that is
// starting answers 401 until it has read its peers.
const RETRYABLE_CALLBACK_STATUSES = new Set([401, 408, 429]);
const REQUEST_ID_HEADER = 'request-id';
const CALLBACK_URL_HEADER = 'callback-url';
// An inbound Request-Id becomes our packet id, so it must be the UUID that
// RFC 0035 asks for. Any UUID version is accepted.
const REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HttpConnectorTransportOptions {
  directory: PeerDirectory;
  port: number;
  publicBaseUrl?: string;
  path?: string;
  callbackPath?: string;
  logger?: ILogger;
  acceptTimeoutMs?: number;
  callbackRetryDelayMs?: number;
  callbackMaxRetryMs?: number;
  /** This node's ILP address — set as `triggeredBy` on connector-originated rejects. */
  ilpAddress?: string;
}

export class HttpConnectorTransport implements IConnectorTransport {
  private readonly _directory: PeerDirectory;
  private readonly _port: number;
  private readonly _publicBaseUrl?: string;
  private readonly _path: string;
  private readonly _callbackPath: string;
  private readonly _logger: ILogger;
  private readonly _acceptTimeoutMs: number;
  private readonly _callbackRetryDelayMs: number;
  private readonly _callbackMaxRetryMs: number;
  private readonly _ilpAddress?: string;

  private _server?: http.Server;
  private _responseHandler?: WireResponseHandler;
  private _inboundPrepareHandler?: WireInboundPrepareHandler;
  private _outboundPrepareAcceptedHandler?: WireOutboundPrepareAcceptedHandler;

  constructor(options: HttpConnectorTransportOptions) {
    this._directory = options.directory;
    this._port = options.port;
    this._publicBaseUrl = options.publicBaseUrl
      ? trimTrailingSlashes(options.publicBaseUrl)
      : undefined;
    this._path = options.path ?? DEFAULT_PATH;
    this._callbackPath = options.callbackPath ?? DEFAULT_CALLBACK_PATH;
    this._logger = options.logger ?? new ConsoleLogger();
    this._acceptTimeoutMs =
      options.acceptTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS;
    this._callbackRetryDelayMs =
      options.callbackRetryDelayMs ?? DEFAULT_CALLBACK_RETRY_DELAY_MS;
    this._callbackMaxRetryMs =
      options.callbackMaxRetryMs ?? DEFAULT_CALLBACK_MAX_RETRY_MS;
    this._ilpAddress = options.ilpAddress;
  }

  async start(): Promise<void> {
    this._server = http.createServer((req, res) =>
      this._handleRequest(req, res)
    );
    await new Promise<void>((resolve) => {
      this._server!.listen(this._port, resolve);
    });
    this._logger.info(
      `HttpConnectorTransport listening on :${this._port} (prepares: ${this._path}, callbacks: ${this._callbackPath})`
    );
  }

  async stop(): Promise<void> {
    const server = this._server;
    this._server = undefined;
    if (!server) return;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  get boundPort(): number | undefined {
    const address = this._server?.address();
    return address && typeof address === 'object'
      ? (address as AddressInfo).port
      : undefined;
  }

  private get _resolvedPublicBaseUrl(): string {
    return this._publicBaseUrl ?? `http://127.0.0.1:${this.boundPort}`;
  }

  onResponse(handler: WireResponseHandler): void {
    this._responseHandler = handler;
  }

  onInboundPrepare(handler: WireInboundPrepareHandler): void {
    this._inboundPrepareHandler = handler;
  }

  onOutboundPrepareAccepted(handler: WireOutboundPrepareAcceptedHandler): void {
    this._outboundPrepareAcceptedHandler = handler;
  }

  async sendPrepare(prepare: WirePrepare): Promise<void> {
    const outgoing = this._directory.getOutgoing(prepare.peerId);
    if (!outgoing) {
      this._logger.warn(
        `No outgoing connector config for peer ${prepare.peerId}; rejecting packet ${prepare.packetId}`
      );
      await this._deliverResponse({
        kind: 'REJECT',
        packetId: prepare.packetId,
        rejectCode: 'T00',
        rejectMessage: 'no outgoing connector config for peer',
        triggeredBy: this._ilpAddress
      });
      return;
    }

    this._logger.debug(
      `POST prepare → ${outgoing.endpoint} (peer ${prepare.peerId}, packet ${prepare.packetId})`
    );

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this._acceptTimeoutMs);

    try {
      const res = await fetch(outgoing.endpoint, {
        method: 'POST',
        headers: {
          'content-type': ILP_CONTENT_TYPE,
          accept: ILP_CONTENT_TYPE,
          authorization: `Bearer ${outgoing.authToken}`,
          [REQUEST_ID_HEADER]: prepare.packetId,
          [CALLBACK_URL_HEADER]: `${this._resolvedPublicBaseUrl}${this._callbackPath}`
        },
        body: new Uint8Array(serializeWirePrepare(prepare)),
        signal: controller.signal
      });

      this._logger.debug(
        `Prepare POST peer ${prepare.peerId} packet ${prepare.packetId} → HTTP ${res.status}`
      );

      if (res.status === 202) {
        void this._outboundPrepareAcceptedHandler?.(prepare);
        return;
      }
      if (res.status === 502 || res.status === 504) {
        // A gateway in front of the peer: it may have passed the packet on.
        throw new MaybeTakenError(`peer responded with HTTP ${res.status}`);
      }
      if (res.status >= 500) {
        throw new PeerHttpError(
          'T00',
          `peer responded with HTTP ${res.status}`
        );
      }
      throw new PeerHttpError('F00', `peer responded with HTTP ${res.status}`);
    } catch (err) {
      // The peer may have taken the packet: the POST timed out, or the
      // connection failed once made. Rejecting it would have the sender send
      // its amount again, and the peer could be paid twice. It is held as if
      // accepted instead: the peer's answer is matched to it, or it gets an
      // R00 at its expiry, as any packet without an answer does (RZB-2).
      if (err instanceof MaybeTakenError || mayHaveReachedPeer(err)) {
        this._logger.warn(
          `Outbound prepare to peer ${prepare.peerId} (packet ${prepare.packetId}) may have been taken: ${(err as Error).message}; awaiting its answer until it expires`
        );
        await this._outboundPrepareAcceptedHandler?.(prepare);
        return;
      }
      const { rejectCode, message } =
        err instanceof PeerHttpError
          ? { rejectCode: err.rejectCode, message: err.message }
          : {
              rejectCode: 'T01',
              message: `peer unreachable: ${(err as Error).message}`
            };

      this._logger.warn(
        `Outbound prepare to peer ${prepare.peerId} (packet ${prepare.packetId}) failed: ${message}`
      );
      await this._deliverResponse({
        kind: 'REJECT',
        packetId: prepare.packetId,
        rejectCode,
        rejectMessage: message,
        triggeredBy: this._ilpAddress
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async sendFulfill(
    fulfill: WireFulfill,
    peerId: string,
    callbackDeadline: string
  ): Promise<void> {
    await this._sendInboundReply(peerId, fulfill, callbackDeadline);
  }

  async sendReject(
    reject: WireReject,
    peerId: string,
    callbackDeadline: string
  ): Promise<void> {
    await this._sendInboundReply(peerId, reject, callbackDeadline);
  }

  // Tries until the peer takes the reply, refuses it for good, the callback
  // deadline passes, or it has tried for the longest it may. A reply that is
  // already late is still tried once.
  private async _sendInboundReply(
    peerId: string,
    response: WireResponse,
    callbackDeadline: string
  ): Promise<void> {
    const { packetId } = response;
    const deadline = Date.parse(callbackDeadline);
    const isPastDeadline = () =>
      !Number.isFinite(deadline) || Date.now() >= deadline;
    const startedAt = Date.now();
    const retryUntil = Math.min(
      Number.isFinite(deadline) ? deadline : startedAt,
      startedAt + this._callbackMaxRetryMs
    );
    while (true) {
      let giveUpAt = retryUntil;
      try {
        // Looked up on each try: after a restart, a command can come before
        // the directory has read the peer's event.
        const outgoing = this._directory.getOutgoing(peerId);
        if (!outgoing) {
          // A late reply waits a moment too, to get its one try.
          giveUpAt = Math.max(retryUntil, startedAt + this._acceptTimeoutMs);
          throw new Error('the peer has no outgoing config');
        }

        const res = await fetch(
          this._callbackRequest(
            outgoing.callbackEndpoint,
            outgoing.authToken,
            response
          ),
          // For this try only: when no answer comes, another can still make
          // it. Set here, as one set on the Request can be garbage collected
          // and never fire.
          { signal: AbortSignal.timeout(this._acceptTimeoutMs) }
        );

        if (res.ok) {
          if (response.kind === 'FULFILL' && isPastDeadline()) {
            this._logger.warn(
              `Peer ${peerId} took the fulfill for packet ${packetId}, but answered after the callback deadline ${callbackDeadline}; if it also arrived late, the peer may have treated the packet as failed`
            );
          }
          return;
        }
        if (res.status < 500 && !RETRYABLE_CALLBACK_STATUSES.has(res.status)) {
          this._logUndelivered(
            response,
            peerId,
            `the peer answered HTTP ${res.status}`
          );
          return;
        }
        throw new Error(`callback POST got HTTP ${res.status}`);
      } catch (err) {
        const error = describeError(err);
        if (Date.now() >= giveUpAt) {
          const reason = isPastDeadline()
            ? 'callback deadline passed'
            : `tried for ${this._callbackMaxRetryMs} ms, the longest allowed, though the callback deadline is ${callbackDeadline}`;
          this._logUndelivered(
            response,
            peerId,
            `${reason}. Last error: ${error}`
          );
          return;
        }
        this._logger.warn(
          `Callback delivery for packet ${packetId} to peer ${peerId} failed, retrying: ${error}`
        );
        await new Promise((resolve) =>
          setTimeout(resolve, this._callbackRetryDelayMs)
        );
      }
    }
  }

  private _callbackRequest(
    url: string,
    authToken: string,
    response: WireResponse
  ): Request {
    const body = new Uint8Array(serializeWireResponse(response));
    try {
      return new Request(url, {
        method: 'POST',
        headers: {
          'content-type': ILP_CONTENT_TYPE,
          authorization: `Bearer ${authToken}`,
          [REQUEST_ID_HEADER]: response.packetId
        },
        body,
        // Followed, a 301 or 302 becomes a GET without the reply, and its 200
        // would count as delivered.
        redirect: 'manual'
      });
    } catch {
      // The error quotes the token, or the credentials in the URL.
      throw new Error('the outgoing config is not valid');
    }
  }

  // Only reports it. ILP has already told Payments that a Fulfill for money was
  // sent, so the receiver is credited, and that stands: no answer here proves
  // that the peer didn't take the Fulfill. A Fulfill for a zero-amount probe
  // and a Reject move no money.
  private _logUndelivered(
    response: WireResponse,
    peerId: string,
    reason: string
  ): void {
    if (response.kind === 'FULFILL') {
      this._logger.error(
        `Giving up delivering the fulfill for packet ${response.packetId} to peer ${peerId}: ${reason}. If the packet carried money, the receiver is credited, but the peer may not owe it`
      );
      return;
    }
    this._logger.warn(
      `Giving up delivering the reject for packet ${response.packetId} to peer ${peerId}: ${reason}`
    );
  }

  private async _deliverResponse(response: WireResponse): Promise<void> {
    await this._responseHandler?.(response);
  }

  private _handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    if (req.url === this._path) {
      this._handleIncomingPrepare(req, res);
      return;
    }
    if (req.url === this._callbackPath) {
      this._handleIncomingCallback(req, res);
      return;
    }
    res.writeHead(404).end();
  }

  private _handleIncomingPrepare(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const peerId = this._authenticate(req);
    if (!peerId) {
      res.writeHead(401).end();
      return;
    }
    if (!this._directory.isActive(peerId)) {
      res.writeHead(403).end();
      return;
    }

    const requestId = req.headers[REQUEST_ID_HEADER];
    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
      res.writeHead(400).end();
      return;
    }

    this._readBody(req, (body) => {
      let prepare: WirePrepare;
      try {
        prepare = deserializeWirePrepare(body, peerId, requestId);
      } catch {
        res.writeHead(400).end();
        return;
      }

      res.writeHead(202).end();
      void this._inboundPrepareHandler?.(prepare);
    });
  }

  private _handleIncomingCallback(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const peerId = this._authenticate(req);
    if (!peerId) {
      res.writeHead(401).end();
      return;
    }

    const requestId = req.headers[REQUEST_ID_HEADER];
    if (typeof requestId !== 'string') {
      res.writeHead(400).end();
      return;
    }

    this._readBody(req, (body) => {
      let response: WireResponse;
      try {
        response = deserializeWireResponse(body, requestId, peerId);
      } catch {
        res.writeHead(400).end();
        return;
      }

      // Answered only once the response is handed on and its command
      // acknowledged: a 200 before then would let a failure lose a Fulfill
      // the peer has paid, with no retry (RHY-287). A failure gets 500, so
      // the peer tries again until the Prepare expires.
      this._deliverResponse(response).then(
        () => {
          res.writeHead(200).end();
        },
        (err: unknown) => {
          this._logger.warn(
            `Callback for packet ${response.packetId} from peer ${peerId} could not be handled, answering 500: ${(err as Error).message}`
          );
          res.writeHead(500).end();
        }
      );
    });
  }

  private _authenticate(req: http.IncomingMessage): string | undefined {
    const token = this._extractBearerToken(req.headers.authorization);
    return token
      ? this._directory.resolvePeerIdByIncomingToken(token)
      : undefined;
  }

  private _readBody(
    req: http.IncomingMessage,
    onComplete: (body: Buffer) => void
  ): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => onComplete(Buffer.concat(chunks)));
  }

  private _extractBearerToken(header: string = ''): string | undefined {
    const prefix = 'bearer ';
    if (header.slice(0, prefix.length).toLowerCase() !== prefix) {
      return undefined;
    }
    const token = header.slice(prefix.length).trim();
    return token.length > 0 ? token : undefined;
  }
}

// Errors from fetch that mean no connection to the peer was made, so the
// peer can't have the packet.
const NOT_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT'
]);

// Whether a POST that failed may still have reached the peer: it timed out
// (aborted), or fetch failed for a reason other than not connecting.
function mayHaveReachedPeer(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  const cause = (err as { cause?: { code?: string } }).cause;
  if (!cause) return false;
  return !(cause.code !== undefined && NOT_CONNECTED_CODES.has(cause.code));
}

class MaybeTakenError extends Error {}

class PeerHttpError extends Error {
  constructor(
    public readonly rejectCode: string,
    message: string
  ) {
    super(message);
  }
}

// fetch says only "fetch failed", and puts the reason in the cause.
function describeError(err: unknown): string {
  const { message, cause } = err as Error & {
    cause?: { code?: string; message?: string };
  };
  const reason = cause?.code ?? cause?.message;
  return reason ? `${message} (${reason})` : message;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end--;
  }
  return value.slice(0, end);
}

function serializeWirePrepare(prepare: WirePrepare): Buffer {
  return serializeIlpPrepare({
    amount: prepare.amount,
    executionCondition: Buffer.from(prepare.executionCondition, 'base64'),
    expiresAt: new Date(prepare.expiresAt),
    destination: prepare.destinationIlpAddress,
    data: optionalDataBuffer(prepare.data)
  });
}

function deserializeWirePrepare(
  body: Buffer,
  peerId: string,
  packetId: string
): WirePrepare {
  const parsed = deserializeIlpPrepare(body);
  return {
    peerId,
    packetId,
    destinationIlpAddress: parsed.destination,
    amount: parsed.amount,
    expiresAt: parsed.expiresAt.toISOString(),
    executionCondition: parsed.executionCondition.toString('base64'),
    data: optionalDataBase64(parsed.data)
  };
}

function serializeWireResponse(response: WireResponse): Buffer {
  if (response.kind === 'FULFILL') {
    return serializeIlpFulfill({
      fulfillment: Buffer.from(response.fulfillment, 'base64'),
      data: optionalDataBuffer(response.data)
    });
  }
  return serializeIlpReject({
    code: response.rejectCode,
    triggeredBy: response.triggeredBy ?? '',
    message: response.rejectMessage ?? '',
    data: optionalDataBuffer(response.data)
  });
}

function deserializeWireResponse(
  body: Buffer,
  packetId: string,
  peerId: string
): WireResponse {
  const reply = deserializeIlpReply(body);
  if (isFulfill(reply)) {
    return {
      kind: 'FULFILL',
      packetId,
      peerId,
      fulfillment: reply.fulfillment.toString('base64'),
      data: optionalDataBase64(reply.data)
    };
  }
  return {
    kind: 'REJECT',
    packetId,
    rejectCode: reply.code,
    rejectMessage: reply.message || undefined,
    triggeredBy: reply.triggeredBy || undefined,
    data: optionalDataBase64(reply.data)
  };
}

function optionalDataBuffer(data?: string): Buffer {
  return data ? Buffer.from(data, 'base64') : Buffer.alloc(0);
}

function optionalDataBase64(data: Buffer): string | undefined {
  return data.length > 0 ? data.toString('base64') : undefined;
}
