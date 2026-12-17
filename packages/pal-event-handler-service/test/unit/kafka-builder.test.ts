import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KafkaBuilder } from 'implementations-lib';

const builder = () =>
  new KafkaBuilder()
    .withBrokerList('127.0.0.1:1')
    .withSerializerFactory({} as never);

test('KafkaBuilder - an idempotent producer needs acknowledgements', () => {
  assert.throws(
    () =>
      builder().buildProducer({ idempotent: true, skipAcknowledgements: true }),
    /idempotent.*skipAcknowledgements/
  );
  assert.ok(builder().buildProducer({ idempotent: true }));
  assert.ok(builder().buildProducer({ skipAcknowledgements: true }));
});
