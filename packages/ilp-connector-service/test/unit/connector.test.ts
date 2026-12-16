'use strict';

import assert from 'node:assert';
import { beforeEach, describe, test } from 'node:test';
import {
  IMessage,
  IMessageProducer,
  IMessageProducerAcks
} from 'common-types-lib';
import {
  DispatchFulfillPacketCmd,
  DispatchPreparePacketCmd,
  DispatchRejectPacketCmd,
  ProcessFulfillPacketCmd,
  ProcessLateFulfillPacketCmd,
  ProcessPreparePacketCmd,
  ProcessRejectPacketCmd
} from 'ilp-domain-lib';
import { InMemoryTransportCorrelationStore } from '../../src/correlation/in-memory-store';
import { IlpConnector } from '../../src/connector';
import { LoopbackConnectorTransport } from './loopback-transport';
import {
  IConnectorTransport,
  WireFulfill,
  WireInboundPrepareHandler,
  WireOutboundPrepareAcceptedHandler,
  WirePrepare,
  WireReject,
  WireResponse,
  WireResponseHandler
} from '../../src/transport';
import type { SentWireReply } from './loopback-transport';

class MockProducer implements IMessageProducer {
  readonly sent: IMessage[] = [];
  // A send whose messages this matches fails, as one Kafka doesn't
  // acknowledge does, and nothing is produced.
  failWhen?: (messages: IMessage[]) => boolean;
  // A send waits for this, as one Kafka has not acknowledged yet does.
  hold?: Promise<void>;
  async send(message: IMessage | IMessage[]): Promise<IMessageProducerAcks[]> {
    const messages = Array.isArray(message) ? message : [message];
    if (this.hold) {
      await this.hold;
    }
    if (this.failWhen?.(messages)) {
      throw new Error('Kafka did not acknowledge the send');
    }
    this.sent.push(...messages);
    return [];
  }
  async sendWithoutAcks(message: IMessage | IMessage[]): Promise<void> {
    await this.send(message);
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async destroy(): Promise<void> {}
}

class ManualTransport implements IConnectorTransport {
  readonly prepares: WirePrepare[] = [];
  readonly sentResponses: SentWireReply[] = [];
  private _onResponse?: WireResponseHandler;
  private _onInboundPrepare?: WireInboundPrepareHandler;
  private _onOutboundPrepareAccepted?: WireOutboundPrepareAcceptedHandler;

  async sendPrepare(prepare: WirePrepare): Promise<void> {
    this.prepares.push(prepare);
    await this._onOutboundPrepareAccepted?.(prepare);
  }
  async sendFulfill(
    fulfill: WireFulfill,
    peerId: string,
    callbackDeadline: string
  ): Promise<void> {
    this.sentResponses.push({ peerId, callbackDeadline, response: fulfill });
  }
  async sendReject(
    reject: WireReject,
    peerId: string,
    callbackDeadline: string
  ): Promise<void> {
    this.sentResponses.push({ peerId, callbackDeadline, response: reject });
  }
  onResponse(handler: WireResponseHandler): void {
    this._onResponse = handler;
  }
  onInboundPrepare(handler: WireInboundPrepareHandler): void {
    this._onInboundPrepare = handler;
  }
  onOutboundPrepareAccepted(handler: WireOutboundPrepareAcceptedHandler): void {
    this._onOutboundPrepareAccepted = handler;
  }
  async triggerResponse(response: WireResponse): Promise<void> {
    await this._onResponse?.(response);
  }
  async triggerInboundPrepare(prepare: WirePrepare): Promise<void> {
    await this._onInboundPrepare?.(prepare);
  }
}

const TEST_EXPIRES_AT = new Date(Date.now() + 30_000).toISOString();

const dispatchPrepare = (
  overrides: Partial<DispatchPreparePacketCmd['payload']> = {}
) =>
  new DispatchPreparePacketCmd({
    peerId: 'peer-1',
    packetId: 'packet-1',
    paymentIntentId: 'intent-1',
    destinationIlpAddress: 'g.peer.bob',
    amount: '100',
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    executionCondition: Buffer.alloc(32).toString('base64'),
    ...overrides
  });

describe('IlpConnector', () => {
  let producer: MockProducer;
  let transport: ManualTransport;
  let correlationStore: InMemoryTransportCorrelationStore;
  let connector: IlpConnector;

  beforeEach(() => {
    producer = new MockProducer();
    transport = new ManualTransport();
    correlationStore = new InMemoryTransportCorrelationStore();
    connector = new IlpConnector(producer, transport, correlationStore);
    connector.init();
  });

  test('dispatching a prepare stores outbound correlation and schedules expiry', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);

    assert.equal(transport.prepares.length, 1);
    assert.equal(transport.prepares[0].packetId, 'packet-1');
    assert.equal(
      await correlationStore.hasOutboundCorrelation('packet-1'),
      true
    );
    assert.equal(producer.sent.length, 0);
  });

