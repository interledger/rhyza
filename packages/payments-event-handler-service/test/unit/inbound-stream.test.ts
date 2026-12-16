import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IMessageProducerAcks,
  NullLogger
} from 'common-types-lib';
import {
  ILPPaymentReceivedEvent,
  ILPQuoteRequestReceivedEvent
} from 'ilp-domain-lib';
import {
  CalculateRemoteQuoteCmd,
  ValidateInboundPaymentCmd
} from 'payments-domain-lib';
import { PaymentsEventHandler } from '../../src/event-handler';

class MockProducer implements IMessageProducer {
  readonly sent: IMessage[] = [];
  async send(message: IMessage | IMessage[]): Promise<IMessageProducerAcks[]> {
    this.sent.push(...(Array.isArray(message) ? message : [message]));
    return [];
  }
  async sendWithoutAcks(message: IMessage | IMessage[]): Promise<void> {
    await this.send(message);
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async destroy(): Promise<void> {}
}

class MockConsumer implements IMessageConsumer {
  deliver: (messages: IMessage[]) => Promise<void> = async () => {};
  setCallbackFn(): void {}
  setBatchCallbackFn(cb: (messages: IMessage[]) => Promise<void>): void {
    this.deliver = cb;
  }
  setFilteringFn(): void {}
  setOnRebalanceFn(): void {}
  setTopics(): void {}
  setBatchSize(): void {}
  async destroy(): Promise<void> {}
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async start(): Promise<void> {}
  async startAndWaitForRebalance(): Promise<void> {}
  async stop(): Promise<void> {}
}

async function commandFor(event: IMessage): Promise<IMessage> {
  const consumer = new MockConsumer();
  const producer = new MockProducer();
  await new PaymentsEventHandler(consumer, producer, new NullLogger()).start();
  await consumer.deliver([event]);
  assert.equal(producer.sent.length, 1);
  return producer.sent[0];
}

describe('PaymentsEventHandler — the stream an inbound packet pays into', () => {
  it('goes with a received payment to its validation', async () => {
    const cmd = await commandFor(
      new ILPPaymentReceivedEvent({
        peerId: 'peer-1',
        packetId: 'packet-1',
        paymentIntentId: 'intent-1',
        paymentId: 'payment-1',
        sourceAmount: '100',
        requestId: 'req-1',
        expiresAt: new Date().toISOString(),
        streamRef: 'connection-a:1'
      })
    );

    assert.equal(cmd.msgName, ValidateInboundPaymentCmd.name);
    assert.equal(
      (cmd as ValidateInboundPaymentCmd).payload.streamRef,
      'connection-a:1'
    );
  });

  it('goes with a probe to its calculation', async () => {
    const cmd = await commandFor(
      new ILPQuoteRequestReceivedEvent({
        peerId: 'peer-1',
        packetId: 'packet-1',
        paymentIntentId: 'intent-1',
        incomingAmount: '100',
        expiresAt: new Date().toISOString(),
        streamRef: 'connection-a:1'
      })
    );

    assert.equal(cmd.msgName, CalculateRemoteQuoteCmd.name);
    assert.equal(
      (cmd as CalculateRemoteQuoteCmd).payload.streamRef,
      'connection-a:1'
    );
  });
});
