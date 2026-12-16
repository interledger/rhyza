import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IMessageProducerAcks,
  NullLogger
} from 'common-types-lib';
import { ILPPaymentFailedEvent, ILPQuoteReceivedEvent } from 'ilp-domain-lib';
import {
  CompleteRemoteQuoteCmd,
  RejectRemotePaymentCmd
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

// RZB-2: after an F08 the answered probe is smaller than the first, and the
// quote's rate is what arrived for what that probe sent.
describe('PaymentsEventHandler — a remote quote answered', () => {
  for (const [name, sourceAmount] of [
    ['with the amount of the probe answered', '10'],
    ['without one, from an older ILP service', undefined]
  ] as const) {
    it(`completes the quote ${name}`, async () => {
      const cmd = await commandFor(
        new ILPQuoteReceivedEvent(
          {
            peerId: 'peer-1',
            paymentIntentId: 'intent-1',
            quoteId: 'quote-1',
            destinationAmount: '9',
            sourceAmount
          },
          'req-1'
        )
      );

      assert.equal(cmd.msgName, CompleteRemoteQuoteCmd.name);
      const { payload } = cmd as CompleteRemoteQuoteCmd;
      assert.equal(payload.quoteId, 'quote-1');
      assert.equal(payload.receiveAmountValue, '9');
      assert.equal(payload.probeSourceAmount, sourceAmount);
      assert.equal(cmd.requestId, 'req-1');
    });
  }
});

// RZB-2: what a payment's packets sent before one failed goes with the
// failure, so the payment keeps it.
describe('PaymentsEventHandler — a remote payment that failed', () => {
  for (const sentAmount of ['20', undefined]) {
    it(`rejects the payment with ${sentAmount ?? 'no'} sent amount`, async () => {
      const cmd = await commandFor(
        new ILPPaymentFailedEvent(
          {
            peerId: 'peer-1',
            paymentIntentId: 'intent-1',
            paymentId: 'pay-1',
            failedAt: new Date().toISOString(),
            reason: 'REJECTED',
            rejectCode: 'F02',
            sentAmount
          },
          'req-1'
        )
      );
      assert.equal(cmd.msgName, RejectRemotePaymentCmd.name);
      const { payload } = cmd as RejectRemotePaymentCmd;
      assert.equal(payload.paymentId, 'pay-1');
      assert.equal(payload.rejectCode, 'F02');
      assert.equal(payload.sentAmount, sentAmount);
    });
  }
});
