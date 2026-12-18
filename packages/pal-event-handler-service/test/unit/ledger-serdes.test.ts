import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { MessageDataFormats, NullLogger } from 'common-types-lib';
import { MessageSerializationFactory } from 'implementations-lib';
import {
  CheckBalanceAndReserveTransferCmd,
  CommitTransferCmd,
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  LEDGER_INTERNAL_ASSET_SCALE,
  Ledger,
  LedgerAccountsCreatedStateEvent,
  LedgerSnapshotEvent,
  LedgerStateEvent,
  LedgerTransactionRecordedStateEvent,
  LedgerTransferRefusedStateEvent,
  RejectTransferCmd,
  ReserveTransferCmd
} from 'pal-domain-lib';
import {
  LedgerAccountsCreatedStateEventSerde,
  LedgerSnapshotSerde,
  LedgerTransactionRecordedStateEventSerde,
  LedgerTransferRefusedStateEventSerde,
  RejectTransferCmdSerde
} from 'pal-implementations-lib';

const factory = MessageSerializationFactory.instance()
  .register(new LedgerSnapshotSerde())
  .register(new LedgerAccountsCreatedStateEventSerde())
  .register(new LedgerTransactionRecordedStateEventSerde())
  .register(new LedgerTransferRefusedStateEventSerde())
  .register(new RejectTransferCmdSerde());

async function ledgerWithPeer(): Promise<Ledger> {
  const ledger = Ledger.CreateNewLedger(
    'USD',
    LEDGER_INTERNAL_ASSET_SCALE,
    new NullLogger()
  );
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
  return ledger;
}