  test('a prepare dispatched again while it is on its way is not sent twice', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    await connector.handleConnectorCommands([dispatchPrepare()]);

    assert.equal(transport.prepares.length, 1);
  });

  test('a peer reject produces a ProcessRejectPacketCmd keyed by paymentIntentId', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    await transport.triggerResponse({
      kind: 'REJECT',
      packetId: 'packet-1',
      rejectCode: 'F99',
      rejectMessage: 'probe'
    });

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessRejectPacketCmd;
    assert.equal(cmd.msgName, ProcessRejectPacketCmd.name);
    assert.equal(cmd.payload.paymentIntentId, 'intent-1');
    assert.equal(cmd.payload.packetId, 'packet-1');
    assert.equal(cmd.payload.rejectCode, 'F99');
    assert.equal(cmd.payload.data, undefined);
    assert.equal(cmd.msgKey, 'intent-1');
    assert.equal(
      await correlationStore.hasOutboundCorrelation('packet-1'),
      false
    );
  });

  test('a quote reject forwards opaque data without parsing destinationAmount', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    const data = Buffer.from('opaque-stream-reject').toString('base64');
    await transport.triggerResponse({
      kind: 'REJECT',
      packetId: 'packet-1',
      rejectCode: 'F99',
      rejectMessage: 'quote response',
      data
    });

    const cmd = producer.sent[0] as ProcessRejectPacketCmd;
    assert.equal(cmd.payload.data, data);
    assert.equal(
      (cmd.payload as { destinationAmount?: string }).destinationAmount,
      undefined
    );
  });

  test('a peer fulfill produces a ProcessFulfillPacketCmd keyed by paymentIntentId', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    await transport.triggerResponse({
      kind: 'FULFILL',
      packetId: 'packet-1',
      fulfillment: Buffer.alloc(32).toString('base64')
    });

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessFulfillPacketCmd;
    assert.equal(cmd.msgName, ProcessFulfillPacketCmd.name);
    assert.equal(cmd.payload.paymentIntentId, 'intent-1');
    assert.equal(cmd.msgKey, 'intent-1');
    assert.equal(cmd.payload.fulfillment, Buffer.alloc(32).toString('base64'));
    assert.equal(
      await correlationStore.hasOutboundCorrelation('packet-1'),
      false
    );
  });

  test('a peer fulfill forwards opaque data without parsing it', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    const data = Buffer.from('opaque-stream-fulfill').toString('base64');
    await transport.triggerResponse({
      kind: 'FULFILL',
      packetId: 'packet-1',
      fulfillment: Buffer.alloc(32).toString('base64'),
      data
    });

    const cmd = producer.sent[0] as ProcessFulfillPacketCmd;
    assert.equal(cmd.payload.data, data);
    assert.equal(
      (cmd.payload as { destinationAmount?: string }).destinationAmount,
      undefined
    );
  });

  test('a fulfill callback after the expiry took the correlation produces a ProcessLateFulfillPacketCmd', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    await transport.triggerResponse({
      kind: 'REJECT',
      packetId: 'packet-1',
      rejectCode: 'R00'
    });
    producer.sent.length = 0;

    const fulfillment = Buffer.alloc(32, 3).toString('base64');
    await transport.triggerResponse({
      kind: 'FULFILL',
      packetId: 'packet-1',
      fulfillment,
      peerId: 'peer-1'
    });

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessLateFulfillPacketCmd;
    assert.equal(cmd.msgName, ProcessLateFulfillPacketCmd.name);
    assert.equal(cmd.msgKey, 'packet-1');
    assert.equal(cmd.payload.peerId, 'peer-1');
    assert.equal(cmd.payload.packetId, 'packet-1');
    assert.equal(cmd.payload.fulfillment, fulfillment);
    assert.ok(Number.isFinite(Date.parse(cmd.payload.fulfilledAt)));
  });

  // The peer sends its answer again when it could not store that it had sent it.
  test('a second reject for a packet is dropped', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    const reject = {
      kind: 'REJECT' as const,
      packetId: 'packet-1',
      rejectCode: 'F99'
    };
    await transport.triggerResponse(reject);
    await transport.triggerResponse(reject);

    assert.deepEqual(
      producer.sent.map((m) => m.msgName),
      [ProcessRejectPacketCmd.name]
    );
  });

  // The aggregate ignores the late one: the packet is FULFILLED by then, or
  // still PENDING and not expired.
  test('a second fulfill for a packet does not fulfill it again', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    const fulfill = {
      kind: 'FULFILL' as const,
      packetId: 'packet-1',
      fulfillment: Buffer.alloc(32, 3).toString('base64'),
      peerId: 'peer-1'
    };
    await transport.triggerResponse(fulfill);
    await transport.triggerResponse(fulfill);

    assert.deepEqual(
      producer.sent.map((m) => m.msgName),
      [ProcessFulfillPacketCmd.name, ProcessLateFulfillPacketCmd.name]
    );
  });

  test('a fulfill for an unknown packet with no peer, or a reject for one, is dropped', async () => {
    await transport.triggerResponse({
      kind: 'FULFILL',
      packetId: 'unknown',
      fulfillment: Buffer.alloc(32).toString('base64')
    });
    await transport.triggerResponse({
      kind: 'REJECT',
      packetId: 'unknown',
      rejectCode: 'F99'
    });

    assert.equal(producer.sent.length, 0);
  });

  test('paymentIntentId is recovered from the correlation store, never from the response packet', async () => {
    await connector.handleConnectorCommands([
      dispatchPrepare({ packetId: 'p-xyz', paymentIntentId: 'intent-xyz' })
    ]);
    await transport.triggerResponse({
      kind: 'REJECT',
      packetId: 'p-xyz',
      rejectCode: 'F99'
    });

    const cmd = producer.sent[0] as ProcessRejectPacketCmd;
    assert.equal(cmd.payload.paymentIntentId, 'intent-xyz');
  });

  test('an inbound prepare is published as a ProcessPreparePacketCmd', async () => {
    await transport.triggerInboundPrepare({
      peerId: 'peer-9',
      packetId: 'inbound-1',
      destinationIlpAddress: 'g.us.alice',
      amount: '250',
      expiresAt: TEST_EXPIRES_AT,
      executionCondition: Buffer.alloc(32).toString('base64')
    });

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessPreparePacketCmd;
    assert.equal(cmd.msgName, ProcessPreparePacketCmd.name);
    assert.equal(cmd.payload.packetId, 'inbound-1');
    assert.equal(cmd.payload.peerId, 'peer-9');
    assert.equal(cmd.msgKey, 'inbound-1');
  });

  test('a response for an unknown packetId is dropped without producing a command', async () => {
    await transport.triggerResponse({
      kind: 'REJECT',
      packetId: 'never-dispatched',
      rejectCode: 'F99'
    });
    assert.equal(producer.sent.length, 0);
  });

  test('a batch of dispatches runs concurrently, not one at a time', async () => {
    const delays: Record<string, number> = {
      'packet-slow-1': 150,
      'packet-slow-2': 150
    };
    class SlowTransport extends ManualTransport {
      async sendPrepare(prepare: WirePrepare): Promise<void> {
        await new Promise((r) => setTimeout(r, delays[prepare.packetId] ?? 0));
        await super.sendPrepare(prepare);
      }
    }
    const slowTransport = new SlowTransport();
    const slowConnector = new IlpConnector(
      producer,
      slowTransport,
      correlationStore
    );
    slowConnector.init();

    const before = Date.now();
    await slowConnector.handleConnectorCommands([
      dispatchPrepare({ packetId: 'packet-slow-1' }),
      dispatchPrepare({ packetId: 'packet-slow-2' })
    ]);
    const elapsed = Date.now() - before;

    assert.equal(slowTransport.prepares.length, 2);
    assert.ok(
      elapsed < 250,
      `expected concurrent dispatch (~150ms), took ${elapsed}ms - looks sequential`
    );
  });

  test('one dispatch throwing does not stop the others in the same batch from running', async () => {
    class FlakyTransport extends ManualTransport {
      async sendPrepare(prepare: WirePrepare): Promise<void> {
        if (prepare.packetId === 'packet-throws') {
          throw new Error('simulated transport failure');
        }
        await super.sendPrepare(prepare);
      }
    }
    const flakyTransport = new FlakyTransport();
    const flakyConnector = new IlpConnector(
      producer,
      flakyTransport,
      correlationStore
    );
    flakyConnector.init();

    await flakyConnector.handleConnectorCommands([
      dispatchPrepare({ packetId: 'packet-throws' }),
      dispatchPrepare({ packetId: 'packet-fine' })
    ]);

    assert.ok(
      flakyTransport.prepares.some((p) => p.packetId === 'packet-fine'),
      'expected the non-throwing dispatch to still go out'
    );
  });

  test('dispatch fulfill/reject commands are forwarded to the transport', async () => {
    await connector.handleConnectorCommands([
      new DispatchFulfillPacketCmd({
        peerId: 'peer-1',
        packetId: 'inbound-1',
        callbackDeadline: TEST_EXPIRES_AT,
        fulfillment: Buffer.alloc(32).toString('base64')
      }),
      new DispatchRejectPacketCmd({
        peerId: 'peer-1',
        packetId: 'inbound-2',
        callbackDeadline: TEST_EXPIRES_AT,
        rejectCode: 'F06'
      })
    ]);

    assert.equal(transport.sentResponses.length, 2);
    assert.equal(transport.sentResponses[0].peerId, 'peer-1');
    assert.equal(transport.sentResponses[1].peerId, 'peer-1');
  });

  test('processExpiredOutboundPackets publishes R00 when no callback arrives', async () => {
    await connector.handleConnectorCommands([
      dispatchPrepare({
        packetId: 'packet-expired',
        expiresAt: new Date(Date.now() - 1).toISOString()
      })
    ]);

    await connector.processExpiredOutboundPackets();

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessRejectPacketCmd;
    assert.equal(cmd.payload.rejectCode, 'R00');
    assert.equal(cmd.payload.packetId, 'packet-expired');
  });
});

