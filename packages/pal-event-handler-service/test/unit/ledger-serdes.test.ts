import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { MessageDataFormats, NullLogger } from 'common-types-lib';
import { MessageSerializationFactory } from 'implementations-lib';
import {
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  LEDGER_INTERNAL_ASSET_SCALE,
  Ledger,
  LedgerAccountsCreatedStateEvent,
  LedgerSnapshotEvent,
  LedgerStateEvent
} from 'pal-domain-lib';
import {
  LedgerAccountsCreatedStateEventSerde,
  LedgerSnapshotSerde
} from 'pal-implementations-lib';

const factory = MessageSerializationFactory.instance()
  .register(new LedgerSnapshotSerde())
  .register(new LedgerAccountsCreatedStateEventSerde());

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
  const roundTrip = <T extends LedgerStateEvent | LedgerSnapshotEvent>(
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
}
