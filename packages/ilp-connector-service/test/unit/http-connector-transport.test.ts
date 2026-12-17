'use strict';

import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ConsoleLogger, ILogger, IMessage } from 'common-types-lib';
import {
  deserializeIlpPrepare,
  deserializeIlpReply,
  isFulfill,
  serializeIlpFulfill,
  serializeIlpPrepare,
  serializeIlpReject
} from 'ilp-packet';
import {
  DispatchPreparePacketCmd,
  ILPPeerCreatedEvent,
  ProcessRejectPacketCmd
} from 'ilp-domain-lib';
import { InMemoryTransportCorrelationStore } from '../../src/correlation/in-memory-store';
import { IlpConnector } from '../../src/connector';
import { HttpConnectorTransport } from '../../src/http-connector-transport';
import { OutboundExpiryWorker } from '../../src/outbound-expiry-worker';
import { PeerDirectory } from '../../src/peer-directory';
import {
  IConnectorTransport,
  WireFulfill,
  WirePrepare,
  WireReject,
  WireResponse
} from '../../src/transport';

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 2_000
): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const prepare = (overrides: Partial<WirePrepare> = {}): WirePrepare => ({
  peerId: 'self',
  packetId: randomUUID(),
  destinationIlpAddress: 'g.us.alice',
  amount: '100',
  expiresAt: new Date(Date.now() + 30_000).toISOString(),
  executionCondition: Buffer.alloc(32).toString('base64'),
  ...overrides
});

const fulfillPacket = (
  p: WirePrepare,
  overrides: Partial<Omit<WireFulfill, 'kind' | 'packetId'>> = {}
): WireFulfill => ({
  kind: 'FULFILL',
  packetId: p.packetId,
  fulfillment: Buffer.alloc(32).toString('base64'),
  ...overrides
});

const rejectPacket = (
  p: WirePrepare,
  overrides: Partial<Omit<WireReject, 'kind' | 'packetId'>> = {}
): WireReject => ({
  kind: 'REJECT',
  packetId: p.packetId,
  rejectCode: 'F99',
  rejectMessage: 'quote response',
  ...overrides
});

async function startSelfLoopTransport(options?: {
  isActive?: boolean;
  outgoingToken?: string;
  incomingToken?: string;
}): Promise<{
  transport: HttpConnectorTransport;
  directory: PeerDirectory;
}> {
  const directory = new PeerDirectory();
  const transport = new HttpConnectorTransport({
    directory,
    port: 0,
    logger: new ConsoleLogger()
  });
  await transport.start();

  const port = transport.boundPort;
  assert.ok(port, 'expected the transport to bind a port');

  directory.upsertFromEvent(
    new ILPPeerCreatedEvent({
      peerId: 'self',
      http: {
        outgoing: {
          endpoint: `http://127.0.0.1:${port}/ilp`,
          callbackEndpoint: `http://127.0.0.1:${port}/ilp/callback`,
          authToken: options?.outgoingToken ?? 'shared-token'
        },
        incoming: { authToken: options?.incomingToken ?? 'shared-token' }
      },
      isActive: options?.isActive ?? true
    })
  );

  return { transport, directory };
}

