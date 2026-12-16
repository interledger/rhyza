import { ILogger, IMessageConsumer, IMessageProducer } from 'common-types-lib';
import { isValidIlpAddress } from 'ilp-public-types-lib';
import {
  KafkaBuilder,
  MessageSerializationFactory,
  PinoLogger
} from 'implementations-lib';
import {
  DEFAULT_MAX_PACKETS_IN_FLIGHT,
  IlpPeerAggregate,
  IPeer,
  IPeeringClient,
  IPeerRepository
} from 'ilp-domain-lib';
import {
  CachedPeerRepository,
  InMemoryPeerRepository,
  KafkaPeeringClient,
  createResolveStreamCredentials,
  createStreamServer,
  requireStreamServerSecret
} from 'ilp-implementations-lib';
import { IlpCommandHandler } from './cmd-handler';
import { PaymentSendTimer } from './send-timer';

const KAFKA_URL = process.env['KAFKA_URL'] || 'localhost:9093';
const MONGODB_URL = process.env['MONGODB_URL'] || 'mongodb://localhost:27017';
const REDIS_URL = process.env['REDIS_URL'];
const CONSUMER_GROUP_ID = 'ilp-command-handler';
const ILP_ADDRESS = process.env['ILP_ADDRESS'] || 'private.rhyza';
// How the packetizing sender paces a payment (RZB-2).
const MAX_PACKETS_IN_FLIGHT = positiveIntFromEnv(
  'ILP_MAX_PACKETS_IN_FLIGHT',
  DEFAULT_MAX_PACKETS_IN_FLIGHT
);
const SEND_TIMER_INTERVAL_MS = positiveIntFromEnv(
  'ILP_SEND_TIMER_INTERVAL_MS',
  1_000
);
const SEND_TIMER_LIMIT = 100;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, not ${raw}`);
  }
  return value;
}

export class IlpCommandHandlerService {
  private static _logger: ILogger;
  private static _producer: IMessageProducer;
  private static _consumer: IMessageConsumer;
  private static _commandHandler: IlpCommandHandler;
  private static _peerRepo?: CachedPeerRepository;
  private static _sendTimer?: PaymentSendTimer;

  static async start(deps?: {
    logger?: ILogger;
    producer?: IMessageProducer;
    consumer?: IMessageConsumer;
    peeringClient?: IPeeringClient;
    peerRepo?: IPeerRepository;
    // Only used by tests / seeding InMemoryPeerRepository
    seedPeers?: IPeer[];
  }): Promise<void> {
    this._logger = deps?.logger ?? new PinoLogger();
    this._logger.info('Starting IlpCommandHandlerService...');

    if (!isValidIlpAddress(ILP_ADDRESS)) {
      const message = `ILP_ADDRESS is not a valid ILP address: ${ILP_ADDRESS}`;
      this._logger.error(message);
      throw new Error(message);
    }

    let serverSecret: Buffer;
    try {
      serverSecret = requireStreamServerSecret();
    } catch (err) {
      this._logger.error((err as Error).message);
      throw err;
    }

    let producer = deps?.producer;
    let consumer = deps?.consumer;

    if (!producer || !consumer) {
      const kafkaBuilder = new KafkaBuilder()
        .withBrokerList(KAFKA_URL)
        .withClientId(`ILP_CMD_HANDLER_SVC_${crypto.randomUUID()}`)
        .withSerializerFactory(MessageSerializationFactory.instance())
        .withLogger(this._logger);

      producer = producer ?? kafkaBuilder.buildProducer({});
      consumer =
        consumer ??
        kafkaBuilder.buildConsumer({
          consumerGroupId: CONSUMER_GROUP_ID,
          // A failed command makes Kafka deliver its whole batch again, and
          // most ILP commands are not safe to run twice.
          batchSize: 1
        });
    }
    this._producer = producer;
    this._consumer = consumer;

    await this._producer.connect();

    let peerRepo: IPeerRepository;
    if (deps?.peerRepo) {
      peerRepo = deps.peerRepo;
    } else if (deps?.seedPeers) {
      peerRepo = new InMemoryPeerRepository(deps.seedPeers);
    } else {
      this._peerRepo = await CachedPeerRepository.connect(
        MONGODB_URL,
        this._logger,
        REDIS_URL
      );
      peerRepo = this._peerRepo;
    }

    const peeringClient =
      deps?.peeringClient ??
      new KafkaPeeringClient(this._producer, this._logger);
    const streamServer = createStreamServer({
      serverSecret,
      serverAddress: ILP_ADDRESS
    });
    const resolveStreamCredentials = createResolveStreamCredentials({
      streamServer,
      serverSecret,
      serverAddress: ILP_ADDRESS
    });
    const aggregate = new IlpPeerAggregate(
      peerRepo,
      peeringClient,
      resolveStreamCredentials,
      streamServer,
      ILP_ADDRESS,
      { maxPacketsInFlight: MAX_PACKETS_IN_FLIGHT }
    );

    this._commandHandler = new IlpCommandHandler(
      this._consumer,
      this._producer,
      aggregate,
      this._logger
    );
    await this._commandHandler.start();

    this._sendTimer = new PaymentSendTimer(
      peerRepo,
      this._producer,
      this._logger,
      { intervalMs: SEND_TIMER_INTERVAL_MS, limit: SEND_TIMER_LIMIT }
    );
    this._sendTimer.start();

    this._logger.info('IlpCommandHandlerService ready to receive commands');
  }

  static async stop(): Promise<void> {
    this._sendTimer?.stop();
    this._sendTimer = undefined;
    if (this._commandHandler) {
      await this._commandHandler.stop();
    }
    if (this._producer) {
      await this._producer.disconnect();
    }
    if (this._peerRepo) {
      await this._peerRepo.disconnect();
      this._peerRepo = undefined;
    }
  }
}
