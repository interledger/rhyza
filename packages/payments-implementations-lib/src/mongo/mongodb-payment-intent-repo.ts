import { Collection, CollectionInfo, Db, MongoClient } from 'mongodb';
import {
  IPaymentPageOpts,
  IStoredSentPayment,
  ISentPayment,
  isRemoteSentPayment,
  PaymentIntentDestination,
  IPaymentIntent,
  IPaymentIntentRepository,
  IInboundPayment,
  IRefusedInboundPacket,
  IQuote,
  PaymentIntentState,
  SentPaymentState,
  InboundPaymentState
} from 'payments-domain-lib';
import { ILogger, InvalidArgument, IPage } from 'common-types-lib';
import { fetchPageDocs } from 'implementations-lib';

const DB_NAME = 'payments';
const PAYMENT_INTENTS_COLLECTION_NAME = 'paymentIntents';
const SENT_PAYMENTS_COLLECTION_NAME = 'sentPayments';
const INBOUND_PAYMENTS_COLLECTION_NAME = 'inboundPayments';
const REFUSED_INBOUND_PACKETS_COLLECTION_NAME = 'refusedInboundPackets';
const TIMEOUT_MS = 5_000;

// A refusal only matters while its packet's event can still come again. This is
// as long as ILP keeps its own record of a packet. Without a limit, the
// collection would grow with every refused packet.
const REFUSED_INBOUND_PACKET_RETENTION_SECONDS = 7 * 24 * 60 * 60;

// The driver hands back a stored bigint as a number, or as a Long past 2^53,
// whatever the collection's type says. The domain calculates with bigints, and
// JavaScript throws when the two are mixed, so reads convert every amount.

// Spreads whatever the entity persisted rather than re-projecting by state,
// which would silently drop fields (e.g. a pending remote quote's route).
function toQuote(stored: IQuote): IQuote {
  const route = stored.route && {
    ...stored.route,
    sourceAmount: BigInt(stored.route.sourceAmount)
  };
  switch (stored.state) {
    case 'PENDING':
      // A pending quote fixes only one side; the other is stored as null.
      return {
        ...stored,
        route,
        debitAmount:
          stored.debitAmount == null ? undefined : BigInt(stored.debitAmount),
        receiveAmount:
          stored.receiveAmount == null
            ? undefined
            : BigInt(stored.receiveAmount)
      };
    case 'COMPLETED':
      return {
        ...stored,
        route,
        debitAmount: BigInt(stored.debitAmount),
        receiveAmount: BigInt(stored.receiveAmount)
      };
    case 'FAILED':
      return { ...stored, route };
  }
}

/**
 * Turns a stored row into the domain object by supplying the parent intent's
 * destination, which rows do not carry, and asserting what each arm needs.
 * Spreading the rest means a newly stored field cannot be forgotten here.
 */
function toSentPayment(
  row: IStoredSentPayment,
  destination: PaymentIntentDestination
): ISentPayment {
  const { peerId, ledgerTransferId, expiresAt, failReason, ...rest } = row;
  const receiveAmount =
    row.receiveAmount == null ? null : BigInt(row.receiveAmount);
  const base = {
    ...rest,
    debitAmount: BigInt(row.debitAmount),
    sentAmount: BigInt(row.sentAmount)
  };

  if (destination === 'REMOTE') {
    if (!peerId) {
      throw new Error(`Stored remote payment ${row.id} has no peerId`);
    }
    return {
      ...base,
      destination: 'REMOTE',
      peerId,
      receiveAmount,
      ledgerTransferId,
      expiresAt,
      failReason
    };
  }

  if (receiveAmount === null) {
    throw new Error(`Stored local payment ${row.id} has no receiveAmount`);
  }
  return { ...base, destination: 'LOCAL', receiveAmount };
}

export class MongoDbPaymentIntentRepo implements IPaymentIntentRepository {
  private readonly _connectionString: string;
  private readonly _logger: ILogger;
  private _client!: MongoClient;
  private _paymentIntentCollection!: Collection<
    Omit<IPaymentIntent, 'sentPayments' | 'inboundPayments'>
  >;
  private _sentPaymentCollection!: Collection<IStoredSentPayment>;
  private _inboundPaymentCollection!: Collection<IInboundPayment>;
  private _refusedInboundPacketCollection!: Collection<IRefusedInboundPacket>;

