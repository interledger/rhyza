import {
  KafkaConsumer,
  KafkaProducer,
  KafkaBuilder,
  PinoLogger,
  MessageSerializationFactory
} from 'implementations-lib';
import {
  MongoDbGrantRepo,
  PalSpcAccountAdapter,
  WalletAddressAdapter
} from 'auth-implementations-lib';
import {
  DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS,
  DEFAULT_GRANT_CONTINUE_WAIT_SECONDS,
  GrantAggregate
} from 'auth-domain-lib';
import { PalClient } from 'pal-client-lib';
import { PaymentsClient } from 'payments-client-lib';
import { AuthCommandHandler } from './cmd-handler';
import process from 'process';
import crypto from 'crypto';
import { ILogger } from 'common-types-lib';

const BC_NAME = 'AUTH';
const APP_NAME = `${BC_NAME}_CMD_HANDER_SVC`;
const INSTANCE_ID = `${APP_NAME}_${crypto.randomUUID()}`;

const KAFKA_URL = process.env['KAFKA_URL'] || 'localhost:9092';
const MONGODB_URL = process.env['MONGODB_URL'] || 'mongodb://localhost:27017';
const PAL_GRPC_URL = process.env['PAL_GRPC_URL'] || 'localhost:50051';
const PAYMENTS_GRPC_URL = process.env['PAYMENTS_GRPC_URL'] || 'localhost:50052';
const OPEN_PAYMENTS_RESOURCE_SERVICE_URL =
  process.env['OPEN_PAYMENTS_RESOURCE_SERVICE_URL'] || 'http://localhost:3002';
// Commands are handled in batches, so a slow lookup would hold up other grants.
const SPC_LOOKUP_CALL_TIMEOUT_MS = 1_000;
const SPC_INSTRUMENT_ICON = process.env['SPC_INSTRUMENT_ICON'] || undefined;
const CONSUMER_BATCH_SIZE =
  (process.env['CONSUMER_BATCH_SIZE'] &&
    parseInt(process.env['CONSUMER_BATCH_SIZE'])) ||
  250;
const CONSUMER_BATCH_TIMEOUT_MS =
  (process.env['CONSUMER_BATCH_TIMEOUT_MS'] &&
    parseInt(process.env['CONSUMER_BATCH_TIMEOUT_MS'])) ||
  50;
const ACCESS_TOKEN_EXPIRY_SECONDS =
  (process.env['ACCESS_TOKEN_EXPIRY_SECONDS'] &&
    parseInt(process.env['ACCESS_TOKEN_EXPIRY_SECONDS'])) ||
  DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS;
const GRANT_CONTINUE_WAIT_SECONDS =
  (process.env['GRANT_CONTINUE_WAIT_SECONDS'] &&
    parseInt(process.env['GRANT_CONTINUE_WAIT_SECONDS'])) ||
  DEFAULT_GRANT_CONTINUE_WAIT_SECONDS;

export class AuthCommandHandlerService {
  private static _logger: ILogger;
  private static commandHandler: AuthCommandHandler;
  private static msgProducer: KafkaProducer;
  private static msgConsumer: KafkaConsumer;
  private static repo: MongoDbGrantRepo;
  private static palClient: PalClient;
  private static paymentsClient: PaymentsClient;

  static async start(): Promise<void> {
    this._logger = new PinoLogger({
      bcName: BC_NAME,
      appName: APP_NAME,
      instanceId: INSTANCE_ID
    });

    const kafkaBuilder = new KafkaBuilder()
      .withLogger(this._logger.child('kafka'))
      .withBrokerList(KAFKA_URL)
      .withClientId(INSTANCE_ID)
      .withSerializerFactory(MessageSerializationFactory.instance());

    this.repo = new MongoDbGrantRepo(
      MONGODB_URL,
      this._logger.child('grant-repo')
    );
    await this.repo.init();

    const walletAddressAdapter = new WalletAddressAdapter();

    // Only used to offer SPC, so don't wait for these to be up.
    this.palClient = new PalClient(
      PAL_GRPC_URL,
      undefined,
      SPC_LOOKUP_CALL_TIMEOUT_MS
    );
    this.paymentsClient = new PaymentsClient(
      PAYMENTS_GRPC_URL,
      undefined,
      undefined,
      SPC_LOOKUP_CALL_TIMEOUT_MS
    );

    const aggregate = new GrantAggregate(
      this.repo,
      walletAddressAdapter,
      this._logger,
      ACCESS_TOKEN_EXPIRY_SECONDS,
      GRANT_CONTINUE_WAIT_SECONDS,
      new PalSpcAccountAdapter(
        this.palClient,
        this.paymentsClient,
        OPEN_PAYMENTS_RESOURCE_SERVICE_URL,
        this._logger.child('spc-account-adapter')
      ),
      SPC_INSTRUMENT_ICON
    );

    this.msgProducer = kafkaBuilder.buildProducer({});
    await this.msgProducer.connect();

    this.msgConsumer = kafkaBuilder.buildConsumer({
      consumerGroupId: `auth-cmd-handler`,
      batchSize: CONSUMER_BATCH_SIZE,
      batchTimeoutMs: CONSUMER_BATCH_TIMEOUT_MS
    });

    this.commandHandler = new AuthCommandHandler(
      this.msgConsumer,
      this.msgProducer,
      aggregate,
      this._logger.child('command-handler')
    );
    await this.commandHandler.start();
  }

  static async stop(): Promise<void> {
    await this.commandHandler.stop();
    await this.msgProducer.disconnect();
    await this.repo.destroy();
    await this.palClient.disconnect();
    await this.paymentsClient.disconnect();
  }
}
