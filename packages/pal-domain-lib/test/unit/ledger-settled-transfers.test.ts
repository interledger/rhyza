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
  MAX_SETTLED_TRANSFERS,
  RejectTransferCmd,
  ReserveTransferCmd
} from '../../src';

// Kafka can deliver a command again after its transfer was committed or
// released (RHY-293).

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
const deposit = {
  requestId: 'deposit',
  peerId: 'alice',
  assetCode: 'USD',
  amount: '1000000',
  amountScale: 2
};
const amount = { amount: '1000', amountScale: 2, peerId: 'alice' };

const reserve = (direction: Direction, id = 'a') =>
  new ReserveTransferCmd('USD', { ...transfer(direction, id), ...amount });
const checkAndReserve = (direction: Direction, id = 'a') =>
  new CheckBalanceAndReserveTransferCmd('USD', {
    ...transfer(direction, id),
    ...amount
  });
const commit = (direction: Direction, id = 'a') =>
  new CommitTransferCmd('USD', transfer(direction, id));
const release = (direction: Direction, id = 'a', kept = {}) =>
  new RejectTransferCmd('USD', { ...transfer(direction, id), ...kept });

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
    }),
    new DepositToAseCmd(deposit),
    new DepositToPeerCmd(deposit)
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

async function reloadFromSnapshot(ledger: Ledger): Promise<Ledger> {
  const reloaded = Ledger.GetUnloadedLedger('USD', logger);
  // through JSON, as it is stored
  const snapshot = ledger.executeSnapshot();
  snapshot.payload = JSON.parse(JSON.stringify(snapshot.payload));
  assert.ok(await reloaded.load(snapshot, []));
  return reloaded;
}

async function reloadFromEvents(
  ledger: Ledger,
  snapshot: ReturnType<Ledger['executeSnapshot']>
): Promise<Ledger> {
  const reloaded = Ledger.GetUnloadedLedger('USD', logger);
  assert.ok(await reloaded.load(snapshot, [...ledger.uncommittedStateEvents]));
  return reloaded;
}

const RESTARTS = ['no restart', 'a restart from a snapshot', 'from events'];

async function settledLedger(
  cmds: LedgerCommand[],
  restart: string
): Promise<Ledger> {
  const ledger = await newLedger();
  ledger.clearUncommittedEvents();
  const before = ledger.executeSnapshot();
  await run(ledger, cmds);
  if (restart === RESTARTS[1]) return reloadFromSnapshot(ledger);
  if (restart === RESTARTS[2]) return reloadFromEvents(ledger, before);
  return ledger;
}

for (const restart of RESTARTS) {
  for (const direction of ['INCOMING', 'OUTGOING'] as const) {
    const side = direction === 'INCOMING' ? 'Incoming' : 'Outgoing';

    for (const [outcome, settle, event] of [
      ['committed', commit, `Ledger${side}TransferCommittedEvent`],
      ['released', release, `Ledger${side}TransferRejectedEvent`]
    ] as const) {
      const title = `${direction}, ${outcome}, ${restart}`;

      test(`PAL Ledger - a settled transfer isn't settled again, but is confirmed again: ${title}`, async () => {
        const ledger = await settledLedger(
          [reserve(direction), settle(direction)],
          restart
        );
        const before = accountsOf(ledger);

        const [again, ...rest] = await run(ledger, [settle(direction)]);

        assert.equal(again.msgName, event);
        assert.deepEqual(again.payload, {
          requestId: 'req-a',
          transferId: 'a',
          paymentIntentId: 'intent-1',
          paymentId: 'payment-a'
        });
        assert.deepEqual(rest, []);
        assert.deepEqual(accountsOf(ledger), before);
      });

      for (const again of [reserve, checkAndReserve]) {
        test(`PAL Ledger - a settled transfer isn't reserved again by ${again(direction).msgName}: ${title}`, async () => {
          const ledger = await settledLedger(
            [again(direction), settle(direction)],
            restart
          );
          const before = accountsOf(ledger);

          // The payment has moved on, so nobody waits for the reservation.
          assert.deepEqual(await run(ledger, [again(direction)]), []);
          assert.deepEqual(accountsOf(ledger), before);

          // and the replay of the whole transfer moves nothing either
          await run(ledger, [again(direction), settle(direction)]);
          assert.deepEqual(accountsOf(ledger), before);
        });
      }
    }

    test(`PAL Ledger - a settled transfer can't be settled the other way: ${direction}, ${restart}`, async () => {
      const ledger = await settledLedger(
        [
          reserve(direction, 'a'),
          reserve(direction, 'b'),
          commit(direction, 'a'),
          release(direction, 'b')
        ],
        restart
      );
      const before = accountsOf(ledger);

      const events = await run(ledger, [
        release(direction, 'a'),
        commit(direction, 'b')
      ]);

      assert.deepEqual(names(events), [
        `Ledger${side}TransferRejectFailedEvent`,
        `Ledger${side}TransferCommitFailedEvent`
      ]);
      for (const event of events) {
        assert.equal(
          (event.payload as { notFound?: string }).notFound,
          'PENDING'
        );
      }
      assert.deepEqual(accountsOf(ledger), before);
    });
  }

  test(`PAL Ledger - what a release kept isn't kept twice: ${restart}`, async () => {
    const part = { keptAmount: '400', keptAmountScale: 2 };
    const ledger = await settledLedger(
      [reserve('OUTGOING'), release('OUTGOING', 'a', part)],
      restart
    );
    const before = accountsOf(ledger);

    assert.deepEqual(
      names(await run(ledger, [release('OUTGOING', 'a', part)])),
      ['LedgerOutgoingTransferRejectedEvent']
    );
    assert.deepEqual(accountsOf(ledger), before);
  });
}