  constructor(connectionString: string, logger: ILogger) {
    this._connectionString = connectionString;
    this._logger = logger;
  }

  private _checkInitialisedOrThrow(): boolean {
    if (!this._client || !this._paymentIntentCollection) {
      throw new Error('MongoClient not initialised');
    }
    return true;
  }

  async init(): Promise<void> {
    this._logger.info(`Initializing ${this.constructor.name}...`);
    try {
      this._client = new MongoClient(this._connectionString, {
        timeoutMS: TIMEOUT_MS
      });
      await this._client.connect();
      const db: Db = this._client.db(DB_NAME);

      // Check if the collections already exist.
      const collections: (
        | Pick<CollectionInfo, 'name' | 'type'>
        | CollectionInfo
      )[] = await db.listCollections().toArray();

      const paymentIntentsCollectionExists = collections.some(
        (collection) => collection.name === PAYMENT_INTENTS_COLLECTION_NAME
      );

      // load or create the collection (and add its indexes) - should check version and perform migrations
      if (paymentIntentsCollectionExists) {
        this._paymentIntentCollection = db.collection(
          PAYMENT_INTENTS_COLLECTION_NAME
        );
      } else {
        this._paymentIntentCollection = await db.createCollection(
          PAYMENT_INTENTS_COLLECTION_NAME
        );
        await this._paymentIntentCollection.createIndex(
          { id: 1 },
          { unique: true }
        );
        await this._paymentIntentCollection.createIndex(
          { remoteUrl: 1 },
          { unique: true, sparse: true }
        );
        // supports keyset pagination filtered by receiver wallet address
        await this._paymentIntentCollection.createIndex({
          receiverWalletAddressId: 1,
          createdAt: 1,
          id: 1
        });
      }

      const paymentsCollectionExists = collections.some(
        (collection) => collection.name === SENT_PAYMENTS_COLLECTION_NAME
      );
      // load or create the collection (and add its indexes) - should check version and perform migrations
      if (paymentsCollectionExists) {
        this._sentPaymentCollection = db.collection<IStoredSentPayment>(
          SENT_PAYMENTS_COLLECTION_NAME
        );
      } else {
        this._sentPaymentCollection =
          await db.createCollection<IStoredSentPayment>(
            SENT_PAYMENTS_COLLECTION_NAME
          );
        await this._sentPaymentCollection.createIndex(
          { id: 1 },
          { unique: true }
        );
        await this._sentPaymentCollection.createIndex({
          paymentIntentId: 1
        });
        // supports keyset pagination filtered by sender wallet address
        await this._sentPaymentCollection.createIndex({
          senderWalletAddressId: 1,
          createdAt: 1,
          id: 1
        });
      }

      const inboundPaymentsCollectionExists = collections.some(
        (collection) => collection.name === INBOUND_PAYMENTS_COLLECTION_NAME
      );
      // load or create the collection (and add its indexes) - should check version and perform migrations
      if (inboundPaymentsCollectionExists) {
        this._inboundPaymentCollection = db.collection<IInboundPayment>(
          INBOUND_PAYMENTS_COLLECTION_NAME
        );
      } else {
        this._inboundPaymentCollection =
          await db.createCollection<IInboundPayment>(
            INBOUND_PAYMENTS_COLLECTION_NAME
          );
        await this._inboundPaymentCollection.createIndex(
          { id: 1 },
          { unique: true }
        );
        await this._inboundPaymentCollection.createIndex({
          paymentIntentId: 1
        });
      }

      this._refusedInboundPacketCollection =
        db.collection<IRefusedInboundPacket>(
          REFUSED_INBOUND_PACKETS_COLLECTION_NAME
        );

      // Safe to create on every start because create index is idempotetant
      // but should ideally be in a migration
      await this._paymentIntentCollection.createIndex({
        state: 1,
        expiresAt: 1
      });
      await this._sentPaymentCollection.createIndex({
        state: 1,
        expiresAt: 1
      });
      await this._refusedInboundPacketCollection.createIndex(
        { paymentIntentId: 1, packetId: 1, peerId: 1 },
        { unique: true }
      );
      await this._refusedInboundPacketCollection.createIndex(
        { createdAt: 1 },
        { expireAfterSeconds: REFUSED_INBOUND_PACKET_RETENTION_SECONDS }
      );
    } catch (e: unknown) {
      if (e instanceof Error) {
        this._logger.error(e);
        throw e;
      }
      const error = new Error(
        "Unable to connect to the database: 'unknown error'"
      );
      this._logger.error(error);
      throw error;
    }

    this._logger.info(`${this.constructor.name} initialized`);
  }

