import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IMessage, IRawMessageSerializerFactory } from 'common-types-lib';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { KafkaFetcher } from '../../src/kafka/kafka-fetcher';

const COUNT = 200;

// A topic with COUNT messages for the key 'USD', each followed by one for 'EUR'.
const messages = Array.from({ length: COUNT * 2 }, (_, i) => ({
  key: Buffer.from(i % 2 ? 'EUR' : 'USD'),
  value: Buffer.from(String(i)),
  offset: String(i),
  timestamp: '0'
}));

const fakeKafka = {
  admin: () => ({
    connect: async () => {},
    fetchTopicOffsets: async () => [
      { partition: 0, low: '0', high: `${COUNT * 2}`, offset: `${COUNT * 2}` }
    ]
  }),
  consumer: () => ({
    connect: async () => {},
    subscribe: async () => {},
    disconnect: async () => {},
    run: ({ eachBatch }: { eachBatch: (p: unknown) => Promise<void> }) =>
      eachBatch({ batch: { topic: 'snapshots', partition: 0, messages } })
  })
} as unknown as KafkaJS.Kafka;

const serializer = {
  deserialize: (raw: { key: string; offset: number }) =>
    ({ msgKey: raw.key, msgOffset: raw.offset }) as unknown as IMessage
} as unknown as IRawMessageSerializerFactory;

test('KafkaFetcher - fetchAll returns every message of the key, in order', async () => {
  const all = await new KafkaFetcher(fakeKafka, serializer, null).fetchAll(
    'USD',
    'snapshots'
  );
  assert.deepEqual(
    all.map((m) => m.msgOffset),
    Array.from({ length: COUNT }, (_, i) => i * 2)
  );
});

test('KafkaFetcher - fetchLast returns the last message of the key', async () => {
  const fetcher = new KafkaFetcher(fakeKafka, serializer, null);
  const last = await fetcher.fetchLast('USD', 'snapshots');
  assert.equal(last?.msgOffset, COUNT * 2 - 2);
  assert.equal(await fetcher.fetchLast('GBP', 'snapshots'), null);
});
