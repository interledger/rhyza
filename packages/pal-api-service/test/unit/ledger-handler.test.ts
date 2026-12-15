import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ServerUnaryCall } from '@grpc/grpc-js';
import {
  IMessageProducer,
  ITelemetryService,
  NullLogger
} from 'common-types-lib';
import { ILedgerReadSideRepository } from 'pal-domain-lib';
import {
  ILedgerAccountDto,
  PbGetLedgerAccountTotalsRequest,
  PbGetLedgerAccountTotalsResponse
} from 'pal-public-types-lib';
import { LedgerGrpcHandler } from '../../src/grpc/handlers/ledger-handler';
import { PendingResponseRegistry } from '../../src/grpc/registries/pending-response-registry';

const LEDGER_SCALE = 20;

function account(
  id: string,
  type: ILedgerAccountDto['type'],
  debitedAmount: string,
  creditedAmount: string
): ILedgerAccountDto {
  return {
    id,
    type,
    name: id,
    assetCode: 'USD',
    assetDisplayScale: 2,
    debitedAmount,
    creditedAmount
  };
}

async function getTotals(
  accounts: ILedgerAccountDto[],
  packets: Record<string, { packetsIn: string; packetsOut: string }> = {}
) {
  // Only the read side's reads are faked; like the real one, it answers for
  // exactly the ids it is asked about.
  const readSide = {
    fetchLedgers: async (ids: string[]) =>
      ids.map((id) => ({ id, version: '1', assetScale: LEDGER_SCALE })),
    fetchLedgerAccounts: async (ids: string[]) =>
      accounts.filter((a) => ids.includes(a.id)),
    fetchPacketTotals: async (ids: string[]) => {
      for (const id of ids) {
        const type = accounts.find((a) => a.id === id)?.type;
        assert.match(String(type), /CLEARING/);
      }
      return ids.map((accountId) => ({
        accountId,
        ...(packets[accountId] ?? { packetsIn: '0', packetsOut: '0' })
      }));
    }
  } as unknown as ILedgerReadSideRepository;

  const handler = new LedgerGrpcHandler(
    readSide,
    {} as PendingResponseRegistry,
    {} as IMessageProducer,
    new NullLogger(),
    {} as ITelemetryService
  );
  const request = new PbGetLedgerAccountTotalsRequest().setAccountIdsList(
    accounts.map((a) => a.id)
  );
  const answer = await handler.handleGetLedgerAccountTotalsRequest({
    request
  } as ServerUnaryCall<
    PbGetLedgerAccountTotalsRequest,
    PbGetLedgerAccountTotalsResponse
  >);
  assert.ok(answer?.resp);
  return answer.resp.toObject().totalsList;
}

test('account totals keep amounts below the display scale, and the sign', async () => {
  // a tenth of a cent in, 1.5 tenths out
  const totals = await getTotals(
    [
      account(
        'clearing',
        'PEER_CLEARING_ACCOUNT',
        '150000000000000000',
        '100000000000000000'
      )
    ],
    {
      clearing: {
        packetsIn: '100000000000000000',
        packetsOut: '150000000000000000'
      }
    }
  );

  assert.deepEqual(totals, [
    {
      accountId: 'clearing',
      type: 'PEER_CLEARING_ACCOUNT',
      assetCode: 'USD',
      amountScale: LEDGER_SCALE,
      balance: '-50000000000000000',
      packetsIn: '100000000000000000',
      packetsOut: '150000000000000000'
    }
  ]);
});

test('packets never move the liquidity and suspense accounts', async () => {
  const totals = await getTotals([
    account('liquidity', 'ASE_LIQUIDITY_ACCOUNT', '0', '500'),
    account('suspense', 'SUSPENSE_ACCOUNT', '20', '30')
  ]);

  assert.deepEqual(
    totals.map((t) => [t.accountId, t.balance, t.packetsIn, t.packetsOut]),
    [
      ['liquidity', '500', '0', '0'],
      ['suspense', '10', '0', '0']
    ]
  );
});