  async destroy(): Promise<void> {
    this._checkInitialisedOrThrow();
    await this._client.close();
  }

  async storeMany(payments: IPaymentIntent[]): Promise<void> {
    this._checkInitialisedOrThrow();

    if (payments.length === 0) return;

    try {
      await this._paymentIntentCollection.insertMany(
        payments.map((p) => {
          const doc: Omit<IPaymentIntent, 'sentPayments' | 'inboundPayments'> =
            {
              id: p.id,
              receiverWalletAddressId: p.receiverWalletAddressId,
              receiverWalletAddress: p.receiverWalletAddress,
              state: p.state,
              destination: p.destination,
              assetCode: p.assetCode,
              assetScale: p.assetScale,
              createdAt: p.createdAt,
              expiresAt: p.expiresAt,
              incomingAmount: p.incomingAmount,
              receivedAmount: p.receivedAmount,
              destinationIlpAddress: p.destinationIlpAddress,
              quotes: p.quotes
            };
          if (p.metadata != null) doc.metadata = p.metadata;
          if (p.remoteUrl != null) doc.remoteUrl = p.remoteUrl;
          return doc;
        })
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store payment intents - error: ${(e as Error).message}`
      );
    }
  }

  async storeCompletedPaymentIntents(
    paymentIntents: { id: string; state: PaymentIntentState }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentIntents.length === 0) return;

    try {
      await this._paymentIntentCollection.bulkWrite(
        paymentIntents.map((paymentIntent) => ({
          updateOne: {
            filter: { id: paymentIntent.id },
            update: {
              $set: {
                state: paymentIntent.state
              }
            }
          }
        }))
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store completed payment intents - error: ${(e as Error).message}`
      );
    }
  }

  async fetchByIds(
    ids: string[],
    destination?: PaymentIntentDestination
  ): Promise<Omit<IPaymentIntent, 'sentPayments' | 'inboundPayments'>[]> {
    this._checkInitialisedOrThrow();

    if (ids.length === 0) return [];

    try {
      const filter: Record<string, unknown> = { id: { $in: ids } };
      if (destination != null) {
        filter['destination'] = destination;
      }

      const docs = await this._paymentIntentCollection.find(filter).toArray();

      return docs.map((doc) => ({
        id: doc.id,
        receiverWalletAddressId: doc.receiverWalletAddressId,
        receiverWalletAddress: doc.receiverWalletAddress,
        state: doc.state,
        destination: doc.destination,
        assetCode: doc.assetCode,
        assetScale: doc.assetScale,
        createdAt: doc.createdAt,
        expiresAt: doc.expiresAt,
        incomingAmount: doc.incomingAmount,
        receivedAmount: doc.receivedAmount,
        destinationIlpAddress: doc.destinationIlpAddress,
        remoteUrl: doc.remoteUrl,
        quotes: doc.quotes.map((quote) => ({ ...quote })),
        metadata: doc.metadata
      }));
    } catch (err) {
      this._logger.error(err);
      throw new Error(
        `Unable to fetch payment intents - error: ${(err as Error).message}`
      );
    }
  }

