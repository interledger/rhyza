'use strict';

import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Db, MongoClient } from 'mongodb';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { ConsoleLogger, NullLogger } from 'common-types-lib';
import {
  CommitTransferCmd,
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  DepositToAseCmd,
  DepositToPeerCmd,
  LEDGER_INTERNAL_ASSET_SCALE,
  Ledger,
  LedgerCommand,
  LedgerStateEvent,
  RejectTransferCmd,
  ReserveTransferCmd
} from 'pal-domain-lib';
import { MongoDbLedgerReadSideRepo } from '../../src/mongo/mongodb-ledger-readside-repo';

const MONGO_IMAGE = 'mongo:8';
const MONGO_PORT = 27017;
const ASSET = 'USD';
const SCALE = 9;

type Direction = 'OUTGOING' | 'INCOMING';

// The transactions come from the real ledger, so the totals are checked
// against what it books for a reservation, a commit and a reject.
class PeerLedger {
  readonly ledger = Ledger.CreateNewLedger(
    ASSET,
    LEDGER_INTERNAL_ASSET_SCALE,
    new NullLogger()
  );

  async open(peerId: string): Promise<void> {
    await this.ledger.processCommand(
      new CreateLedgerAccountsForPeerCmd(ASSET, {
        peerId,
        assetCode: ASSET,
        peerLiquidityAccId: `${peerId}-peer-liquidity`,
        peerClearingAccId: `${peerId}-peer-clearing`,
        aseLiquidityAccId: `${peerId}-ase-liquidity`,
        aseClearingAccId: `${peerId}-ase-clearing`,
        suspenseAccId: `${peerId}-suspense`
      })
    );
  }

  async run(...cmds: LedgerCommand[]): Promise<void> {
    for (const cmd of cmds) await this.ledger.processCommand(cmd);
  }

  async transfer(
    peerId: string,
    transferDirection: Direction,
    amount: string,
    outcome: 'COMMIT' | 'REJECT' | 'PENDING'
  ): Promise<void> {
    const ids = {
      requestId: crypto.randomUUID(),
      transferId: crypto.randomUUID(),
      paymentIntentId: 'intent-1',
      paymentId: 'payment-1',
      assetCode: ASSET,
      transferDirection
    };
    await this.run(
      new ReserveTransferCmd(ASSET, {
        ...ids,
        peerId,
        amount,
        amountScale: SCALE
      })
    );
    if (outcome === 'COMMIT') await this.run(new CommitTransferCmd(ASSET, ids));
    if (outcome === 'REJECT') await this.run(new RejectTransferCmd(ASSET, ids));
  }

  async project(repo: MongoDbLedgerReadSideRepo): Promise<void> {
    const transactions = this.ledger.uncommittedStateEvents
      .filter((e) => LedgerStateEvent.isLedgerTransactionRecordedStateEvent(e))
      .map((e) => e.payload.transaction);
    await repo.storeLedgerTransactions(transactions);
  }
}

// An amount at SCALE, as the ledger keeps it
function atLedgerScale(amount: string): string {
  return amount + '0'.repeat(LEDGER_INTERNAL_ASSET_SCALE - SCALE);
}

