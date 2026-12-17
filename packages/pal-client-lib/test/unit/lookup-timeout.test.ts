import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as grpc from '@grpc/grpc-js';
import { PalGrpcService } from 'pal-public-types-lib';
import { PalClient } from '../../src';

let server: grpc.Server;
let client: PalClient;

before(async () => {
  const neverAnswers = () => undefined;
  server = new grpc.Server();
  server.addService(PalGrpcService, {
    getPeer: neverAnswers,
    getPeerForIlpDestination: neverAnswers,
    getFxRate: neverAnswers
  } as unknown as grpc.UntypedServiceImplementation);
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, bound) => (error ? reject(error) : resolve(bound))
    )
  );
  client = new PalClient(`127.0.0.1:${port}`, 5_000, 100);
  await client.init();
});

after(async () => {
  await client?.disconnect();
  server?.forceShutdown();
});

for (const [name, lookup] of [
  ['getPeer', () => client.getPeer('peer-1')],
  [
    'getPeerForIlpDestination',
    () => client.getPeerForIlpDestination('test.peer.token')
  ],
  [
    'getFxRate',
    () => client.getFxRate({ peerId: 'peer-1', sourceAssetCode: 'USD' })
  ]
] as const) {
  test(
    `${name} fails when PAL doesn't answer in time`,
    { timeout: 3_000 },
    async () => {
      await assert.rejects(lookup(), /DEADLINE_EXCEEDED/);
    }
  );
}