test('PAL Ledger - a check-and-reserve that comes again while it is held reserves once and is confirmed twice', async () => {
  const ledger = await newLedger();
  const first = await run(ledger, [checkAndReserve('OUTGOING')]);
  const before = accountsOf(ledger);

  const again = await run(ledger, [checkAndReserve('OUTGOING')]);

  assert.deepEqual(names(again), ['LedgerOutgoingTransferReservedEvent']);
  assert.deepEqual(again[0].payload, first[0].payload);
  assert.deepEqual(accountsOf(ledger), before);
});

// A commit, and a release that keeps a part, are stored as two entries. The
// service can stop when only the first of them, or the reservation and the
// first, were stored.
const KEPT = { keptAmount: '400', keptAmountScale: 2 };

async function halfStored(
  direction: Direction,
  settle: LedgerCommand,
  writtenBefore293 = false
): Promise<{ half: Ledger; whole: Ledger }> {
  const whole = await newLedger();
  whole.clearUncommittedEvents();
  const before = whole.executeSnapshot();
  await run(whole, [reserve(direction), settle]);
  assert.equal(whole.uncommittedStateEvents.length, 3);
  const events = JSON.parse(
    JSON.stringify(whole.uncommittedStateEvents.slice(0, 2))
  );
  if (writtenBefore293) {
    for (const e of events) delete e.payload.transaction.moreEntriesFollow;
  }
  const half = Ledger.GetUnloadedLedger('USD', logger);
  await half.load(before, events);
  return { half, whole };
}

const balances = (ledger: Ledger) =>
  accountsOf(ledger).map((a) => [a.id, a.creditedAmount - a.debitedAmount]);

for (const [what, direction, settle, other, event] of [
  [
    'incoming commit',
    'INCOMING',
    commit('INCOMING'),
    release('INCOMING'),
    'LedgerIncomingTransferCommittedEvent'
  ],
  [
    'outgoing commit',
    'OUTGOING',
    commit('OUTGOING'),
    release('OUTGOING', 'a', KEPT),
    'LedgerOutgoingTransferCommittedEvent'
  ],
  [
    'release that keeps a part',
    'OUTGOING',
    release('OUTGOING', 'a', KEPT),
    commit('OUTGOING'),
    'LedgerOutgoingTransferRejectedEvent'
  ]
] as const) {
  for (const snapshotBetween of [false, true]) {
    const title = `${what}${snapshotBetween ? ', with a snapshot in between' : ''}`;

    for (const again of [[settle], [reserve(direction), settle]]) {
      test(`PAL Ledger - a half-stored ${title} is finished when ${again.map((c) => c.msgName).join(' and ')} come again`, async () => {
        const { half, whole } = await halfStored(direction, settle);
        const ledger = snapshotBetween ? await reloadFromSnapshot(half) : half;

        const events = await run(ledger, [...again]);

        assert.equal(events.at(-1)?.msgName, event);
        assert.deepEqual(balances(ledger), balances(whole));
        // and then it is settled, like any other
        await run(ledger, [...again]);
        assert.deepEqual(balances(ledger), balances(whole));
        const { pendingTransfers } = ledger.executeSnapshot().payload;
        assert.deepEqual(pendingTransfers, []);
      });
    }

    test(`PAL Ledger - a half-stored ${title} can't be finished the other way`, async () => {
      const { half } = await halfStored(direction, settle);
      const ledger = snapshotBetween ? await reloadFromSnapshot(half) : half;
      const before = balances(ledger);

      const [failure] = await run(ledger, [other]);

      assert.match(failure.msgName, /(Commit|Reject)FailedEvent$/);
      assert.deepEqual(balances(ledger), before);
    });
  }
}