  async fetchByIdsWithPayments(
    ids: string[],
    destination?: PaymentIntentDestination
  ): Promise<IPaymentIntent[]> {
    this._checkInitialisedOrThrow();

    if (ids.length === 0) return [];

    try {
      const filter: Record<string, unknown> = { id: { $in: ids } };
      if (destination != null) {
        filter['destination'] = destination;
      }

      const [paymentIntentDocs, paymentDocs, inboundPaymentDocs] =
        await Promise.all([
          this._paymentIntentCollection.find(filter).toArray(),
          this._sentPaymentCollection
            .find({ paymentIntentId: { $in: ids } }, { projection: { _id: 0 } })
            .toArray(),
          this._inboundPaymentCollection
            .find({ paymentIntentId: { $in: ids } })
            .toArray()
        ]);

      return paymentIntentDocs.map((doc) => ({
        id: doc.id,
        receiverWalletAddressId: doc.receiverWalletAddressId,
        receiverWalletAddress: doc.receiverWalletAddress,
        state: doc.state,
        destination: doc.destination,
        assetCode: doc.assetCode,
        assetScale: doc.assetScale,
        createdAt: doc.createdAt,
        expiresAt: doc.expiresAt,
        incomingAmount:
          doc.incomingAmount == null ? null : BigInt(doc.incomingAmount),
        receivedAmount: BigInt(doc.receivedAmount),
        destinationIlpAddress: doc.destinationIlpAddress,
        remoteUrl: doc.remoteUrl,
        quotes: doc.quotes.map(toQuote),
        metadata: doc.metadata,
        sentPayments: paymentDocs
          .filter((p) => p.paymentIntentId === doc.id)
          .map((payment) => toSentPayment(payment, doc.destination)),
        inboundPayments: inboundPaymentDocs
          .filter((rp) => rp.paymentIntentId === doc.id)
          .map((inboundPayment) => ({
            id: inboundPayment.id,
            state: inboundPayment.state,
            createdAt: inboundPayment.createdAt,
            paymentIntentId: inboundPayment.paymentIntentId,
            packetId: inboundPayment.packetId,
            peerId: inboundPayment.peerId,
            peerAssetCode: inboundPayment.peerAssetCode,
            peerAssetScale: inboundPayment.peerAssetScale,
            sourceAmount: BigInt(inboundPayment.sourceAmount),
            receiveAmount: BigInt(inboundPayment.receiveAmount),
            expiresAt: inboundPayment.expiresAt,
            ledgerTransferId: inboundPayment.ledgerTransferId,
            failReason: inboundPayment.failReason,
            streamRef: inboundPayment.streamRef ?? undefined
          }))
      }));
    } catch (err) {
      this._logger.error(err);
      throw new Error(
        `Unable to fetch payment intents - error: ${(err as Error).message}`
      );
    }
  }

  async fetchIdsByRemoteUrls(
    urls: string[]
  ): Promise<Array<{ id: string; remoteUrl: string }>> {
    this._checkInitialisedOrThrow();

    if (urls.length === 0) return [];

    try {
      const docs = (await this._paymentIntentCollection
        .find(
          { remoteUrl: { $in: urls } },
          { projection: { _id: 0, id: 1, remoteUrl: 1 } }
        )
        .toArray()) as Array<{ id: string; remoteUrl: string }>;

      return docs;
    } catch (err) {
      this._logger.error(err);
      throw new Error(
        `Unable to fetch payment intent ids by remote URLs - error: ${(err as Error).message}`
      );
    }
  }

  async fetchPaymentIntentsPage(
    opts: IPaymentPageOpts,
    destination?: PaymentIntentDestination
  ): Promise<IPage<Omit<IPaymentIntent, 'sentPayments' | 'inboundPayments'>>> {
    this._checkInitialisedOrThrow();

    try {
      const filter: Record<string, unknown> = {};
      if (opts.walletAddressId != null) {
        filter['receiverWalletAddressId'] = opts.walletAddressId;
      }

      if (destination != null) {
        filter['destination'] = destination;
      }

      const page = await fetchPageDocs(
        this._paymentIntentCollection,
        filter,
        opts
      );

      return {
        ...page,
        items: page.items.map((doc) => ({
          id: doc.id,
          receiverWalletAddressId: doc.receiverWalletAddressId,
          receiverWalletAddress: doc.receiverWalletAddress,
          state: doc.state,
          destination: doc.destination,
          assetCode: doc.assetCode,
          assetScale: doc.assetScale,
          createdAt: doc.createdAt,
          expiresAt: doc.expiresAt,
          incomingAmount: doc.incomingAmount,
          receivedAmount: doc.receivedAmount,
          destinationIlpAddress: doc.destinationIlpAddress,
          remoteUrl: doc.remoteUrl,
          quotes: doc.quotes.map((quote) => ({ ...quote })),
          metadata: doc.metadata
        }))
      };
    } catch (err) {
      if (err instanceof InvalidArgument) throw err;
      this._logger.error(err);
      throw new Error(
        `Unable to fetch payment intents page - error: ${(err as Error).message}`
      );
    }
  }

