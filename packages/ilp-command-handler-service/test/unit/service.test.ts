'use strict';

import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { afterEach, mock, test } from 'node:test';
import {
  ConsoleLogger,
  IMessageConsumer,
  IMessageProducer
} from 'common-types-lib';
import { KafkaBuilder } from 'implementations-lib';
import { IlpCommandHandlerService } from '../../src/service';

const producer: IMessageProducer = {
  send: async () => [],
  sendWithoutAcks: async () => {},
  connect: async () => {},
  disconnect: async () => {},
  destroy: async () => {}
};

const consumer: IMessageConsumer = {
  setTopics: () => {},
  setBatchCallbackFn: () => {},
  setCallbackFn: () => {},
  setFilteringFn: () => {},
  setOnRebalanceFn: () => {},
  setBatchSize: () => {},
  connect: async () => {},
  disconnect: async () => {},
  start: async () => {},
  startAndWaitForRebalance: async () => {},
  stop: async () => {},
  destroy: async () => {}
};

afterEach(() => mock.restoreAll());

// Kafka delivers the whole batch again when one command fails. Most ILP
// commands are not safe to run twice, so each is a batch of its own.
test('takes commands from Kafka one at a time', async () => {
  process.env['STREAM_SERVER_SECRET'] ??= randomBytes(32).toString('base64');
  const buildConsumer = mock.method(
    KafkaBuilder.prototype,
    'buildConsumer',
    () => consumer
  );

  await IlpCommandHandlerService.start({
    logger: new ConsoleLogger(),
    producer,
    seedPeers: []
  });
  await IlpCommandHandlerService.stop();

  assert.deepEqual(
    buildConsumer.mock.calls.map((call) => call.arguments[0]?.batchSize),
    [1]
  );
});