test('PAL Ledger - a half-stored release is not finished without its kept amount', async () => {
  const { half } = await halfStored('OUTGOING', release('OUTGOING', 'a', KEPT));
  const before = balances(half);

  const [failure] = await run(half, [release('OUTGOING')]);

  assert.equal(failure.msgName, 'LedgerOutgoingTransferRejectFailedEvent');
  assert.deepEqual(balances(half), before);
});

test('PAL Ledger - a half-stored transfer is not reserved again, or said to be', async () => {
  const { half } = await halfStored('OUTGOING', commit('OUTGOING'));
  const before = balances(half);
  // Its commit was sent, so its payment already knew it was reserved.
  assert.deepEqual(await run(half, [reserve('OUTGOING')]), []);
  assert.deepEqual(balances(half), before);
});

for (const direction of ['INCOMING', 'OUTGOING'] as const) {
  for (const make of [reserve, checkAndReserve]) {
    for (const [what, different] of [
      ['amount', { amount: '1001' }],
      ['peer', { peerId: 'bob' }]
    ] as const) {
      const first = make(direction);
      test(`PAL Ledger - another ${what} under the id of a held transfer is refused: ${direction} ${first.msgName}`, async () => {
        const ledger = await newLedger();
        await run(ledger, [first]);
        const before = balances(ledger);
        const other = make(direction);
        Object.assign(other.payload, different, { paymentId: 'other' });

        const [failure, ...rest] = await run(ledger, [other]);

        assert.match(failure.msgName, /ReserveFailedEvent$/);
        assert.equal(
          (failure.payload as { paymentId: string }).paymentId,
          'other'
        );
        assert.equal('notFound' in failure.payload, false);
        assert.deepEqual(rest, []);
        assert.deepEqual(balances(ledger), before);
      });
    }
  }

  test(`PAL Ledger - the same amount at another scale is a repeat: ${direction}`, async () => {
    const ledger = await newLedger();
    await run(ledger, [reserve(direction)]);
    const again = reserve(direction);
    Object.assign(again.payload, { amount: '10000', amountScale: 3 });
    const [event] = await run(ledger, [again]);
    assert.match(event.msgName, /TransferReservedEvent$/);
  });
}

// The version before RHY-293 doesn't know settlingAs. If it found the transfer
// among the pending ones, it would give the payer its amount back twice.
test('PAL Ledger - a half-stored transfer is not pending in a snapshot', async () => {
  const { half } = await halfStored('OUTGOING', commit('OUTGOING'));
  const { payload } = half.executeSnapshot();
  assert.deepEqual(payload.pendingTransfers, []);
  assert.deepEqual(
    payload.halfSettledTransfers?.map((t) => [t.transferId, t.settlingAs]),
    [['a', 'COMMITTED']]
  );
});

test('PAL Ledger - a commit half-stored before RHY-293 is finished too', async () => {
  const { half, whole } = await halfStored(
    'INCOMING',
    commit('INCOMING'),
    true
  );
  await run(half, [commit('INCOMING')]);
  assert.deepEqual(balances(half), balances(whole));
});

test('PAL Ledger - a snapshot from before settled transfers were kept still loads', async () => {
  const ledger = await newLedger();
  const snapshot = ledger.executeSnapshot();
  delete snapshot.payload.settledTransfers;

  const reloaded = Ledger.GetUnloadedLedger('USD', logger);
  assert.ok(await reloaded.load(snapshot, []));

  await run(reloaded, [reserve('INCOMING'), commit('INCOMING')]);
  assert.deepEqual(reloaded.executeSnapshot().payload.settledTransfers, [
    { transferId: 'a', outcome: 'COMMITTED' }
  ]);
});

test('PAL Ledger - only the last settled transfers are kept', async () => {
  const ledger = await newLedger();
  for (let i = 0; i <= MAX_SETTLED_TRANSFERS; i++) {
    await run(ledger, [
      reserve('INCOMING', `t${i}`),
      commit('INCOMING', `t${i}`)
    ]);
    ledger.clearUncommittedEvents();
  }

  for (const l of [ledger, await reloadFromSnapshot(ledger)]) {
    const kept = l.executeSnapshot().payload.settledTransfers ?? [];
    assert.equal(kept.length, MAX_SETTLED_TRANSFERS);
    // oldest first
    assert.deepEqual(
      kept.map((t) => t.transferId),
      kept.map((_, i) => `t${i + 1}`)
    );
    // the first is forgotten, the last isn't
    const [forgotten] = await run(l, [commit('INCOMING', 't0')]);
    assert.equal(forgotten.msgName, 'LedgerIncomingTransferCommitFailedEvent');
    const [known] = await run(l, [
      commit('INCOMING', `t${MAX_SETTLED_TRANSFERS}`)
    ]);
    assert.equal(known.msgName, 'LedgerIncomingTransferCommittedEvent');
  }
});