  async fetchSentPaymentsPage(
    opts: IPaymentPageOpts & { paymentIntentId?: string }
  ): Promise<IPage<IStoredSentPayment>> {
    this._checkInitialisedOrThrow();

    try {
      const filter: Record<string, unknown> = {};
      if (opts.walletAddressId != null) {
        filter['senderWalletAddressId'] = opts.walletAddressId;
      }
      if (opts.paymentIntentId != null) {
        filter['paymentIntentId'] = opts.paymentIntentId;
      }

      const page = await fetchPageDocs(
        this._sentPaymentCollection,
        filter,
        opts
      );

      return {
        ...page,
        items: page.items.map((payment) => ({
          id: payment.id,
          state: payment.state,
          createdAt: payment.createdAt,
          paymentIntentId: payment.paymentIntentId,
          senderWalletAddress: payment.senderWalletAddress,
          senderWalletAddressId: payment.senderWalletAddressId,
          quoteId: payment.quoteId,
          grantId: payment.grantId,
          assetCode: payment.assetCode,
          assetScale: payment.assetScale,
          debitAmount: payment.debitAmount,
          receiveAmount: payment.receiveAmount,
          sentAmount: payment.sentAmount,
          ledgerTransferId: payment.ledgerTransferId,
          failReason: payment.failReason,
          cancelledAt: payment.cancelledAt,
          cancelReason: payment.cancelReason,
          metadata: payment.metadata,
          peerId: payment.peerId
        }))
      };
    } catch (err) {
      if (err instanceof InvalidArgument) throw err;
      this._logger.error(err);
      throw new Error(
        `Unable to fetch sent payments page - error: ${(err as Error).message}`
      );
    }
  }

