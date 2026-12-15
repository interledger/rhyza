import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';

import {
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  DepositToPeerCmd,
  LEDGER_INTERNAL_ASSET_SCALE,
  Ledger
} from '../../src';

test('PAL Ledger - a ledger loaded from a snapshot keeps its asset scale', async () => {
  const logger = new NullLogger();
  const ledger = Ledger.CreateNewLedger(
    'USD',
    LEDGER_INTERNAL_ASSET_SCALE,
    logger
  );
  const snapshot = ledger.executeSnapshot();

  const reloaded = Ledger.GetUnloadedLedger('USD', logger);
  assert.ok(await reloaded.load(snapshot, []));

  assert.equal(reloaded.assetScale, LEDGER_INTERNAL_ASSET_SCALE);
});

test('PAL Ledger - a ledger loads from a snapshot and events the snapshot already counts', async () => {
  const logger = new NullLogger();
  const ledger = Ledger.CreateNewLedger(
    'USD',
    LEDGER_INTERNAL_ASSET_SCALE,
    logger
  );
  const deposit = new DepositToPeerCmd({
    requestId: 'request',
    peerId: 'alice',
    assetCode: 'USD',
    amount: '1000',
    amountScale: 2
  });
  await ledger.processCommand(
    new CreateLedgerAccountForAssetCmd('USD', { id: 'asset', assetCode: 'USD' })
  );
  await ledger.processCommand(
    new CreateLedgerAccountsForPeerCmd('USD', {
      peerId: 'alice',
      assetCode: 'USD',
      peerLiquidityAccId: 'peerLiquidity',
      peerClearingAccId: 'peerClearing',
      aseLiquidityAccId: 'aseLiquidity',
      aseClearingAccId: 'aseClearing',
      suspenseAccId: 'suspense'
    })
  );
  await ledger.processCommand(deposit);
  const snapshot = ledger.executeSnapshot();
  await ledger.processCommand(deposit);
  const events = [...ledger.uncommittedStateEvents]; // v2 to v5
  assert.equal(snapshot.aggregateVersion, '4');

  const reloaded = Ledger.GetUnloadedLedger('USD', logger);
  assert.ok(await reloaded.load(snapshot, events));
  assert.equal(reloaded.version, 5n);
  assert.deepEqual(
    reloaded.getAccounts(['peerLiquidity', 'peerClearing']),
    ledger.getAccounts(['peerLiquidity', 'peerClearing'])
  );

  // a missing event is still an error, for both services
  await ledger.processCommand(deposit);
  const [v5, v6] = ledger.uncommittedStateEvents.slice(-2);
  for (const replayed of [false, true]) {
    await assert.rejects(
      Ledger.GetUnloadedLedger('USD', logger).load(snapshot, [v6], replayed),
      /version mismatch/i
    );
  }

  // so is an old event after a newer one
  await assert.rejects(
    Ledger.GetUnloadedLedger('USD', logger).load(snapshot, [v5, events[0], v6]),
    /version mismatch/i
  );
});