// RHY-287: a response whose command isn't produced must not be lost. The
// connector throws, so the transport answers the peer's callback with 500,
// and puts the correlation back, so the peer's retry finds the packet.
describe('IlpConnector when a command cannot be produced', () => {
  let producer: MockProducer;
  let transport: ManualTransport;
  let correlationStore: InMemoryTransportCorrelationStore;
  let connector: IlpConnector;

  beforeEach(() => {
    producer = new MockProducer();
    transport = new ManualTransport();
    correlationStore = new InMemoryTransportCorrelationStore();
    connector = new IlpConnector(producer, transport, correlationStore);
    connector.init();
  });

  const fulfill: WireFulfill = {
    kind: 'FULFILL',
    packetId: 'packet-1',
    fulfillment: Buffer.alloc(32, 7).toString('base64'),
    peerId: 'peer-1'
  };

  test('a fulfill that fails throws, and its retry is processed as the fulfill, not a late one', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    producer.failWhen = () => true;

    await assert.rejects(
      transport.triggerResponse(fulfill),
      /did not acknowledge/
    );
    assert.equal(producer.sent.length, 0);
    assert.equal(
      await correlationStore.hasOutboundCorrelation('packet-1'),
      true
    );

    producer.failWhen = undefined;
    await transport.triggerResponse(fulfill);

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessFulfillPacketCmd;
    assert.equal(cmd.msgName, ProcessFulfillPacketCmd.name);
    assert.equal(cmd.payload.paymentIntentId, 'intent-1');
    assert.equal(cmd.payload.fulfillment, fulfill.fulfillment);
  });

  test('a reject that fails throws, and its retry is processed', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    const reject: WireReject = {
      kind: 'REJECT',
      packetId: 'packet-1',
      rejectCode: 'F99',
      rejectMessage: 'quote'
    };
    producer.failWhen = () => true;

    await assert.rejects(transport.triggerResponse(reject));

    producer.failWhen = undefined;
    await transport.triggerResponse(reject);
    assert.equal(producer.sent.length, 1);
    assert.equal(producer.sent[0].msgName, ProcessRejectPacketCmd.name);
  });

  test('a fulfill that fails keeps the expiry of its packet, so with no retry it still gets its R00', async () => {
    await connector.handleConnectorCommands([
      dispatchPrepare({ expiresAt: new Date(Date.now() - 1).toISOString() })
    ]);
    producer.failWhen = () => true;
    await assert.rejects(transport.triggerResponse(fulfill));

    producer.failWhen = undefined;
    await connector.processExpiredOutboundPackets();

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessRejectPacketCmd;
    assert.equal(cmd.payload.rejectCode, 'R00');
    assert.equal(cmd.payload.packetId, 'packet-1');
  });

  test('an R00 that fails is tried again at the next poll, and does not stop the others', async () => {
    const past = new Date(Date.now() - 1).toISOString();
    await connector.handleConnectorCommands([
      dispatchPrepare({ packetId: 'packet-a', expiresAt: past }),
      dispatchPrepare({ packetId: 'packet-b', expiresAt: past })
    ]);
    producer.failWhen = (messages) =>
      messages.some(
        (m) => (m as ProcessRejectPacketCmd).payload.packetId === 'packet-a'
      );

    await assert.rejects(
      connector.processExpiredOutboundPackets(),
      /expiry failed for 1 of 2 packets/
    );
    assert.deepEqual(
      producer.sent.map((m) => (m as ProcessRejectPacketCmd).payload.packetId),
      ['packet-b']
    );

    producer.failWhen = undefined;
    await connector.processExpiredOutboundPackets();
    assert.deepEqual(
      producer.sent.map((m) => (m as ProcessRejectPacketCmd).payload.packetId),
      ['packet-b', 'packet-a']
    );
  });

  test('an R00 that cannot be scheduled again is not tried again', async () => {
    await connector.handleConnectorCommands([
      dispatchPrepare({ expiresAt: new Date(Date.now() - 1).toISOString() })
    ]);
    producer.failWhen = () => true;
    correlationStore.scheduleOutboundExpiry = async () => {
      throw new Error('store down');
    };

    await assert.rejects(
      connector.processExpiredOutboundPackets(),
      /expiry failed for 1 of 1 packets/
    );
    producer.failWhen = undefined;
    await connector.processExpiredOutboundPackets();
    assert.equal(producer.sent.length, 0);
  });
});