async function startCapturePeer(): Promise<{
  endpoint: string;
  callbackEndpoint: string;
  captured: Promise<{
    url: string | undefined;
    contentType: string | undefined;
    body: Buffer;
  }>;
  close: () => Promise<void>;
}> {
  let resolveCapture: (value: {
    url: string | undefined;
    contentType: string | undefined;
    body: Buffer;
  }) => void;
  const captured = new Promise<{
    url: string | undefined;
    contentType: string | undefined;
    body: Buffer;
  }>((resolve) => {
    resolveCapture = resolve;
  });

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      res.writeHead(req.url === '/ilp' ? 202 : 200).end();
      resolveCapture({
        url: req.url,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks)
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, resolve);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    endpoint: `http://127.0.0.1:${port}/ilp`,
    callbackEndpoint: `http://127.0.0.1:${port}/ilp/callback`,
    captured,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

function directoryWithOutgoing(
  peerId: string,
  endpoint: string,
  callbackEndpoint: string
): PeerDirectory {
  const directory = new PeerDirectory();
  directory.upsertFromEvent(
    new ILPPeerCreatedEvent({
      peerId,
      http: {
        outgoing: {
          endpoint,
          callbackEndpoint,
          authToken: 'token'
        },
        incoming: { authToken: 'token' }
      },
      isActive: true
    })
  );
  return directory;
}

describe('HttpConnectorTransport — no outgoing config', () => {
  test('rejects locally with T00 without making any network call', async () => {
    const directory = new PeerDirectory();
    const transport = new HttpConnectorTransport({
      directory,
      port: 0
    });
    const responses: WireResponse[] = [];
    transport.onResponse((r) => {
      responses.push(r);
    });

    await transport.sendPrepare(prepare({ peerId: 'peer-unknown' }));
    await waitFor(() => responses.length > 0);

    assert.equal(responses[0].kind, 'REJECT');
    assert.equal((responses[0] as WireReject).rejectCode, 'T00');
  });
});

describe('HttpConnectorTransport — self-loop over real HTTP (async/callback)', () => {
  test('fulfills a round trip when the inbound handler calls sendFulfill', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });
      transport.onInboundPrepare(async (p) => {
        await transport.sendFulfill(fulfillPacket(p), p.peerId, p.expiresAt);
      });

      const sent = prepare();
      await transport.sendPrepare(sent);
      await waitFor(() => responses.length > 0);

      assert.equal(responses[0].kind, 'FULFILL');
      assert.equal(responses[0].packetId, sent.packetId);
    } finally {
      await transport.stop();
    }
  });

  test('rejects a round trip when the inbound handler calls sendReject', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });
      transport.onInboundPrepare(async (p) => {
        await transport.sendReject(
          rejectPacket(p, {
            data: Buffer.from('opaque-reject-data').toString('base64')
          }),
          p.peerId,
          p.expiresAt
        );
      });

      await transport.sendPrepare(prepare());
      await waitFor(() => responses.length > 0);

      assert.equal(responses[0].kind, 'REJECT');
      assert.equal((responses[0] as WireReject).rejectCode, 'F99');
      assert.ok((responses[0] as WireReject).data);
    } finally {
      await transport.stop();
    }
  });

  test('the initial POST returns 202 immediately - sendPrepare does not block on the callback', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      let respondedAt = 0;
      transport.onInboundPrepare(async (p) => {
        await new Promise((r) => setTimeout(r, 200));
        respondedAt = Date.now();
        await transport.sendFulfill(fulfillPacket(p), p.peerId, p.expiresAt);
      });

      const before = Date.now();
      await transport.sendPrepare(prepare());
      const sendPrepareDuration = Date.now() - before;

      assert.ok(
        sendPrepareDuration < 200,
        `expected sendPrepare to resolve on the 202, not wait for the callback (took ${sendPrepareDuration}ms)`
      );
      await waitFor(() => respondedAt > 0);
    } finally {
      await transport.stop();
    }
  });

  test('a mismatched bearer token (401) yields a final F00 reject on the sender side', async () => {
    const { transport } = await startSelfLoopTransport({
      outgoingToken: 'sender-token',
      incomingToken: 'expected-token'
    });
    try {
      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });

      await transport.sendPrepare(prepare());
      await waitFor(() => responses.length > 0);

      // 4xx per RFC 0035 -> a final error, not a retryable/temporary one.
      assert.equal(responses[0].kind, 'REJECT');
      assert.equal((responses[0] as WireReject).rejectCode, 'F00');
    } finally {
      await transport.stop();
    }
  });

  test('an inactive peer rejects a new prepare with a final F00 (403 on the wire)', async () => {
    const { transport } = await startSelfLoopTransport({ isActive: false });
    try {
      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });

      await transport.sendPrepare(prepare());
      await waitFor(() => responses.length > 0);

      assert.equal(responses[0].kind, 'REJECT');
      assert.equal((responses[0] as WireReject).rejectCode, 'F00');
    } finally {
      await transport.stop();
    }
  });

  test('a late callback still succeeds after the peer is deactivated in between', async () => {
    const { transport, directory } = await startSelfLoopTransport();
    try {
      let deliverFulfill: (() => Promise<void>) | undefined;
      transport.onInboundPrepare(async (p) => {
        deliverFulfill = () =>
          transport.sendFulfill(fulfillPacket(p), p.peerId, p.expiresAt);
      });

      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });

      await transport.sendPrepare(prepare());
      await waitFor(() => deliverFulfill !== undefined);

      directory.upsertFromEvent(
        new ILPPeerCreatedEvent({
          peerId: 'self',
          http: {
            outgoing: {
              endpoint: `http://127.0.0.1:${transport.boundPort}/ilp`,
              callbackEndpoint: `http://127.0.0.1:${transport.boundPort}/ilp/callback`,
              authToken: 'shared-token'
            },
            incoming: { authToken: 'shared-token' }
          },
          isActive: false
        })
      );

      await deliverFulfill!();
      await waitFor(() => responses.length > 0);
      assert.equal(responses[0].kind, 'FULFILL');
    } finally {
      await transport.stop();
    }
  });

  test('any replica can deliver an inbound reply using the peer callback endpoint', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      let capturedPrepare: WirePrepare | undefined;
      transport.onInboundPrepare(async (p) => {
        capturedPrepare = p;
      });

      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });

      const sent = prepare();
      await transport.sendPrepare(sent);
      await waitFor(() => capturedPrepare !== undefined);

      await transport.sendFulfill(
        fulfillPacket(capturedPrepare!),
        capturedPrepare!.peerId,
        capturedPrepare!.expiresAt
      );
      await waitFor(() => responses.length > 0);

      assert.equal(responses[0].kind, 'FULFILL');
      assert.equal(responses[0].packetId, sent.packetId);
    } finally {
      await transport.stop();
    }
  });

  test('an outbound prepare that never gets a callback times out with R00 at its own expiry', async () => {
    const store = new InMemoryTransportCorrelationStore();
    // Outbound-only stub: simulates 202 without looping back as inbound.
    class OutboundOnlyTransport implements IConnectorTransport {
      private _onOutboundAccepted?: (prepare: WirePrepare) => void;
      async sendPrepare(prepare: WirePrepare): Promise<void> {
        await this._onOutboundAccepted?.(prepare);
      }
      async sendFulfill(): Promise<void> {}
      async sendReject(): Promise<void> {}
      onResponse(): void {}
      onInboundPrepare(): void {}
      onOutboundPrepareAccepted(handler: (prepare: WirePrepare) => void): void {
        this._onOutboundAccepted = handler;
      }
    }
    const transport = new OutboundOnlyTransport();

    const sent: IMessage[] = [];
    const connector = new IlpConnector(
      {
        async send(message) {
          sent.push(...(Array.isArray(message) ? message : [message]));
          return [];
        },
        async sendWithoutAcks(message) {
          await this.send(message);
        },
        async connect() {},
        async disconnect() {},
        async destroy() {}
      },
      transport,
      store
    );
    connector.init();

    const worker = new OutboundExpiryWorker(connector, 10);
    worker.start();

    try {
      await connector.handleConnectorCommands([
        new DispatchPreparePacketCmd({
          peerId: 'peer-1',
          packetId: 'packet-expiring',
          paymentIntentId: 'intent-expiring',
          destinationIlpAddress: 'g.us.alice',
          amount: '100',
          expiresAt: new Date(Date.now() + 50).toISOString(),
          executionCondition: Buffer.alloc(32).toString('base64')
        })
      ]);

      await waitFor(
        () => sent.some((m) => m.msgName === ProcessRejectPacketCmd.name),
        3_000
      );

      const cmd = sent.find(
        (m) => m.msgName === ProcessRejectPacketCmd.name
      ) as ProcessRejectPacketCmd;
      assert.equal(cmd.payload.rejectCode, 'R00');
      assert.equal(cmd.payload.packetId, 'packet-expiring');
      assert.equal(cmd.payload.paymentIntentId, 'intent-expiring');
    } finally {
      worker.stop();
    }
  });
});

