import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IRawMessage,
  ITelemetryService,
  MessageTypes,
  NullLogger
} from 'common-types-lib';
import { MessageSerializationFactory } from 'implementations-lib';
import {
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  CreateLedgerCmd,
  DepositToAseCmd,
  ILedgerEventSourcingRepository,
  ILedgerReadSideRepository,
  LedgerAggregate,
  LedgerSnapshotCheckTimerEvent,
  LedgerSnapshotEvent,
  LedgerStateEvent,
  ReserveTransferCmd
} from 'pal-domain-lib';
import { LedgerStateEventHandler } from '../../src/handlers/ledger-state-event-handler';

const LEDGER_ID = 'USD';
const PEER_ID = 'alice';
const logger = new NullLogger();

const telemetry = {
  getHistogram: () => ({ observe: () => {}, startTimer: () => () => {} })
} as unknown as ITelemetryService;

/**
 * One Kafka partition per message type, in memory. Messages go through the
 * services' real serializer factory, and get their offset as Kafka gives it.
 */
class InMemoryKafka implements ILedgerEventSourcingRepository {
  private readonly _log: IRawMessage[] = [];
  private readonly _serializer = MessageSerializationFactory.instance();

  readonly producer = {
    send: async (messages: IMessage | IMessage[]) => {
      for (const msg of [messages].flat()) {
        const raw = this._serializer.serialize(msg);
        raw.partition = 0;
        raw.offset = this._log.filter((m) => m.topic === raw.topic).length;
        this._log.push(raw);
      }
      return [];
    }
  } as unknown as IMessageProducer;

  private _read<T extends IMessage>(type: MessageTypes, fromOffset = 0): T[] {
    return this._log
      .map((raw) => this._serializer.deserialize(raw) as T)
      .filter((m) => m.msgType === type && m.msgOffset! >= fromOffset);
  }

  async publishSnapshotEvent(events: LedgerSnapshotEvent[]): Promise<void> {
    await this.producer.send(events);
  }

  async fetchLastSnapshot(): Promise<LedgerSnapshotEvent | null> {
    const snapshots = this._read<LedgerSnapshotEvent>(
      MessageTypes.SNAPSHOT_EVENT
    );
    return snapshots.at(-1) ?? null;
  }

  async fetchStateEvents(
    ledgerId: string = LEDGER_ID,
    from?: { partition: number; offset: number }
  ): Promise<LedgerStateEvent[]> {
    return this._read<LedgerStateEvent>(
      MessageTypes.STATE_EVENT,
      from?.offset
    ).filter((e) => e.msgKey === ledgerId);
  }

  domainEventNames(): string[] {
    return this._read(MessageTypes.DOMAIN_EVENT).map((m) => m.msgName);
  }
}

const newCommandSide = (kafka: InMemoryKafka) =>
  new LedgerAggregate(kafka, kafka.producer, logger, telemetry);

const deposit = () =>
  new DepositToAseCmd({
    requestId: crypto.randomUUID(),
    peerId: PEER_ID,
    assetCode: LEDGER_ID,
    amount: '1000',
    amountScale: 2
  });

const reserve = () =>
  new ReserveTransferCmd(LEDGER_ID, {
    requestId: crypto.randomUUID(),
    transferId: crypto.randomUUID(),
    paymentIntentId: 'intent',
    paymentId: 'payment',
    transferDirection: 'INCOMING',
    peerId: PEER_ID,
    amount: '5',
    amountScale: 2
  });

/** The event handler service, started; returns what gives it a Kafka batch. */
async function startEventHandler(kafka: InMemoryKafka) {
  let deliver!: (messages: IMessage[]) => Promise<void>;
  const consumer = {
    setTopics: () => {},
    setBatchCallbackFn: (fn: typeof deliver) => (deliver = fn),
    connect: async () => {},
    startAndWaitForRebalance: async () => {},
    stop: async () => {}
  } as unknown as IMessageConsumer;
  const readSide = {
    getAllLedgerIds: async () => [],
    storeLedgers: async () => {},
    storeLedgerAccounts: async () => {},
    storeLedgerTransactions: async () => {}
  } as unknown as ILedgerReadSideRepository;

  const handler = new LedgerStateEventHandler(
    {
      maxStateEventsBetweenSnapshots: 1000,
      maxTimeBetweenSnapshotsMs: 60 * 60 * 1000
    },
    kafka,
    consumer,
    kafka.producer,
    readSide,
    logger,
    telemetry
  );
  await handler.init();
  return { deliver, stop: () => handler.destroy() };
}

