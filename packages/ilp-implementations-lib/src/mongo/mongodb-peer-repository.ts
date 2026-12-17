import { Collection, CollectionInfo, Db, MongoClient } from 'mongodb';
import { ILogger } from 'common-types-lib';
import {
  IPacketCorrelation,
  IPaymentSend,
  IPeer,
  IPeerStore,
  PaymentSendConflict,
  LOST_PACKET_GRACE_MS,
  wakeAtOf
} from 'ilp-domain-lib';

const DB_NAME = 'ilp';
const PEERS_COLLECTION_NAME = 'peers';
const PACKETS_COLLECTION_NAME = 'packetCorrelations';
const PAYMENT_SENDS_COLLECTION_NAME = 'paymentSends';
const TIMEOUT_MS = 5_000;
const DUPLICATE_KEY_ERROR_CODE = 11000;

// Packets expire in ~30s, so this is purely an operational window
// for reconciling a payment against the transport record
// The durable history lives in the Payments BC. Without it the collection grows without bound.
export const PACKET_RETENTION_SECONDS = 7 * 24 * 60 * 60;

// A field left undefined is left out of a packet or send, not stored as null,
// which would read back as a value. Not for queries: leaving a missing id out
// would match any document. A replace applies it to its filter too, so it
// checks the id first.
const WRITE_OPTIONS = { ignoreUndefined: true } as const;

function assertId(id: string | undefined, name: string): void {
  if (!id) throw new Error(`Missing ${name}, so nothing is written`);
}

// Single-writer store for ILP peer configuration and packet correlations.
// Only ilp-command-handler-service should mutate this repo
// API service processes publish CreatePeerCmd/UpdatePeerCmd instead of writing directly,
// so this remains the sole cache/consistency owner regardless of how many
// API service instances are deployed.
export class MongoDbPeerRepository implements IPeerStore {
  private readonly _connectionString: string;
  private readonly _logger: ILogger;
  private _client!: MongoClient;
  private _peerCollection!: Collection<IPeer>;
  private _packetCollection!: Collection<IPacketCorrelation>;
  private _sendCollection!: Collection<IPaymentSend>;

  constructor(connectionString: string, logger: ILogger) {
    this._connectionString = connectionString;
    this._logger = logger;
  }