  async storeQuotes(paymentIntents: IPaymentIntent[]): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentIntents.length === 0) return;

    const ops = paymentIntents.flatMap((paymentIntent) =>
      paymentIntent.quotes.flatMap((quote) => [
        // Insert the quote if it doesn't exist.
        {
          updateOne: {
            filter: { id: paymentIntent.id, 'quotes.id': { $ne: quote.id } },
            update: { $push: { quotes: quote } }
          }
        },
        // Update the quote if it already exists.
        {
          updateOne: {
            filter: { id: paymentIntent.id },
            update: { $set: { 'quotes.$[q]': quote } },
            arrayFilters: [{ 'q.id': quote.id }]
          }
        }
      ])
    );

    if (ops.length === 0) return;

    try {
      await this._paymentIntentCollection.bulkWrite(ops);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store quotes for payment intents - error: ${(e as Error).message}`
      );
    }
  }

  async storeSentPayments(
    paymentUpdates: { paymentIds: string[]; paymentIntent: IPaymentIntent }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    const newPaymentEntities: IStoredSentPayment[] = [];

    for (const update of paymentUpdates) {
      const payments = update.paymentIntent.sentPayments.filter((p) =>
        update.paymentIds.includes(p.id)
      );

      for (const payment of payments) {
        newPaymentEntities.push({
          id: payment.id,
          state: payment.state,
          createdAt: payment.createdAt,
          senderWalletAddress: payment.senderWalletAddress,
          senderWalletAddressId: payment.senderWalletAddressId,
          paymentIntentId: payment.paymentIntentId,
          assetCode: payment.assetCode,
          assetScale: payment.assetScale,
          debitAmount: payment.debitAmount,
          quoteId: payment.quoteId ? payment.quoteId : undefined,
          grantId: payment.grantId,
          receiveAmount: payment.receiveAmount,
          sentAmount: payment.sentAmount,
          metadata: payment.metadata,
          peerId: isRemoteSentPayment(payment) ? payment.peerId : undefined
        });
      }
    }
    try {
      await this._sentPaymentCollection.insertMany(newPaymentEntities);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeInboundPayments(
    inboundPaymentUpdates: {
      inboundPaymentIds: string[];
      paymentIntent: IPaymentIntent;
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (inboundPaymentUpdates.length === 0) return;

    const newInboundPaymentEntities: IInboundPayment[] = [];

    for (const update of inboundPaymentUpdates) {
      const inboundPayments = update.paymentIntent.inboundPayments.filter(
        (rp) => update.inboundPaymentIds.includes(rp.id)
      );

      for (const inboundPayment of inboundPayments) {
        newInboundPaymentEntities.push({
          id: inboundPayment.id,
          state: inboundPayment.state,
          createdAt: inboundPayment.createdAt,
          paymentIntentId: inboundPayment.paymentIntentId,
          packetId: inboundPayment.packetId,
          peerId: inboundPayment.peerId,
          peerAssetCode: inboundPayment.peerAssetCode,
          peerAssetScale: inboundPayment.peerAssetScale,
          sourceAmount: inboundPayment.sourceAmount,
          receiveAmount: inboundPayment.receiveAmount,
          expiresAt: inboundPayment.expiresAt,
          streamRef: inboundPayment.streamRef,
          ledgerTransferId: inboundPayment.ledgerTransferId
        });
      }
    }

    try {
      await this._inboundPaymentCollection.insertMany(
        newInboundPaymentEntities
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store inbound payments - error: ${(e as Error).message}`
      );
    }
  }

  async fetchRefusedInboundPackets(
    packets: Pick<
      IRefusedInboundPacket,
      'paymentIntentId' | 'packetId' | 'peerId'
    >[]
  ): Promise<IRefusedInboundPacket[]> {
    this._checkInitialisedOrThrow();

    if (packets.length === 0) return [];

    try {
      return await this._refusedInboundPacketCollection
        .find(
          {
            $or: packets.map(({ paymentIntentId, packetId, peerId }) => ({
              paymentIntentId,
              packetId,
              peerId
            }))
          },
          { projection: { _id: 0 } }
        )
        .toArray();
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch refused inbound packets - error: ${(e as Error).message}`
      );
    }
  }

  async storeRefusedInboundPackets(
    packets: IRefusedInboundPacket[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (packets.length === 0) return;

    try {
      await this._refusedInboundPacketCollection.bulkWrite(
        packets.map(({ paymentIntentId, packetId, peerId, ...rest }) => ({
          updateOne: {
            filter: { paymentIntentId, packetId, peerId },
            update: { $setOnInsert: rest },
            upsert: true
          }
        })),
        // Optional fields must read back as absent, not null.
        { ignoreUndefined: true }
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store refused inbound packets - error: ${(e as Error).message}`
      );
    }
  }

  async storeAcceptedInboundPayments(
    inboundPaymentUpdates: {
      inboundPayments: {
        id: string;
        state: InboundPaymentState;
        ledgerTransferId: string;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (inboundPaymentUpdates.length === 0) return;

    try {
      const inboundPaymentWrites = inboundPaymentUpdates.flatMap((update) =>
        update.inboundPayments.map((inboundPayment) => ({
          updateOne: {
            filter: { id: inboundPayment.id },
            update: {
              $set: {
                state: inboundPayment.state,
                ledgerTransferId: inboundPayment.ledgerTransferId
              }
            }
          }
        }))
      );

      await this._inboundPaymentCollection.bulkWrite(inboundPaymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store accepted inbound payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeFailedInboundPayments(
    inboundPaymentUpdates: {
      inboundPayments: {
        id: string;
        state: InboundPaymentState;
        failReason?: string;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (inboundPaymentUpdates.length === 0) return;

    try {
      const inboundPaymentWrites = inboundPaymentUpdates.flatMap((update) =>
        update.inboundPayments.map((inboundPayment) => ({
          updateOne: {
            filter: { id: inboundPayment.id },
            update: {
              $set: {
                state: inboundPayment.state,
                ...(inboundPayment.failReason
                  ? { failReason: inboundPayment.failReason }
                  : {})
              }
            }
          }
        }))
      );

      await this._inboundPaymentCollection.bulkWrite(inboundPaymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store failed inbound payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeFulfilledInboundPayments(
    inboundPaymentUpdates: {
      inboundPayments: { id: string; state: InboundPaymentState }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (inboundPaymentUpdates.length === 0) return;

    try {
      const inboundPaymentWrites = inboundPaymentUpdates.flatMap((update) =>
        update.inboundPayments.map((inboundPayment) => ({
          updateOne: {
            filter: { id: inboundPayment.id },
            update: {
              $set: {
                state: inboundPayment.state
              }
            }
          }
        }))
      );

      await this._inboundPaymentCollection.bulkWrite(inboundPaymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store fulfilled inbound payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeFinalizedInboundPayments(
    inboundPaymentUpdates: {
      paymentIntent: {
        id: string;
        receivedAmount: bigint;
        state: PaymentIntentState;
      };
      inboundPayments: { id: string; state: InboundPaymentState }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (inboundPaymentUpdates.length === 0) return;

    try {
      const intentWrites = inboundPaymentUpdates.map((update) => ({
        updateOne: {
          filter: { id: update.paymentIntent.id },
          update: {
            $set: {
              state: update.paymentIntent.state,
              receivedAmount: update.paymentIntent.receivedAmount
            }
          }
        }
      }));

      const inboundPaymentWrites = inboundPaymentUpdates.flatMap((update) =>
        update.inboundPayments.map((inboundPayment) => ({
          updateOne: {
            filter: { id: inboundPayment.id },
            update: { $set: { state: inboundPayment.state } }
          }
        }))
      );

      await Promise.all([
        this._paymentIntentCollection.bulkWrite(intentWrites),
        this._inboundPaymentCollection.bulkWrite(inboundPaymentWrites)
      ]);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store finalized inbound payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeCompletedLocalPayments(
    paymentUpdates: {
      paymentIntent: {
        id: string;
        receivedAmount: bigint;
        state: PaymentIntentState;
      };
      sentPayments: {
        id: string;
        state: SentPaymentState;
        sentAmount: bigint;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const intentWrites = paymentUpdates.map((update) => ({
        updateOne: {
          filter: { id: update.paymentIntent.id },
          update: {
            $set: {
              state: update.paymentIntent.state,
              receivedAmount: update.paymentIntent.receivedAmount
            }
          }
        }
      }));

      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments
          .filter((p) => update.sentPayments.map((p) => p.id).includes(p.id))
          .map((payment) => ({
            updateOne: {
              filter: { id: payment.id },
              update: {
                $set: {
                  state: payment.state,
                  sentAmount: payment.sentAmount
                }
              }
            }
          }))
      );

      await Promise.all([
        this._paymentIntentCollection.bulkWrite(intentWrites),
        this._sentPaymentCollection.bulkWrite(paymentWrites)
      ]);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeApprovedRemotePayments(
    paymentUpdates: {
      sentPayments: { id: string; state: SentPaymentState }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: { $set: { state: payment.state } }
          }
        }))
      );

      await this._sentPaymentCollection.bulkWrite(paymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store approved remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeSendingRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        ledgerTransferId: string;
        expiresAt: Date;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: {
              $set: {
                state: payment.state,
                ledgerTransferId: payment.ledgerTransferId,
                expiresAt: payment.expiresAt
              }
            }
          }
        }))
      );

      await this._sentPaymentCollection.bulkWrite(paymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store sending remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeFailedRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        failReason?: string;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: {
              $set: {
                state: payment.state,
                ...(payment.failReason
                  ? { failReason: payment.failReason }
                  : {})
              }
            }
          }
        }))
      );

      await this._sentPaymentCollection.bulkWrite(paymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store failed remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeConfirmedRemotePayments(
    paymentUpdates: {
      sentPayments: { id: string; state: SentPaymentState }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: { $set: { state: payment.state } }
          }
        }))
      );

      await this._sentPaymentCollection.bulkWrite(paymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store confirmed remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeRejectedRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        failReason?: string;
        sentAmount: bigint;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: {
              $set: {
                state: payment.state,
                sentAmount: payment.sentAmount,
                ...(payment.failReason
                  ? { failReason: payment.failReason }
                  : {})
              }
            }
          }
        }))
      );

      await this._sentPaymentCollection.bulkWrite(paymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store rejected remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeCompletedRemotePayments(
    paymentUpdates: {
      paymentIntent: {
        id: string;
        receivedAmount: bigint;
        state: PaymentIntentState;
      };
      sentPayments: {
        id: string;
        state: SentPaymentState;
        sentAmount: bigint;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const intentWrites = paymentUpdates.map((update) => ({
        updateOne: {
          filter: { id: update.paymentIntent.id },
          update: {
            $set: {
              state: update.paymentIntent.state,
              receivedAmount: update.paymentIntent.receivedAmount
            }
          }
        }
      }));

      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: {
              $set: {
                state: payment.state,
                sentAmount: payment.sentAmount
              }
            }
          }
        }))
      );

      await Promise.all([
        this._paymentIntentCollection.bulkWrite(intentWrites),
        this._sentPaymentCollection.bulkWrite(paymentWrites)
      ]);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store completed remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeCancelledPayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        cancelledAt: Date;
        cancelReason?: string;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments
          .filter((p) => update.sentPayments.map((p) => p.id).includes(p.id))
          .map((payment) => ({
            updateOne: {
              filter: { id: payment.id },
              update: {
                $set: {
                  state: payment.state,
                  cancelledAt: payment.cancelledAt,
                  ...(payment.cancelReason
                    ? { cancelReason: payment.cancelReason }
                    : {})
                }
              }
            }
          }))
      );

      await Promise.all([this._sentPaymentCollection.bulkWrite(paymentWrites)]);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store payments - error: ${(e as Error).message}`
      );
    }
  }

  async storeExpiredPaymentIntents(
    paymentIntents: { id: string; state: PaymentIntentState }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentIntents.length === 0) return;

    try {
      await this._paymentIntentCollection.bulkWrite(
        paymentIntents.map((paymentIntent) => ({
          updateOne: {
            filter: { id: paymentIntent.id },
            update: { $set: { state: paymentIntent.state } }
          }
        }))
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store expired payment intents - error: ${(e as Error).message}`
      );
    }
  }

  async storeExpiredRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        failReason?: string;
      }[];
    }[]
  ): Promise<void> {
    this._checkInitialisedOrThrow();

    if (paymentUpdates.length === 0) return;

    try {
      const paymentWrites = paymentUpdates.flatMap((update) =>
        update.sentPayments.map((payment) => ({
          updateOne: {
            filter: { id: payment.id },
            update: {
              $set: {
                state: payment.state,
                ...(payment.failReason
                  ? { failReason: payment.failReason }
                  : {})
              }
            }
          }
        }))
      );

      await this._sentPaymentCollection.bulkWrite(paymentWrites);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store expired remote payments - error: ${(e as Error).message}`
      );
    }
  }

  async fetchExpiredPaymentIntentIds(
    now: Date,
    limit: number
  ): Promise<string[]> {
    this._checkInitialisedOrThrow();

    try {
      const docs = await this._paymentIntentCollection
        .find(
          { state: 'CREATED', expiresAt: { $lte: now } },
          { projection: { _id: 0, id: 1 } }
        )
        .sort({ expiresAt: 1 })
        .limit(limit)
        .toArray();

      return docs.map((doc) => doc.id);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch expired payment intents - error: ${(e as Error).message}`
      );
    }
  }

  async fetchExpiredSentPaymentIds(
    now: Date,
    limit: number
  ): Promise<{ paymentIntentId: string; paymentId: string }[]> {
    this._checkInitialisedOrThrow();

    try {
      const docs = await this._sentPaymentCollection
        .find(
          { state: 'SENDING', expiresAt: { $lte: now } },
          { projection: { _id: 0, id: 1, paymentIntentId: 1 } }
        )
        .sort({ expiresAt: 1 })
        .limit(limit)
        .toArray();

      return docs.map((doc) => ({
        paymentIntentId: doc.paymentIntentId,
        paymentId: doc.id
      }));
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch expired sent payments - error: ${(e as Error).message}`
      );
    }
  }
}