describe('IlpConnector keeps a correlation until its command is acknowledged', () => {
  let producer: MockProducer;
  let transport: ManualTransport;
  let correlationStore: InMemoryTransportCorrelationStore;
  let connector: IlpConnector;

  beforeEach(() => {
    producer = new MockProducer();
    transport = new ManualTransport();
    correlationStore = new InMemoryTransportCorrelationStore();
    connector = new IlpConnector(producer, transport, correlationStore);
    connector.init();
  });

  const fulfill: WireFulfill = {
    kind: 'FULFILL',
    packetId: 'packet-1',
    fulfillment: Buffer.alloc(32, 7).toString('base64'),
    peerId: 'peer-1'
  };

  const sentNames = () => producer.sent.map((m) => m.msgName);

  test('the correlation and the expiry stay while the send is pending, and go once it is acknowledged', async () => {
    await connector.handleConnectorCommands([
      dispatchPrepare({ expiresAt: new Date(Date.now() - 1).toISOString() })
    ]);
    let ack!: () => void;
    producer.hold = new Promise((resolve) => (ack = resolve));

    const handled = transport.triggerResponse(fulfill);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      await correlationStore.hasOutboundCorrelation('packet-1'),
      true
    );

    ack();
    await handled;
    assert.equal(
      await correlationStore.hasOutboundCorrelation('packet-1'),
      false
    );
    producer.hold = undefined;
    producer.sent.length = 0;
    await connector.processExpiredOutboundPackets();
    assert.deepEqual(producer.sent, []);
  });

  test('a retry while the first send is pending is processed as the fulfill too', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    let ack!: () => void;
    producer.hold = new Promise((resolve) => (ack = resolve));
    const first = transport.triggerResponse(fulfill);
    await new Promise((resolve) => setImmediate(resolve));

    producer.hold = undefined;
    await transport.triggerResponse(fulfill);
    ack();
    await first;

    // The aggregate ignores the second (see the command handler tests).
    assert.deepEqual(sentNames(), [
      ProcessFulfillPacketCmd.name,
      ProcessFulfillPacketCmd.name
    ]);
  });

  test('after a restart during the send, the retry is processed as the fulfill, and without one the R00 still comes', async () => {
    await connector.handleConnectorCommands([
      dispatchPrepare({ expiresAt: new Date(Date.now() - 1).toISOString() })
    ]);
    // The send never completes: the process stops while it is pending.
    producer.hold = new Promise(() => {});
    void transport.triggerResponse(fulfill);
    await new Promise((resolve) => setImmediate(resolve));

    const restarted = () => {
      const p = new MockProducer();
      const t = new ManualTransport();
      const c = new IlpConnector(p, t, correlationStore);
      c.init();
      return { p, t, c };
    };

    const withRetry = restarted();
    await withRetry.t.triggerResponse(fulfill);
    assert.deepEqual(
      withRetry.p.sent.map((m) => m.msgName),
      [ProcessFulfillPacketCmd.name]
    );

    // Same again, with no retry from the peer this time.
    await correlationStore.storeOutboundCorrelation('packet-2', {
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      expiresAt: new Date(Date.now() - 1).toISOString()
    });
    await correlationStore.scheduleOutboundExpiry(
      'packet-2',
      new Date(Date.now() - 1).toISOString()
    );
    void transport.triggerResponse({ ...fulfill, packetId: 'packet-2' });
    await new Promise((resolve) => setImmediate(resolve));
    const withoutRetry = restarted();
    await withoutRetry.c.processExpiredOutboundPackets();
    const r00 = withoutRetry.p.sent as ProcessRejectPacketCmd[];
    assert.equal(r00.length, 1);
    assert.equal(r00[0].payload.packetId, 'packet-2');
    assert.equal(r00[0].payload.rejectCode, 'R00');
  });

  test('a repeat of a fulfill already processed resolves, and goes on as late for the aggregate to drop', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    await transport.triggerResponse(fulfill);
    await transport.triggerResponse(fulfill);

    assert.deepEqual(sentNames(), [
      ProcessFulfillPacketCmd.name,
      ProcessLateFulfillPacketCmd.name
    ]);
  });

  test('a fulfill whose correlation cannot be removed afterwards still resolves', async () => {
    await connector.handleConnectorCommands([dispatchPrepare()]);
    correlationStore.takeOutboundCorrelation = async () => {
      throw new Error('store down');
    };

    await transport.triggerResponse(fulfill);
    assert.deepEqual(sentNames(), [ProcessFulfillPacketCmd.name]);
  });
});