// A POST that fails may still have reached the peer. Rejected, its amount
// would go again and the peer could be paid twice, so it is held until its
// answer or its expiry (RZB-2).
describe('HttpConnectorTransport — a POST that may have reached the peer', () => {
  async function peerAnswering(answer: (res: http.ServerResponse) => void) {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => answer(res));
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    return {
      endpoint: `http://127.0.0.1:${port}/ilp`,
      callbackEndpoint: `http://127.0.0.1:${port}/ilp/callback`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    };
  }

  async function sendTo(endpoint: string, callbackEndpoint: string) {
    const transport = new HttpConnectorTransport({
      directory: directoryWithOutgoing('peer-1', endpoint, callbackEndpoint),
      port: 0,
      acceptTimeoutMs: 100
    });
    const responses: WireResponse[] = [];
    const accepted: WirePrepare[] = [];
    transport.onResponse((r) => {
      responses.push(r);
    });
    transport.onOutboundPrepareAccepted((p) => {
      accepted.push(p);
    });
    await transport.sendPrepare(prepare({ peerId: 'peer-1' }));
    return { responses, accepted };
  }

  test('a POST that times out is held for its answer, not rejected', async () => {
    const peer = await peerAnswering(() => {
      // Never answers in time.
    });
    try {
      const { responses, accepted } = await sendTo(
        peer.endpoint,
        peer.callbackEndpoint
      );
      assert.equal(responses.length, 0);
      assert.equal(accepted.length, 1);
    } finally {
      await peer.close();
    }
  });

  test('a gateway error is held for its answer, not rejected', async () => {
    const peer = await peerAnswering((res) => {
      res.statusCode = 504;
      res.end();
    });
    try {
      const { responses, accepted } = await sendTo(
        peer.endpoint,
        peer.callbackEndpoint
      );
      assert.equal(responses.length, 0);
      assert.equal(accepted.length, 1);
    } finally {
      await peer.close();
    }
  });

  test('a peer that answers 500 has not taken the packet: T00', async () => {
    const peer = await peerAnswering((res) => {
      res.statusCode = 500;
      res.end();
    });
    try {
      const { responses, accepted } = await sendTo(
        peer.endpoint,
        peer.callbackEndpoint
      );
      assert.equal(accepted.length, 0);
      assert.equal((responses[0] as WireReject).rejectCode, 'T00');
    } finally {
      await peer.close();
    }
  });

  test('a peer that refuses the connection has not taken the packet: T01', async () => {
    // A port nothing listens on.
    const peer = await peerAnswering(() => {});
    await peer.close();
    const { responses, accepted } = await sendTo(
      peer.endpoint,
      peer.callbackEndpoint
    );
    assert.equal(accepted.length, 0);
    assert.equal((responses[0] as WireReject).rejectCode, 'T01');
  });
});