/** Records a ledger with a peer's accounts and one deposit. */
async function recordFirstEvents(commandSide: LedgerAggregate) {
  await commandSide.processCommands([
    new CreateLedgerCmd({ id: LEDGER_ID }),
    new CreateLedgerAccountForAssetCmd(LEDGER_ID, {
      id: 'asset',
      assetCode: LEDGER_ID
    }),
    new CreateLedgerAccountsForPeerCmd(LEDGER_ID, {
      peerId: PEER_ID,
      assetCode: LEDGER_ID,
      peerLiquidityAccId: 'peerLiquidity',
      peerClearingAccId: 'peerClearing',
      aseLiquidityAccId: 'aseLiquidity',
      aseClearingAccId: 'aseClearing',
      suspenseAccId: 'suspense'
    }),
    deposit()
  ]);
}

/**
 * The event handler gets its first batch, and more events are recorded before
 * it has loaded the ledger. The load then reads past the end of that batch.
 */
async function handlerBehind() {
  const kafka = new InMemoryKafka();
  const commandSide = newCommandSide(kafka);
  await recordFirstEvents(commandSide);
  const firstBatch = await kafka.fetchStateEvents();
  await commandSide.processCommands([deposit(), deposit()]);

  const handler = await startEventHandler(kafka);
  await handler.deliver(firstBatch);
  const rest = (await kafka.fetchStateEvents()).slice(firstBatch.length);
  return { kafka, commandSide, handler, firstBatch, rest };
}

async function assertSnapshotAtItsLastEvent(kafka: InMemoryKafka) {
  const snapshot = await kafka.fetchLastSnapshot();
  assert.ok(snapshot, 'the handler took a snapshot');
  const lastEvent = (await kafka.fetchStateEvents()).find(
    (e) => e.msgOffset === snapshot.lastEventIndexOffset
  );
  assert.equal(lastEvent?.aggregateVersion, snapshot.aggregateVersion);
}

test('a snapshot taken after the event handler was behind gives the offset of its own last event', async () => {
  const { kafka, handler, firstBatch, rest } = await handlerBehind();
  try {
    // neither a timer check nor the same batch again takes one too early
    await handler.deliver([new LedgerSnapshotCheckTimerEvent(LEDGER_ID)]);
    await handler.deliver(firstBatch);
    assert.equal(await kafka.fetchLastSnapshot(), null);

    await handler.deliver(rest);
    await assertSnapshotAtItsLastEvent(kafka);
  } finally {
    await handler.stop();
  }
});

test('the command handler reloads its ledger after a restart and takes the next payment', async () => {
  const { kafka, commandSide, handler, rest } = await handlerBehind();
  try {
    await handler.deliver(rest);
  } finally {
    await handler.stop();
  }
  await commandSide.processCommands(deposit());

  await newCommandSide(kafka).processCommands(reserve());

  assert.equal(
    kafka.domainEventNames().at(-1),
    'LedgerIncomingTransferReservedEvent'
  );
});

test('the command handler reloads from a snapshot stored with an older offset', async () => {
  const { kafka, commandSide, handler, firstBatch, rest } =
    await handlerBehind();
  try {
    await handler.deliver(rest);
  } finally {
    await handler.stop();
  }
  const snapshot = await kafka.fetchLastSnapshot();
  assert.ok(snapshot);
  snapshot.lastEventIndexOffset = firstBatch.at(-1)!.msgOffset!;
  await kafka.publishSnapshotEvent([snapshot]);
  await commandSide.processCommands(deposit());

  const restarted = newCommandSide(kafka);
  await restarted.processCommands(reserve());

  assert.equal(
    kafka.domainEventNames().at(-1),
    'LedgerIncomingTransferReservedEvent'
  );
  assert.deepEqual(
    restarted.getAccounts(['asset', 'aseLiquidity']),
    commandSide.getAccounts(['asset', 'aseLiquidity'])
  );
});