// JSON is what the services write; protobuf is registered beside it.
for (const format of [MessageDataFormats.JSON, MessageDataFormats.PROTOBUF]) {
  const roundTrip = <
    T extends LedgerStateEvent | LedgerSnapshotEvent | RejectTransferCmd
  >(
    msg: T
  ): T => {
    msg.msgDataFormat = format;
    return factory.deserialize(factory.serialize(msg)) as T;
  };

  test(`${format}: a snapshot keeps each account's peerId`, async () => {
    const snapshot = (await ledgerWithPeer()).executeSnapshot();
    const read = roundTrip(snapshot);

    assert.deepEqual(
      read.payload.accounts.map((a) => ({ peerId: undefined, ...a })),
      snapshot.payload.accounts
    );
  });

  test(`${format}: a snapshot keeps the settled transfers in order (RHY-293)`, async () => {
    const ledger = await ledgerWithPeer();
    const transfer = (transferId: string) => ({
      requestId: 'req-1',
      transferId,
      transferDirection: 'INCOMING' as const,
      paymentIntentId: 'intent-1',
      paymentId: 'pay-1'
    });
    for (const id of ['b', 'a']) {
      await ledger.processCommand(
        new ReserveTransferCmd('USD', {
          ...transfer(id),
          peerId: 'alice',
          amount: '100',
          amountScale: 2
        })
      );
    }
    await ledger.processCommand(new CommitTransferCmd('USD', transfer('b')));
    await ledger.processCommand(new RejectTransferCmd('USD', transfer('a')));

    const read = roundTrip(ledger.executeSnapshot());
    assert.deepEqual(read.payload.settledTransfers, [
      { transferId: 'b', outcome: 'COMMITTED' },
      { transferId: 'a', outcome: 'RELEASED' }
    ]);
  });

  test(`${format}: a refusal survives events and snapshots, and refuses again (RHY-300)`, async () => {
    const ledger = await ledgerWithPeer();
    const refused = new CheckBalanceAndReserveTransferCmd('USD', {
      requestId: 'req-1',
      transferId: 'a',
      transferDirection: 'OUTGOING',
      paymentIntentId: 'intent-1',
      paymentId: 'pay-1',
      peerId: 'alice',
      amount: '100',
      amountScale: 2
    });
    ledger.clearUncommittedEvents();
    const before = ledger.executeSnapshot();
    await ledger.processCommand(refused);

    const [event] = ledger.uncommittedStateEvents;
    assert.equal(event.msgName, LedgerTransferRefusedStateEvent.name);
    const readEvent = roundTrip(event);
    assert.deepEqual(readEvent.payload, event.payload);

    const fromSnapshot = Ledger.GetUnloadedLedger('USD', new NullLogger());
    assert.ok(await fromSnapshot.load(roundTrip(ledger.executeSnapshot()), []));
    const fromEvents = Ledger.GetUnloadedLedger('USD', new NullLogger());
    assert.ok(await fromEvents.load(roundTrip(before), [readEvent]));

    for (const reloaded of [fromSnapshot, fromEvents]) {
      assert.deepEqual(reloaded.executeSnapshot().payload.settledTransfers, [
        { transferId: 'a', outcome: 'REFUSED' }
      ]);
      reloaded.clearUncommittedDomainEvents();
      await reloaded.processCommand(refused);
      assert.deepEqual(
        reloaded.uncommittedDomainEvents.map((e) => e.msgName),
        ['LedgerOutgoingTransferInsufficientFundsErrorEvent']
      );
    }
  });

  test(`${format}: a half-stored release survives events and snapshots (RHY-293)`, async () => {
    const ledger = await ledgerWithPeer();
    const transfer = {
      requestId: 'req-1',
      transferId: 'a',
      transferDirection: 'OUTGOING' as const,
      paymentIntentId: 'intent-1',
      paymentId: 'pay-1'
    };
    ledger.clearUncommittedEvents();
    const before = ledger.executeSnapshot();
    await ledger.processCommand(
      new ReserveTransferCmd('USD', {
        ...transfer,
        peerId: 'alice',
        amount: '100',
        amountScale: 2
      })
    );
    await ledger.processCommand(
      new RejectTransferCmd('USD', {
        ...transfer,
        keptAmount: '40',
        keptAmountScale: 2
      })
    );

    const entries =
      ledger.uncommittedStateEvents as LedgerTransactionRecordedStateEvent[];
    const read = entries.map((e) => roundTrip(e));
    assert.deepEqual(
      read.map((e) => !!e.payload.transaction.moreEntriesFollow),
      [false, true, false]
    );

    const half = Ledger.GetUnloadedLedger('USD', new NullLogger());
    await half.load(before, read.slice(0, 2));
    const snapshot = half.executeSnapshot();
    assert.equal(
      snapshot.payload.halfSettledTransfers?.[0].settlingAs,
      'RELEASED'
    );
    assert.deepEqual(
      roundTrip(snapshot).payload.halfSettledTransfers,
      snapshot.payload.halfSettledTransfers
    );
  });

  test(`${format}: an accounts-created event keeps each account's peerId`, async () => {
    const events = (await ledgerWithPeer()).uncommittedStateEvents.filter((e) =>
      LedgerStateEvent.isLedgerAccountsCreatedStateEvent(e)
    ) as LedgerAccountsCreatedStateEvent[];
    assert.equal(events.length, 2);

    for (const event of events) {
      const peerIds = event.payload.accounts.map((a) => a.peerId);
      const read = roundTrip(event);
      assert.deepEqual(
        read.payload.accounts.map((a) => a.peerId),
        peerIds
      );
    }
  });

  test(`${format}: a reject keeps the amount it keeps (RZB-2)`, () => {
    const reject = (extra = {}) =>
      new RejectTransferCmd('USD', {
        requestId: 'req-1',
        transferId: 'xfer-1',
        transferDirection: 'OUTGOING',
        paymentIntentId: 'intent-1',
        paymentId: 'pay-1',
        ...extra
      });

    const kept = roundTrip(reject({ keptAmount: '20', keptAmountScale: 9 }));
    assert.equal(kept.payload.keptAmount, '20');
    assert.equal(kept.payload.keptAmountScale, 9);
    assert.equal(kept.payload.transferId, 'xfer-1');

    const plain = roundTrip(reject());
    assert.equal(plain.payload.keptAmount, undefined);
    assert.equal(plain.payload.keptAmountScale, undefined);
  });
}