describe('HttpConnectorTransport — OER ILP-over-HTTP bodies', () => {
  test('outbound prepare POST body is an OER ILP Prepare', async () => {
    const peer = await startCapturePeer();
    const directory = directoryWithOutgoing(
      'peer-1',
      peer.endpoint,
      peer.callbackEndpoint
    );
    const transport = new HttpConnectorTransport({
      directory,
      port: 0,
      publicBaseUrl: 'http://127.0.0.1:1'
    });

    try {
      const streamData = Buffer.from('stream-payload');
      const sent = prepare({
        peerId: 'peer-1',
        data: streamData.toString('base64')
      });
      await transport.sendPrepare(sent);

      const captured = await peer.captured;
      assert.equal(captured.contentType, 'application/octet-stream');
      const decoded = deserializeIlpPrepare(captured.body);
      assert.equal(decoded.destination, sent.destinationIlpAddress);
      assert.equal(decoded.amount, sent.amount);
      assert.equal(decoded.expiresAt.toISOString(), sent.expiresAt);
      assert.equal(
        decoded.executionCondition.toString('base64'),
        sent.executionCondition
      );
      assert.deepEqual(decoded.data, streamData);
    } finally {
      await peer.close();
    }
  });

  test('inbound /ilp parses OER and maps onto WirePrepare', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const received: WirePrepare[] = [];
      transport.onInboundPrepare((p) => {
        received.push(p);
      });

      const expiresAt = new Date(Date.now() + 30_000);
      const executionCondition = Buffer.alloc(32, 7);
      const streamData = Buffer.from('inbound-stream');
      const body = serializeIlpPrepare({
        amount: '250',
        executionCondition,
        expiresAt,
        destination: 'g.us.bob',
        data: streamData
      });

      const requestId = randomUUID();
      const res = await fetch(`http://127.0.0.1:${transport.boundPort}/ilp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: 'Bearer shared-token',
          'request-id': requestId
        },
        body: new Uint8Array(body)
      });

      assert.equal(res.status, 202);
      await waitFor(() => received.length > 0);
      assert.equal(received[0].packetId, requestId);
      assert.equal(received[0].peerId, 'self');
      assert.equal(received[0].destinationIlpAddress, 'g.us.bob');
      assert.equal(received[0].amount, '250');
      assert.equal(received[0].expiresAt, expiresAt.toISOString());
      assert.equal(
        received[0].executionCondition,
        executionCondition.toString('base64')
      );
      assert.equal(received[0].data, streamData.toString('base64'));
    } finally {
      await transport.stop();
    }
  });

  test('an inbound prepare whose Request-Id is not a UUID is a bad request', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const received: WirePrepare[] = [];
      transport.onInboundPrepare((p) => {
        received.push(p);
      });

      const body = serializeIlpPrepare({
        amount: '100',
        executionCondition: Buffer.alloc(32),
        expiresAt: new Date(Date.now() + 30_000),
        destination: 'g.us.bob',
        data: Buffer.alloc(0)
      });

      const res = await fetch(`http://127.0.0.1:${transport.boundPort}/ilp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: 'Bearer shared-token',
          'request-id': 'packet-1'
        },
        body: new Uint8Array(body)
      });

      assert.equal(res.status, 400);
      assert.equal(received.length, 0);
    } finally {
      await transport.stop();
    }
  });

  test('outbound fulfill callback body is an OER ILP Fulfill', async () => {
    const peer = await startCapturePeer();
    const directory = directoryWithOutgoing(
      'peer-1',
      peer.endpoint,
      peer.callbackEndpoint
    );
    const transport = new HttpConnectorTransport({
      directory,
      port: 0
    });

    try {
      const streamData = Buffer.from('fulfill-stream');
      const p = prepare({ peerId: 'peer-1' });
      await transport.sendFulfill(
        fulfillPacket(p, { data: streamData.toString('base64') }),
        p.peerId,
        p.expiresAt
      );

      const captured = await peer.captured;
      assert.equal(captured.contentType, 'application/octet-stream');
      const decoded = deserializeIlpReply(captured.body);
      assert.ok(isFulfill(decoded));
      assert.equal(
        decoded.fulfillment.toString('base64'),
        Buffer.alloc(32).toString('base64')
      );
      assert.deepEqual(decoded.data, streamData);
    } finally {
      await peer.close();
    }
  });

  test('inbound /ilp/callback parses OER fulfill onto WireResponse', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });

      const fulfillment = Buffer.alloc(32, 9);
      const streamData = Buffer.from('callback-stream');
      const body = serializeIlpFulfill({
        fulfillment,
        data: streamData
      });

      const res = await fetch(
        `http://127.0.0.1:${transport.boundPort}/ilp/callback`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            authorization: 'Bearer shared-token',
            'request-id': 'callback-packet-1'
          },
          body: new Uint8Array(body)
        }
      );

      assert.equal(res.status, 200);
      await waitFor(() => responses.length > 0);
      assert.equal(responses[0].kind, 'FULFILL');
      assert.equal(responses[0].packetId, 'callback-packet-1');
      assert.equal(
        (responses[0] as WireFulfill).fulfillment,
        fulfillment.toString('base64')
      );
      assert.equal(
        (responses[0] as WireFulfill).data,
        streamData.toString('base64')
      );
      // The peer the callback authenticated as, so a late fulfill can be
      // recorded against it.
      assert.equal((responses[0] as WireFulfill).peerId, 'self');
    } finally {
      await transport.stop();
    }
  });

  test('outbound reject callback body is an OER ILP Reject', async () => {
    const peer = await startCapturePeer();
    const directory = directoryWithOutgoing(
      'peer-1',
      peer.endpoint,
      peer.callbackEndpoint
    );
    const transport = new HttpConnectorTransport({
      directory,
      port: 0
    });

    try {
      const streamData = Buffer.from('reject-stream');
      const p = prepare({ peerId: 'peer-1' });
      await transport.sendReject(
        rejectPacket(p, {
          data: streamData.toString('base64'),
          triggeredBy: 'private.rafiki.a'
        }),
        p.peerId,
        p.expiresAt
      );

      const captured = await peer.captured;
      assert.equal(captured.contentType, 'application/octet-stream');
      const decoded = deserializeIlpReply(captured.body);
      assert.equal(isFulfill(decoded), false);
      if (isFulfill(decoded)) {
        throw new Error('expected reject');
      }
      assert.equal(decoded.code, 'F99');
      assert.equal(decoded.message, 'quote response');
      assert.equal(decoded.triggeredBy, 'private.rafiki.a');
      assert.deepEqual(decoded.data, streamData);
    } finally {
      await peer.close();
    }
  });

  test('inbound /ilp/callback parses OER reject onto WireResponse', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const responses: WireResponse[] = [];
      transport.onResponse((r) => {
        responses.push(r);
      });

      const streamData = Buffer.from('inbound-reject-stream');
      const body = serializeIlpReject({
        code: 'F08',
        triggeredBy: 'g.us.bob',
        message: 'amount too large',
        data: streamData
      });

      const res = await fetch(
        `http://127.0.0.1:${transport.boundPort}/ilp/callback`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            authorization: 'Bearer shared-token',
            'request-id': 'callback-reject-1'
          },
          body: new Uint8Array(body)
        }
      );

      assert.equal(res.status, 200);
      await waitFor(() => responses.length > 0);
      const response = responses[0] as WireReject;
      assert.equal(response.kind, 'REJECT');
      assert.equal(response.packetId, 'callback-reject-1');
      assert.equal(response.rejectCode, 'F08');
      assert.equal(response.rejectMessage, 'amount too large');
      assert.equal(response.triggeredBy, 'g.us.bob');
      assert.equal(response.data, streamData.toString('base64'));
    } finally {
      await transport.stop();
    }
  });

  test('a JSON prepare body is a bad request', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const res = await fetch(`http://127.0.0.1:${transport.boundPort}/ilp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer shared-token',
          'request-id': randomUUID()
        },
        body: JSON.stringify({
          destinationIlpAddress: 'g.us.alice',
          amount: '100',
          expiresAt: new Date().toISOString(),
          executionCondition: Buffer.alloc(32).toString('base64')
        })
      });
      assert.equal(res.status, 400);
    } finally {
      await transport.stop();
    }
  });

  test('a prepare with an invalid destination address is a bad request', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const body = serializeIlpPrepare({
        amount: '100',
        executionCondition: Buffer.alloc(32),
        expiresAt: new Date(Date.now() + 30_000),
        destination: '.*.token',
        data: Buffer.alloc(0)
      });

      const res = await fetch(`http://127.0.0.1:${transport.boundPort}/ilp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: 'Bearer shared-token',
          'request-id': randomUUID()
        },
        body: new Uint8Array(body)
      });
      assert.equal(res.status, 400);
    } finally {
      await transport.stop();
    }
  });

  test('a JSON callback body is a bad request', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      const res = await fetch(
        `http://127.0.0.1:${transport.boundPort}/ilp/callback`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer shared-token',
            'request-id': 'json-callback'
          },
          body: JSON.stringify({
            kind: 'FULFILL',
            fulfillment: Buffer.alloc(32).toString('base64')
          })
        }
      );
      assert.equal(res.status, 400);
    } finally {
      await transport.stop();
    }
  });
});

