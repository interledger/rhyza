import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as grpc from '@grpc/grpc-js';
import { PalGrpcService } from 'pal-public-types-lib';
import { PalClient, PalClientUnknownError } from '../../src';

test('fails a call that is not answered within callTimeoutMs', async (context) => {
  const server = new grpc.Server();
  const neverAnswer = () => {};
  server.addService(
    PalGrpcService,
    Object.fromEntries(
      Object.keys(PalGrpcService).map((method) => [method, neverAnswer])
    )
  );
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, boundPort) => (error ? reject(error) : resolve(boundPort))
    )
  );
  const client = new PalClient(`127.0.0.1:${port}`, undefined, 100);
  context.after(async () => {
    await client.disconnect();
    server.forceShutdown();
  });
  await client.init();

  await assert.rejects(
    client.getWalletAddressPasskeys('wallet-1'),
    (error: Error) =>
      error instanceof PalClientUnknownError && /deadline/i.test(error.message)
  );
});
