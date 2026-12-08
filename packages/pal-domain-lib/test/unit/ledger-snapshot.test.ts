import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';

import { LEDGER_INTERNAL_ASSET_SCALE, Ledger } from '../../src';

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
