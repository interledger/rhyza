import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ConsoleLogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IMessageProducerAcks
} from 'common-types-lib';
import { RejectTransferCmd } from 'pal-domain-lib';
import { RemotePaymentSendRejectedEvent } from 'payments-public-types-lib';
import { IntegrationEventHandler } from '../../src/handlers/integration-event-handler';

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

async function releaseFor(sentAmount: string | undefined) {
  const consumer = new MockConsumer();
  const producer = new MockProducer();
  await new IntegrationEventHandler(
    consumer,
    producer,
    new ConsoleLogger()
  ).init();
  await consumer.deliver([
    new RemotePaymentSendRejectedEvent(
      {
        paymentIntentId: 'intent-1',
        paymentId: 'pay-1',
        ledgerTransferId: 'xfer-1',
        reason: 'REJECTED',
        destinationIlpAddress: 'test.das.node.token',
        peerId: 'peer-1',
        requestId: 'req-1',
        debitAmount: '50',
        sentAmount,
        assetCode: 'USD',
        assetScale: 9
      },
      'req-1'
    )
  ]);
  assert.equal(producer.sent.length, 1);
  assert.equal(producer.sent[0].msgName, RejectTransferCmd.name);
  return (producer.sent[0] as RejectTransferCmd).payload;
}

// RZB-2: a payment that sent part of its amount before a packet failed keeps
// that part with the peer, and the ledger releases the rest.
describe('the ledger release of a rejected payment', () => {
  it('keeps what was sent', async () => {
    const payload = await releaseFor('20');
    assert.equal(payload.transferId, 'xfer-1');
    assert.equal(payload.keptAmount, '20');
    assert.equal(payload.keptAmountScale, 9);
  });

  for (const sentAmount of ['0', undefined]) {
    it(`releases all of it when the payment sent ${sentAmount ?? 'nothing it reported'}`, async () => {
      const payload = await releaseFor(sentAmount);
      assert.equal(payload.keptAmount, undefined);
      assert.equal(payload.keptAmountScale, undefined);
    });
  }
});
