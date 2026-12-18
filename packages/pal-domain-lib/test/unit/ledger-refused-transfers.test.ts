import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';
import { LedgerDomainEvent } from 'pal-public-types-lib';

import {
  CheckBalanceAndReserveTransferCmd,
  CommitTransferCmd,
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  DepositToAseCmd,
  DepositToPeerCmd,
  LEDGER_INTERNAL_ASSET_SCALE,
  Ledger,
  LedgerCommand,
  LedgerTransferRefusedStateEvent,
  RejectTransferCmd,
  ReserveTransferCmd
} from '../../src';

// Kafka can deliver a check-and-reserve again after the ledger refused it for
// low liquidity, and after a deposit made the liquidity enough (RHY-300).

const logger = new NullLogger();
const ACCOUNT_IDS = [
  'aseLiquidity',
  'aseClearing',
  'peerLiquidity',
  'peerClearing',
  'suspense'
];

type Direction = 'INCOMING' | 'OUTGOING';

const transfer = (direction: Direction, transferId: string) => ({
  requestId: `req-${transferId}`,
  transferId,
  transferDirection: direction,
  paymentIntentId: 'intent-1',
  paymentId: `payment-${transferId}`
});
const amount = { amount: '1000', amountScale: 2, peerId: 'alice' };

const checkAndReserve = (direction: Direction, id = 'a') =>
  new CheckBalanceAndReserveTransferCmd('USD', {
    ...transfer(direction, id),
    ...amount
  });
const reserve = (direction: Direction, id = 'a') =>
  new ReserveTransferCmd('USD', { ...transfer(direction, id), ...amount });
const commit = (direction: Direction, id = 'a') =>
  new CommitTransferCmd('USD', transfer(direction, id));
const release = (direction: Direction, id = 'a') =>
  new RejectTransferCmd('USD', transfer(direction, id));

// Liquidity for the payer of a transfer in this direction: the ASE pays an
// outgoing one, the peer an incoming one.
const deposit = (direction: Direction) => {
  const payload = {
    requestId: 'deposit',
    peerId: 'alice',
    assetCode: 'USD',
    amount: '1000000',
    amountScale: 2
  };
  return direction === 'OUTGOING'
    ? new DepositToAseCmd(payload)
    : new DepositToPeerCmd(payload);
};

const insufficient = (direction: Direction) =>
  direction === 'OUTGOING'
    ? 'LedgerOutgoingTransferInsufficientFundsErrorEvent'
    : 'LedgerIncomingTransferInsufficientFundsErrorEvent';
const reserved = (direction: Direction) =>
  direction === 'OUTGOING'
    ? 'LedgerOutgoingTransferReservedEvent'
    : 'LedgerIncomingTransferReservedEvent';

// A ledger with its accounts, and no liquidity.
async function newLedger(): Promise<Ledger> {
  const ledger = Ledger.CreateNewLedger(
    'USD',
    LEDGER_INTERNAL_ASSET_SCALE,
    logger
  );
  await run(ledger, [
    new CreateLedgerAccountForAssetCmd('USD', {
      id: 'asset',
      assetCode: 'USD'
    }),
    new CreateLedgerAccountsForPeerCmd('USD', {
      peerId: 'alice',
      assetCode: 'USD',
      peerLiquidityAccId: 'peerLiquidity',
      peerClearingAccId: 'peerClearing',
      aseLiquidityAccId: 'aseLiquidity',
      aseClearingAccId: 'aseClearing',
      suspenseAccId: 'suspense'
    })
  ]);
  return ledger;
}

// Runs the commands, and returns the events they send to the other services.
async function run(
  ledger: Ledger,
  cmds: LedgerCommand[]
): Promise<LedgerDomainEvent[]> {
  ledger.clearUncommittedDomainEvents();
  for (const cmd of cmds) await ledger.processCommand(cmd);
  return [...ledger.uncommittedDomainEvents];
}

const names = (events: LedgerDomainEvent[]) => events.map((e) => e.msgName);
const accountsOf = (ledger: Ledger) =>
  ledger.getAccounts(ACCOUNT_IDS).map((a) => ({ ...a }));

const RESTARTS = ['no restart', 'a restart from a snapshot', 'from events'];

// Runs the commands, then restarts the ledger as asked.
async function ledgerAfter(
  cmds: LedgerCommand[],
  restart: string
): Promise<Ledger> {
  const ledger = await newLedger();
  ledger.clearUncommittedEvents();
  const before = ledger.executeSnapshot();
  await run(ledger, cmds);
  const reloaded = Ledger.GetUnloadedLedger('USD', logger);
  if (restart === RESTARTS[1]) {
    // through JSON, as it is stored
    const snapshot = ledger.executeSnapshot();
    snapshot.payload = JSON.parse(JSON.stringify(snapshot.payload));
    assert.ok(await reloaded.load(snapshot, []));
    return reloaded;
  }
  if (restart === RESTARTS[2]) {
    assert.ok(await reloaded.load(before, [...ledger.uncommittedStateEvents]));
    return reloaded;
  }
  return ledger;
}