describe('MongoDbLedgerReadSideRepo.fetchPacketTotals', () => {
  let container: StartedTestContainer;
  let url: string;
  let client: MongoClient;
  let db: Db;
  let repo: MongoDbLedgerReadSideRepo;
  let peers: PeerLedger;

  const clearing = ['alice-peer-clearing', 'alice-ase-clearing'];

  before(async () => {
    try {
      container = await new GenericContainer(MONGO_IMAGE)
        .withExposedPorts(MONGO_PORT)
        .start();
    } catch (e) {
      throw new Error(
        `Could not start ${MONGO_IMAGE} via testcontainers. ` +
          `This integration test needs a running Docker daemon. ` +
          `Cause: ${(e as Error).message}`
      );
    }
    url = `mongodb://${container.getHost()}:${container.getMappedPort(MONGO_PORT)}`;
    client = new MongoClient(url);
    await client.connect();
    db = client.db('pal');

    repo = new MongoDbLedgerReadSideRepo(url, new ConsoleLogger());
    await repo.init();
  });

  beforeEach(async () => {
    await db.collection('ledgerTransactions').deleteMany({});
    peers = new PeerLedger();
    await peers.run(
      new CreateLedgerAccountForAssetCmd(ASSET, {
        id: 'asset',
        assetCode: ASSET
      })
    );
    await peers.open('alice');
  });

  after(async () => {
    const results = await Promise.allSettled([
      repo?.destroy(),
      client?.close(),
      container?.stop()
    ]);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure && failure.status === 'rejected') throw failure.reason;
  });

  test('counts a delivered packet once, into the payee and out of the payer', async () => {
    await peers.transfer('alice', 'OUTGOING', '700', 'COMMIT');
    await peers.transfer('alice', 'INCOMING', '30', 'COMMIT');
    await peers.project(repo);

    const totals = await repo.fetchPacketTotals(clearing);

    assert.deepEqual(totals, [
      {
        accountId: 'alice-peer-clearing',
        packetsIn: atLedgerScale('700'),
        packetsOut: atLedgerScale('30')
      },
      {
        accountId: 'alice-ase-clearing',
        packetsIn: atLedgerScale('30'),
        packetsOut: atLedgerScale('700')
      }
    ]);
  });

  test('leaves out rejected and pending packets, and deposits', async () => {
    const deposit = {
      requestId: 'deposit',
      peerId: 'alice',
      assetCode: ASSET,
      amount: '5000',
      amountScale: SCALE
    };
    await peers.run(
      new DepositToAseCmd(deposit),
      new DepositToPeerCmd(deposit)
    );
    await peers.transfer('alice', 'OUTGOING', '700', 'REJECT');
    await peers.transfer('alice', 'INCOMING', '30', 'REJECT');
    await peers.transfer('alice', 'OUTGOING', '8', 'PENDING');
    await peers.project(repo);

    const totals = await repo.fetchPacketTotals(clearing);

    assert.deepEqual(
      totals.map(({ packetsIn, packetsOut }) => [packetsIn, packetsOut]),
      [
        ['0', '0'],
        ['0', '0']
      ]
    );
  });

  test('leaves out the packets of other peers', async () => {
    await peers.open('carol');
    await peers.transfer('alice', 'OUTGOING', '700', 'COMMIT');
    await peers.transfer('carol', 'OUTGOING', '9', 'COMMIT');
    await peers.project(repo);

    const [peerClearing] = await repo.fetchPacketTotals(clearing);

    assert.equal(peerClearing.packetsIn, atLedgerScale('700'));
  });

  test('sums exactly, in plain digits, past what a double can hold', async () => {
    // $10 billion and one billionth of a dollar
    await peers.transfer('alice', 'OUTGOING', '10000000000000000000', 'COMMIT');
    await peers.transfer('alice', 'OUTGOING', '1', 'COMMIT');
    await peers.project(repo);

    const [peerClearing] = await repo.fetchPacketTotals(clearing);

    assert.equal(peerClearing.packetsIn, atLedgerScale('10000000000000000001'));
  });

  test('init indexes the accounts of a collection that already exists', async () => {
    await db.collection('ledgerTransactions').drop();
    await db.createCollection('ledgerTransactions');

    const restarted = new MongoDbLedgerReadSideRepo(url, new ConsoleLogger());
    try {
      await restarted.init();

      const indexes = await db.collection('ledgerTransactions').indexes();
      assert.ok(
        indexes.some(
          (index) =>
            index.key['debitedAccountId'] === 1 &&
            index.key['creditedAccountId'] === 1
        ),
        JSON.stringify(indexes.map((index) => index.key))
      );
    } finally {
      await restarted.destroy();
    }
  });
});
