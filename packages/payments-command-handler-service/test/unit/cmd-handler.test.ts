'use strict';

import assert from 'node:assert';
import { test } from 'node:test';
import {
  ConsoleLogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import {
  AcceptInboundPaymentCmd,
  FailInboundPaymentCmd,
  FinalizeInboundPaymentCmd,
  MarkInboundPaymentFulfilledCmd,
  PaymentIntentAggregate,
  ValidateInboundPaymentCmd
} from 'payments-domain-lib';
import { PaymentsCommandHandler } from '../../src/cmd-handler';

// A command missing from the handler's list is only logged, and the inbound
// payment then stays where it is, with its amount reserved.
test('hands every inbound payment command to the aggregate', async () => {
  const ids = { inboundPaymentId: 'inbound-1', paymentIntentId: 'intent-1' };
  const commands = [
    new ValidateInboundPaymentCmd(
      {
        id: 'inbound-1',
        paymentIntentId: 'intent-1',
        packetId: 'packet-1',
        peerId: 'peer-1',
        sourceAmount: '100',
        ledgerTransferId: 'transfer-1'
      },
      'req-1'
    ),
    new AcceptInboundPaymentCmd(ids, 'req-1'),
    new MarkInboundPaymentFulfilledCmd(ids, 'req-1'),
    new FailInboundPaymentCmd(
      { ...ids, failedStep: 'FULFILL', reason: 'no' },
      'req-1'
    ),
    new FinalizeInboundPaymentCmd(ids, 'req-1')
  ];
  let deliver: (messages: IMessage[]) => Promise<void> = async () => {};
  const consumer = {
    setTopics: () => {},
    setBatchCallbackFn: (cb: typeof deliver) => {
      deliver = cb;
    },
    connect: async () => {},
    startAndWaitForRebalance: async () => {}
  } as unknown as IMessageConsumer;
  const handled: IMessage[] = [];
  const aggregate = {
    handleBatch: async (messages: IMessage[]) => {
      handled.push(...messages);
      return { events: [] };
    },
    flush: async () => {}
  } as unknown as PaymentIntentAggregate;
  const handler = new PaymentsCommandHandler(
    consumer,
    {} as IMessageProducer,
    aggregate,
    new ConsoleLogger()
  );
  await handler.start();

  await deliver(commands);

  assert.deepEqual(
    handled.map((m) => m.msgName),
    commands.map((m) => m.msgName)
  );
});