// RHY-287: a callback is answered 200 only once its response has been handed
// on and its command acknowledged, so a failure in between can't lose a
// Fulfill the peer has paid. A failure gets 500, which the peer retries.
describe('HttpConnectorTransport — a callback is answered once it is handled', () => {
  const postCallback = (port: number, requestId: string) =>
    fetch(`http://127.0.0.1:${port}/ilp/callback`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: 'Bearer shared-token',
        'request-id': requestId
      },
      body: new Uint8Array(
        serializeIlpFulfill({
          fulfillment: Buffer.alloc(32, 5),
          data: Buffer.alloc(0)
        })
      )
    });

  test('the 200 waits for the response handler to finish', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      let finish!: () => void;
      const handled = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let started = false;
      transport.onResponse(async () => {
        started = true;
        await handled;
      });

      let answered = false;
      const answer = postCallback(transport.boundPort!, 'cb-wait').then(
        (res) => {
          answered = true;
          return res;
        }
      );
      await waitFor(() => started);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(answered, false, 'answered before the handler finished');

      finish();
      assert.equal((await answer).status, 200);
    } finally {
      await transport.stop();
    }
  });

  test('a response handler that fails gets 500', async () => {
    const { transport } = await startSelfLoopTransport();
    try {
      transport.onResponse(async () => {
        throw new Error('Kafka did not acknowledge the send');
      });

      const res = await postCallback(transport.boundPort!, 'cb-fail');

      assert.equal(res.status, 500);
    } finally {
      await transport.stop();
    }
  });

  test('a fulfill whose command fails gets 500, and its retry 200 with the fulfill processed', async () => {
    const { transport } = await startSelfLoopTransport();
    const store = new InMemoryTransportCorrelationStore();
    const sent: IMessage[] = [];
    let failing = true;
    const connector = new IlpConnector(
      {
        async send(message) {
          if (failing) throw new Error('Kafka did not acknowledge the send');
          sent.push(...(Array.isArray(message) ? message : [message]));
          return [];
        },
        async sendWithoutAcks(message) {
          await this.send(message);
        },
        async connect() {},
        async disconnect() {},
        async destroy() {}
      },
      transport,
      store
    );
    connector.init();
    try {
      const packetId = randomUUID();
      await store.storeOutboundCorrelation(packetId, {
        peerId: 'self',
        paymentIntentId: 'intent-1',
        expiresAt: new Date(Date.now() + 30_000).toISOString()
      });
      await store.scheduleOutboundExpiry(
        packetId,
        new Date(Date.now() + 30_000).toISOString()
      );

      const first = await postCallback(transport.boundPort!, packetId);
      assert.equal(first.status, 500);
      assert.equal(sent.length, 0);

      failing = false;
      const retry = await postCallback(transport.boundPort!, packetId);
      assert.equal(retry.status, 200);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].msgName, 'ProcessFulfillPacketCmd');
      assert.equal(
        (sent[0] as { payload: { paymentIntentId: string } }).payload
          .paymentIntentId,
        'intent-1'
      );
    } finally {
      await transport.stop();
    }
  });
});