  private _checkInitialisedOrThrow(): boolean {
    if (
      !this._client ||
      !this._peerCollection ||
      !this._packetCollection ||
      !this._sendCollection
    ) {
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

      const collections: (
        | Pick<CollectionInfo, 'name' | 'type'>
        | CollectionInfo
      )[] = await db.listCollections().toArray();

      const exists = (name: string): boolean =>
        collections.some((collection) => collection.name === name);

      this._peerCollection = exists(PEERS_COLLECTION_NAME)
        ? db.collection<IPeer>(PEERS_COLLECTION_NAME)
        : await db.createCollection<IPeer>(PEERS_COLLECTION_NAME);

      this._packetCollection = exists(PACKETS_COLLECTION_NAME)
        ? db.collection<IPacketCorrelation>(PACKETS_COLLECTION_NAME)
        : await db.createCollection<IPacketCorrelation>(
            PACKETS_COLLECTION_NAME
          );

      this._sendCollection = exists(PAYMENT_SENDS_COLLECTION_NAME)
        ? db.collection<IPaymentSend>(PAYMENT_SENDS_COLLECTION_NAME)
        : await db.createCollection<IPaymentSend>(
            PAYMENT_SENDS_COLLECTION_NAME
          );

      await this._peerCollection.createIndex({ peerId: 1 }, { unique: true });
      await this._sendCollection.createIndex(
        { paymentId: 1 },
        { unique: true }
      );
      // The send timer looks for sends still sending, by when they are due
      // (RZB-2).
      await this._sendCollection.createIndex({ state: 1, wakeAt: 1 });
      // A send is kept as long as its packets, counted from its deadline,
      // which none of its packets outlives.
      await this._sendCollection.createIndex(
        { expiresAt: 1 },
        { expireAfterSeconds: PACKET_RETENTION_SECONDS }
      );
      await this._packetCollection.createIndex(
        { packetId: 1 },
        { unique: true }
      );
      await this._packetCollection.createIndex(
        { expiresAt: 1 },
        { expireAfterSeconds: PACKET_RETENTION_SECONDS }
      );
      await this._packetCollection.createIndex(
        { peerId: 1, lateFulfilledAt: 1 },
        { partialFilterExpression: { lateFulfilledAt: { $exists: true } } }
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

  async fetchById(peerId: string): Promise<IPeer | undefined> {
    this._checkInitialisedOrThrow();

    try {
      const doc = await this._peerCollection.findOne({ peerId });
      return doc ? this._peerDocToPeer(doc) : undefined;
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch peer ${peerId} - error: ${(e as Error).message}`
      );
    }
  }

  async fetchAll(): Promise<IPeer[]> {
    this._checkInitialisedOrThrow();

    try {
      const docs = await this._peerCollection.find({}).toArray();
      return docs.map((doc) => this._peerDocToPeer(doc));
    } catch (e) {
      this._logger.error(e);
      throw new Error(`Unable to fetch peers - error: ${(e as Error).message}`);
    }
  }

  async store(peer: IPeer): Promise<void> {
    this._checkInitialisedOrThrow();

    try {
      await this._peerCollection.insertOne({ ...peer });
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store peer ${peer.peerId} - error: ${(e as Error).message}`
      );
    }
  }

  async update(peer: IPeer): Promise<void> {
    this._checkInitialisedOrThrow();

    try {
      const { peerId, ...rest } = peer;
      await this._peerCollection.updateOne(
        { peerId },
        { $set: rest },
        { upsert: true }
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to update peer ${peer.peerId} - error: ${(e as Error).message}`
      );
    }
  }

  async fetchPacketById(
    packetId: string
  ): Promise<IPacketCorrelation | undefined> {
    this._checkInitialisedOrThrow();

    try {
      const doc = await this._packetCollection.findOne(
        { packetId },
        // Cached as JSON, an _id would come back as a string and make the
        // packet's next update fail.
        { projection: { _id: 0 } }
      );
      return doc ?? undefined;
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch packet ${packetId} - error: ${(e as Error).message}`
      );
    }
  }

  async storePacket(packet: IPacketCorrelation): Promise<void> {
    this._checkInitialisedOrThrow();

    try {
      await this._packetCollection.insertOne({ ...packet }, WRITE_OPTIONS);
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to store packet ${packet.packetId} - error: ${(e as Error).message}`
      );
    }
  }

  async updatePacket(packet: IPacketCorrelation): Promise<void> {
    this._checkInitialisedOrThrow();
    assertId(packet.packetId, 'packetId');

    try {
      await this._packetCollection.replaceOne(
        { packetId: packet.packetId },
        packet,
        { ...WRITE_OPTIONS, upsert: true }
      );
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to update packet ${packet.packetId} - error: ${(e as Error).message}`
      );
    }
  }

  async fetchPaymentSend(paymentId: string): Promise<IPaymentSend | undefined> {
    this._checkInitialisedOrThrow();

    try {
      const doc = await this._sendCollection.findOne(
        { paymentId },
        { projection: { _id: 0 } }
      );
      return doc ?? undefined;
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch the send of payment ${paymentId} - error: ${(e as Error).message}`
      );
    }
  }

  async savePaymentSend(send: IPaymentSend): Promise<void> {
    this._checkInitialisedOrThrow();
    assertId(send.paymentId, 'paymentId');

    // Replaces the send only as it was read: same revision, or none for a
    // new send and one saved before sends had revisions. A send saved since
    // matches nothing, and the upsert then collides with its paymentId.
    const conflict = () =>
      new PaymentSendConflict(
        `The send of payment ${send.paymentId} changed since it was read`
      );
    let matched: number;
    try {
      const result = await this._sendCollection.replaceOne(
        {
          paymentId: send.paymentId,
          revision:
            send.revision === undefined ? { $exists: false } : send.revision
        },
        {
          ...send,
          revision: (send.revision ?? 0) + 1,
          wakeAt: wakeAtOf(send)
        },
        { ...WRITE_OPTIONS, upsert: send.revision === undefined }
      );
      matched = result.matchedCount + result.upsertedCount;
    } catch (e) {
      if ((e as { code?: number }).code === DUPLICATE_KEY_ERROR_CODE) {
        throw conflict();
      }
      this._logger.error(e);
      throw new Error(
        `Unable to save the send of payment ${send.paymentId} - error: ${(e as Error).message}`
      );
    }
    if (matched === 0) throw conflict();
  }

  async fetchWakeablePaymentSends(
    now: Date,
    limit: number
  ): Promise<IPaymentSend[]> {
    this._checkInitialisedOrThrow();

    try {
      return await this._sendCollection
        .find(
          {
            state: 'SENDING',
            $or: [
              { wakeAt: { $lte: now } },
              // Saved before sends kept when they are due.
              {
                wakeAt: { $exists: false },
                $or: [
                  { retryAt: { $lte: now } },
                  { expiresAt: { $lte: now } },
                  // A packet in flight is lost. Packets' expiries are ISO
                  // strings, which sort as the times they name.
                  {
                    'inFlight.expiresAt': {
                      $lte: new Date(
                        now.getTime() - LOST_PACKET_GRACE_MS
                      ).toISOString()
                    }
                  }
                ]
              }
            ]
          },
          { projection: { _id: 0 } }
        )
        // The longest due first, so that none waits behind the rest.
        .sort({ wakeAt: 1 })
        .limit(limit)
        .toArray();
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch the sends waiting on the clock - error: ${(e as Error).message}`
      );
    }
  }

  async fetchLateFulfilledPackets(
    peerId: string,
    since: Date
  ): Promise<IPacketCorrelation[]> {
    this._checkInitialisedOrThrow();

    try {
      return await this._packetCollection
        .find(
          { peerId, lateFulfilledAt: { $gte: since } },
          { projection: { _id: 0 } }
        )
        .sort({ lateFulfilledAt: 1 })
        .toArray();
    } catch (e) {
      this._logger.error(e);
      throw new Error(
        `Unable to fetch late-fulfilled packets of peer ${peerId} - error: ${(e as Error).message}`
      );
    }
  }

  private _peerDocToPeer(doc: IPeer & { _id?: unknown }): IPeer {
    return {
      peerId: doc.peerId,
      http: doc.http,
      isActive: doc.isActive,
      packetCorrelations: doc.packetCorrelations
    };
  }
}