for (const restart of RESTARTS) {
  for (const direction of ['OUTGOING', 'INCOMING'] as const) {
    const title = `${direction}, ${restart}`;

    test(`PAL Ledger - a refused check-and-reserve that comes again after a deposit holds nothing, and is refused again: ${title}`, async () => {
      const ledger = await ledgerAfter(
        [checkAndReserve(direction), deposit(direction)],
        restart
      );
      const accounts = accountsOf(ledger);
      ledger.clearUncommittedEvents();

      const events = await run(ledger, [checkAndReserve(direction)]);

      assert.deepEqual(names(events), [insufficient(direction)]);
      assert.equal(events[0].payload.transferId, 'a');
      assert.equal(events[0].payload.paymentId, 'payment-a');
      assert.equal(events[0].payload.paymentIntentId, 'intent-1');
      assert.equal(events[0].requestId, 'req-a');
      assert.deepEqual(accountsOf(ledger), accounts);
      assert.equal(ledger.uncommittedStateEvents.length, 0);
      assert.ok(ledger.verify());
    });

    test(`PAL Ledger - a refused transfer isn't reserved by ReserveTransferCmd either: ${title}`, async () => {
      const ledger = await ledgerAfter(
        [checkAndReserve(direction), deposit(direction)],
        restart
      );
      const accounts = accountsOf(ledger);

      const events = await run(ledger, [reserve(direction)]);

      assert.deepEqual(names(events), [insufficient(direction)]);
      assert.deepEqual(accountsOf(ledger), accounts);
    });

    test(`PAL Ledger - a refused transfer can't be committed or released, as nothing is held: ${title}`, async () => {
      const ledger = await ledgerAfter([checkAndReserve(direction)], restart);
      const accounts = accountsOf(ledger);

      for (const cmd of [commit(direction), release(direction)]) {
        const [event] = await run(ledger, [cmd]);
        assert.equal(event.payload.notFound, 'PENDING');
      }
      assert.deepEqual(accountsOf(ledger), accounts);
    });

    test(`PAL Ledger - a refusal doesn't stop another transfer once there is liquidity: ${title}`, async () => {
      const ledger = await ledgerAfter(
        [checkAndReserve(direction), deposit(direction)],
        restart
      );

      const events = await run(ledger, [checkAndReserve(direction, 'b')]);

      assert.deepEqual(names(events), [reserved(direction)]);
      const suspense = ledger.getAccounts(['suspense'])[0];
      assert.ok(suspense.creditedAmount > 0n);
    });
  }
}

test('PAL Ledger - a refusal is stored, and moves no money', async () => {
  const ledger = await newLedger();
  ledger.clearUncommittedEvents();
  const accounts = accountsOf(ledger);
  const version = ledger.version;

  await run(ledger, [checkAndReserve('OUTGOING')]);

  assert.deepEqual(
    ledger.uncommittedStateEvents.map((e) => e.msgName),
    [LedgerTransferRefusedStateEvent.name]
  );
  const [stored] = ledger.uncommittedStateEvents;
  assert.equal(stored.aggregateVersion, (version + 1n).toString());
  assert.deepEqual(
    { ...(stored as LedgerTransferRefusedStateEvent).payload, timestamp: 0 },
    {
      transferId: 'a',
      peerId: 'alice',
      amount: (
        1000n *
        10n ** BigInt(LEDGER_INTERNAL_ASSET_SCALE - 2)
      ).toString(),
      amountScale: LEDGER_INTERNAL_ASSET_SCALE,
      timestamp: 0
    }
  );
  assert.deepEqual(accountsOf(ledger), accounts);
  assert.equal(ledger.transactionsCount, 0n);
});

test('PAL Ledger - a refusal is in the snapshot with the settled transfers', async () => {
  const ledger = await newLedger();
  await run(ledger, [checkAndReserve('OUTGOING')]);

  assert.deepEqual(ledger.executeSnapshot().payload.settledTransfers, [
    { transferId: 'a', outcome: 'REFUSED' }
  ]);
});

test('PAL Ledger - a refusal is not stored again when it comes again', async () => {
  const ledger = await newLedger();
  await run(ledger, [checkAndReserve('OUTGOING')]);
  ledger.clearUncommittedEvents();
  const version = ledger.version;

  await run(ledger, [checkAndReserve('OUTGOING')]);

  assert.equal(ledger.uncommittedStateEvents.length, 0);
  assert.equal(ledger.version, version);
});