describe('HttpConnectorTransport — an inbound reply the peer does not take', () => {
  const PEER = 'peer-1';

  // Answers each callback with the next status, then repeats the last one.
  async function run(options: {
    statuses?: number[];
    deadlineInMs: number;
    reply?: 'FULFILL' | 'REJECT';
    configured?: boolean;
    // The peer's settings arrive this long after the reply is sent.
    configuredAfterMs?: number;
    reachable?: boolean;
    // The peer never answers this many of its first requests.
    hangs?: number;
    maxRetryMs?: number;
    authToken?: string;
    answerAfterMs?: number;
  }) {
    const statuses = options.statuses ?? [200];
    let calls = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        // Where a redirect leads: a page that answers anything with a 200.
        if (req.url === '/elsewhere') {
          res.writeHead(200).end();
          return;
        }
        const status = statuses[Math.min(calls, statuses.length - 1)];
        calls += 1;
        if (calls <= (options.hangs ?? 0)) return;
        setTimeout(() => {
          res
            .writeHead(
              status,
              status >= 300 && status < 400 ? { location: '/elsewhere' } : {}
            )
            .end();
        }, options.answerAfterMs ?? 0);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const close = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    if (options.reachable === false) await close();

    const errors: string[] = [];
    const warnings: string[] = [];
    const logger = new ConsoleLogger() as ILogger;
    logger.error = (message: unknown) => {
      errors.push(String(message));
    };
    logger.warn = (message: unknown) => {
      warnings.push(String(message));
    };

    const directory = new PeerDirectory();
    const configure = () =>
      directory.upsertFromEvent(
        new ILPPeerCreatedEvent({
          peerId: PEER,
          http: {
            outgoing: {
              endpoint: `${base}/ilp`,
              callbackEndpoint: `${base}/ilp/callback`,
              authToken: options.authToken ?? 'token'
            }
          },
          isActive: true
        })
      );
    if (options.configuredAfterMs !== undefined) {
      setTimeout(configure, options.configuredAfterMs);
    } else if (options.configured !== false) {
      configure();
    }

    const transport = new HttpConnectorTransport({
      directory,
      port: 0,
      logger,
      acceptTimeoutMs: 100,
      callbackRetryDelayMs: 10,
      callbackMaxRetryMs: options.maxRetryMs
    });
    const packet = prepare({ peerId: PEER });
    const deadline = new Date(Date.now() + options.deadlineInMs).toISOString();
    try {
      if (options.reply === 'REJECT') {
        await transport.sendReject(rejectPacket(packet), PEER, deadline);
      } else {
        await transport.sendFulfill(fulfillPacket(packet), PEER, deadline);
      }
    } finally {
      if (options.reachable !== false) await close();
    }
    return { errors, warnings, calls, packetId: packet.packetId };
  }

  function assertGaveUp(
    result: { errors: string[]; packetId: string },
    reason: RegExp
  ): void {
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0].includes(result.packetId));
    assert.ok(result.errors[0].includes(PEER));
    assert.match(result.errors[0], reason);
  }

  test('a fulfill for a peer with no outgoing config is logged as an error at the deadline', async () => {
    const result = await run({ configured: false, deadlineInMs: 200 });
    assertGaveUp(result, /no outgoing config/);
    assert.equal(result.calls, 0);
  });

  test('a fulfill waits for the settings of a peer not known yet, as after a restart', async () => {
    const result = await run({ configuredAfterMs: 50, deadlineInMs: 5_000 });
    assert.equal(result.calls, 1);
    assert.deepEqual(result.errors, []);
  });

  test('a late fulfill waits a moment for the settings of a peer not known yet', async () => {
    const result = await run({ configuredAfterMs: 30, deadlineInMs: -1_000 });
    assert.equal(result.calls, 1);
    assert.deepEqual(result.errors, []);
  });

  test('a fulfill whose first request gets no answer is tried again before the deadline', async () => {
    const result = await run({ hangs: 1, deadlineInMs: 2_000 });
    assert.equal(result.calls, 2);
    assert.deepEqual(result.errors, []);
  });

  // A signal set on a Request can be collected, and its timeout with it.
  test(
    'a request that gets no answer times out even when garbage is collected',
    { timeout: 5_000 },
    async () => {
      setFlagsFromString('--expose-gc');
      const collect = setInterval(runInNewContext('gc') as () => void, 10);
      try {
        const result = await run({ hangs: 1, deadlineInMs: 3_000 });
        assert.equal(result.calls, 2);
      } finally {
        clearInterval(collect);
      }
    }
  );

  test(
    'a deadline far away does not keep a fulfill retrying without end',
    { timeout: 5_000 },
    async () => {
      const result = await run({
        statuses: [503],
        deadlineInMs: 365 * 24 * 60 * 60 * 1_000,
        maxRetryMs: 100
      });
      assertGaveUp(result, /tried for 100 ms.*HTTP 503/);
    }
  );

  test('the error says why the peer could not be reached', async () => {
    const result = await run({ reachable: false, deadlineInMs: 50 });
    assertGaveUp(result, /ECONNREFUSED/);
  });

  test('an auth token that cannot be sent is not logged', async () => {
    const result = await run({ authToken: 'SECRET\nX', deadlineInMs: 50 });
    assertGaveUp(result, /outgoing config is not valid/);
    assert.ok(
      ![...result.errors, ...result.warnings].some((m) => m.includes('SECRET'))
    );
  });

  for (const status of [401, 408, 429]) {
    test(`a fulfill the peer answers with a ${status} is retried`, async () => {
      const result = await run({
        statuses: [status, 200],
        deadlineInMs: 5_000
      });
      assert.equal(result.calls, 2);
      assert.deepEqual(result.errors, []);
    });
  }

  for (const status of [301, 308]) {
    test(`a fulfill the peer answers with a ${status} is not followed, and logged as an error`, async () => {
      const result = await run({ statuses: [status], deadlineInMs: 30_000 });
      assertGaveUp(result, new RegExp(`HTTP ${status}`));
      assert.equal(result.calls, 1);
    });
  }

  test(
    'a fulfill the peer never answers is logged as an error at the deadline',
    { timeout: 5_000 },
    async () => {
      const result = await run({ hangs: Infinity, deadlineInMs: 200 });
      assertGaveUp(result, /deadline passed/);
    }
  );

  test(
    'a late fulfill the peer never answers is given up on after the accept timeout',
    { timeout: 5_000 },
    async () => {
      const result = await run({ hangs: Infinity, deadlineInMs: -1_000 });
      assertGaveUp(result, /deadline passed/);
      assert.equal(result.calls, 1);
    }
  );

  test('the error does not claim that money moved, as a fulfill can be for a zero-amount probe', async () => {
    const result = await run({ statuses: [404], deadlineInMs: 30_000 });
    assert.match(result.errors[0], /If the packet carried money/);
  });

  test('a fulfill sent in time but answered late is not said to have arrived late', async () => {
    const result = await run({ answerAfterMs: 80, deadlineInMs: 40 });
    assert.equal(result.calls, 1);
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /answered after the callback deadline/);
  });

  test('a fulfill the peer answers with a 4xx is logged as an error, and not retried', async () => {
    const result = await run({ statuses: [404], deadlineInMs: 30_000 });
    assertGaveUp(result, /HTTP 404/);
    assert.equal(result.calls, 1);
  });

  test('a fulfill answered with 5xx until the deadline is retried, then logged as an error', async () => {
    const result = await run({ statuses: [503], deadlineInMs: 200 });
    assertGaveUp(result, /deadline passed.*HTTP 503/);
    assert.ok(result.calls > 1);
  });

  test('a fulfill for an unreachable peer is logged as an error at the deadline', async () => {
    const result = await run({ reachable: false, deadlineInMs: 200 });
    assertGaveUp(result, /deadline passed/);
  });

  test('a fulfill taken after the deadline is sent once, with a warning', async () => {
    const result = await run({ deadlineInMs: -1_000 });
    assert.equal(result.calls, 1);
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.ok(result.warnings[0].includes(result.packetId));
    assert.ok(result.warnings[0].includes(PEER));
    assert.match(result.warnings[0], /after the callback deadline/);
  });

  test('a fulfill that fails after the deadline is sent once, and logged as an error', async () => {
    const result = await run({ statuses: [503], deadlineInMs: -1_000 });
    assertGaveUp(result, /deadline passed.*HTTP 503/);
    assert.equal(result.calls, 1);
  });

  test('a fulfill the peer takes on a retry is not logged as undelivered', async () => {
    const result = await run({ statuses: [503, 200], deadlineInMs: 30_000 });
    assert.equal(result.calls, 2);
    assert.deepEqual(result.errors, []);
  });

  test('an undelivered reject is only a warning', async () => {
    const result = await run({
      statuses: [404],
      deadlineInMs: 30_000,
      reply: 'REJECT'
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.ok(result.warnings[0].includes(result.packetId));
    assert.ok(result.warnings[0].includes(PEER));
  });
});