describe('IlpConnector over the loopback transport (full round trip)', () => {
  test('Dispatch prepare -> loopback wire -> Process reject, end to end', async () => {
    const producer = new MockProducer();
    const store = new InMemoryTransportCorrelationStore();
    const transport = new LoopbackConnectorTransport();
    const connector = new IlpConnector(producer, transport, store);
    connector.init();

    await connector.handleConnectorCommands([dispatchPrepare()]);

    assert.equal(producer.sent.length, 1);
    const cmd = producer.sent[0] as ProcessRejectPacketCmd;
    assert.equal(cmd.msgName, ProcessRejectPacketCmd.name);
    assert.equal(cmd.payload.paymentIntentId, 'intent-1');
    assert.equal(await store.hasOutboundCorrelation('packet-1'), false);
  });

  test('loopback can be configured to fulfill, exercising the payment path', async () => {
    const producer = new MockProducer();
    const transport = new LoopbackConnectorTransport({
      responder: (prepare): WireResponse => ({
        kind: 'FULFILL',
        packetId: prepare.packetId,
        fulfillment: Buffer.alloc(32).toString('base64')
      })
    });
    const connector = new IlpConnector(
      producer,
      transport,
      new InMemoryTransportCorrelationStore()
    );
    connector.init();

    await connector.handleConnectorCommands([dispatchPrepare()]);

    assert.equal(producer.sent.length, 1);
    assert.equal(producer.sent[0].msgName, ProcessFulfillPacketCmd.name);
  });
});
