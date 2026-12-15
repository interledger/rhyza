import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as grpc from '@grpc/grpc-js';
import {
  PalGrpcService,
  PbGetLedgerAccountTotalsRequest,
  PbGetLedgerAccountTotalsResponse,
  PbLedgerAccountTotals
} from 'pal-public-types-lib';
import { PalClient } from '../../src';

let server: grpc.Server;
let client: PalClient;

before(async () => {
  server = new grpc.Server();
  server.addService(PalGrpcService, {
    getLedgerAccountTotals: (
      call: grpc.ServerUnaryCall<
        PbGetLedgerAccountTotalsRequest,
        PbGetLedgerAccountTotalsResponse
      >,
      callback: grpc.sendUnaryData<PbGetLedgerAccountTotalsResponse>
    ) => {
      callback(
        null,
        new PbGetLedgerAccountTotalsResponse().setTotalsList(
          call.request
            .getAccountIdsList()
            .map((id) =>
              new PbLedgerAccountTotals()
                .setAccountId(id)
                .setType('PEER_CLEARING_ACCOUNT')
                .setAssetCode('USD')
                .setAmountScale(20)
                .setBalance('-5')
                .setPacketsIn('10')
                .setPacketsOut('15')
            )
        )
      );
    }
  } as unknown as grpc.UntypedServiceImplementation);
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, bound) => (error ? reject(error) : resolve(bound))
    )
  );
  client = new PalClient(`127.0.0.1:${port}`);
  await client.init();
});

after(async () => {
  await client?.disconnect();
  server?.forceShutdown();
});

test('getLedgerAccountTotals returns every figure of the accounts asked for', async () => {
  assert.deepEqual(await client.getLedgerAccountTotals(['acc-1']), [
    {
      accountId: 'acc-1',
      type: 'PEER_CLEARING_ACCOUNT',
      assetCode: 'USD',
      amountScale: 20,
      balance: '-5',
      packetsIn: '10',
      packetsOut: '15'
    }
  ]);
});
