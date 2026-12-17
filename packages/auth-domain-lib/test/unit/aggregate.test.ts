import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { KeyLike } from 'crypto';
import { IMessage, NullLogger } from 'common-types-lib';
import {
  createHeaders,
  generateTestKeys
} from '@interledger/http-signature-utils';

import { GrantAggregate } from '../../src/grant/aggregate';
import {
  DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS,
  DEFAULT_GRANT_CONTINUE_WAIT_SECONDS,
  GrantEntity
} from '../../src/grant/entity';
import {
  AcceptInteractionCmd,
  AdminRevokeGrantCmd,
  ContinueGrantCmd,
  CreateGrantCmd,
  CreateGrantCmdPayload,
  IntrospectTokenCmd,
  IntrospectTokenCmdPayload,
  StartInteractionCmd,
  FinishInteractionCmd,
  RejectInteractionCmd,
  RevokeGrantCmd,
  RevokeTokenCmd,
  RotateTokenCmd,
  ValidateOutgoingPaymentGrantLimitCmd,
  RevertGrantSpentAmountCmd
} from '../../src/commands';
import {
  GrantCreatedEvent,
  GrantCreateFailedEvent,
  GrantContinuedEvent,
  GrantContinueFailedEvent,
  GrantRevokedEvent,
  GrantRevokeFailedEvent,
  TokenIntrospectedEvent,
  TokenIntrospectionFailedEvent,
  GrantInteractionChoiceFailedEvent,
  GrantInteractionChoiceHandledEvent,
  TokenRevokedEvent,
  TokenRevokeFailedEvent,
  TokenRotatedEvent,
  TokenRotationFailedEvent,
  GrantInteractionStartedEvent,
  GrantInteractionStartFailedEvent,
  GrantInteractionFinishedEvent,
  GrantInteractionFinishFailedEvent,
  OutgoingPaymentGrantLimitValidatedEvent,
  OutgoingPaymentGrantLimitValidationFailedEvent,
  RevertedGrantSpentAmountEvent,
  RevertGrantSpentAmountFailedEvent
} from '../../src/grant/events';
import {
  AccessAction,
  AccessType,
  GrantState,
  IAccessLimit,
  IGrant,
  InteractionState
} from '../../src/grant/interfaces';
import {
  MockGrantRepo,
  MockSpcAccountService,
  MockWalletAddressService,
  SignOptions,
  SpcAuthenticator
} from './mocks';

const REQUEST_URL = 'https://auth.example/create';
const REQUEST_METHOD = 'POST';
const REQUEST_BODY = '{}';

// Signs the fixed request url/method/body with the given key, returning the
// resulting headers lower-cased the way they'd arrive on an incoming request.
async function signRequest(
  privateKey: KeyLike,
  keyId: string
): Promise<Record<string, string>> {
  const request = {
    url: REQUEST_URL,
    method: REQUEST_METHOD,
    body: REQUEST_BODY,
    headers: {} as Record<string, string>
  };
  const signatureHeaders = await createHeaders({ request, privateKey, keyId });
  const headers = { ...request.headers, ...signatureHeaders };
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );
}

async function signedSignatureData(
  privateKey: KeyLike,
  kid: string
): Promise<CreateGrantCmdPayload['signatureData']> {
  return {
    url: REQUEST_URL,
    method: REQUEST_METHOD,
    body: REQUEST_BODY,
    headers: await signRequest(privateKey, kid),
    kid
  };
}

async function makeCreateGrantCmd(
  overrides: Partial<CreateGrantCmdPayload> = {},
  requestId: string = randomUUID()
): Promise<CreateGrantCmd> {
  const keys = generateTestKeys();

  return new CreateGrantCmd(
    {
      id: randomUUID(),
      client: JSON.stringify(keys.publicKey),
      signatureData: await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      ),
      access: [
        {
          type: AccessType.INCOMING_PAYMENT,
          actions: [AccessAction.CREATE, AccessAction.READ]
        }
      ],
      ...overrides
    },
    requestId
  );
}

async function makeInteractiveGrantCmd(
  walletAddressService: MockWalletAddressService,
  overrides: Partial<CreateGrantCmdPayload> = {}
): Promise<CreateGrantCmd> {
  const keys = generateTestKeys();
  const walletAddress = `https://wallet.example/${randomUUID()}`;
  walletAddressService.setKeys(walletAddress, [keys.publicKey]);
  walletAddressService.setPublicName(walletAddress, 'Test Client');

  return makeCreateGrantCmd({
    client: walletAddress,
    signatureData: await signedSignatureData(
      keys.privateKey,
      keys.publicKey.kid
    ),
    access: [
      { type: AccessType.OUTGOING_PAYMENT, actions: [AccessAction.CREATE] }
    ],
    interact: { start: ['REDIRECT'] },
    ...overrides
  });
}

type TestKeys = ReturnType<typeof generateTestKeys>;

// Signs the introspection request with the given keys, or with a fresh
// (unknown to any grant) key pair when none are given.
async function makeIntrospectTokenCmd(
  payload: Partial<Omit<IntrospectTokenCmdPayload, 'signatureData'>> &
    Pick<IntrospectTokenCmdPayload, 'id' | 'tokenValue'>,
  keys: TestKeys = generateTestKeys(),
  requestId: string = randomUUID()
): Promise<IntrospectTokenCmd> {
  return new IntrospectTokenCmd(
    {
      ...payload,
      signatureData: await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      )
    },
    requestId
  );
}

function generateNonce(): string {
  return randomBytes(16).toString('hex').toUpperCase();
}

describe('GrantAggregate.handleBatch', () => {
  let repo: MockGrantRepo;
  let walletAddressService: MockWalletAddressService;
  let aggregate: GrantAggregate;
  let logger: NullLogger;

  beforeEach(() => {
    repo = new MockGrantRepo();
    logger = new NullLogger();
    walletAddressService = new MockWalletAddressService();
    aggregate = new GrantAggregate(repo, walletAddressService, logger);
  });

  afterEach(() => {
    mock.restoreAll();
  });

  describe('handleBatch', async () => {
    async function createIssuedGrant({
      useWalletAddress = false
    }: {
      useWalletAddress?: boolean;
    } = {}) {
      const keys = generateTestKeys();
      let client = JSON.stringify(keys.publicKey);
      if (useWalletAddress) {
        client = `https://wallet.example/${randomUUID()}`;
        walletAddressService.setKeys(client, [keys.publicKey]);
      }

      const createCmd = await makeCreateGrantCmd({
        client,
        signatureData: await signedSignatureData(
          keys.privateKey,
          keys.publicKey.kid
        )
      });
      const { events } = await aggregate.handleBatch([createCmd]);
      await aggregate.flush();

      const created = events[0] as GrantCreatedEvent;
      assert.ok(created.payload.accessTokenValue);
      assert.ok(created.payload.accessTokenManagementId);

      return {
        keys,
        grantId: created.payload.id,
        tokenValue: created.payload.accessTokenValue!,
        managementId: created.payload.accessTokenManagementId!
      };
    }

    it('logs an error when it processes an unknown command', async () => {
      const errorMock = mock.method(logger, 'error', () => {});

      const unknownCmd: IMessage = {
        msgDataFormat: 'JSON',
        msgType: 'COMMAND',
        msgId: randomUUID(),
        msgName: 'SomeUnknownCommand',
        msgTimestamp: Date.now(),
        msgTopic: 'auth-commands',
        msgKey: null,
        msgPartition: null,
        msgOffset: null,
        msgBatchId: null,
        payload: {}
      };

      await assert.doesNotReject(() => aggregate.handleBatch([unknownCmd]));

      assert.equal(errorMock.mock.callCount(), 1);
      assert.equal(
        errorMock.mock.calls[0].arguments[0],
        `Received unexpected command: ${unknownCmd.msgName}`
      );
    });

    describe('handleCreateGrantCommand', async () => {
      it('creates a non-interactive grant and issues an access token', async () => {
        const cmd = await makeCreateGrantCmd();
        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantCreatedEvent.name);
        const payload = (events[0] as GrantCreatedEvent).payload;
        assert.equal(payload.id, cmd.payload.id);
        assert.ok(payload.accessTokenValue);
        assert.ok(payload.accessTokenManagementId);
        assert.equal(payload.accessTokenExpiresInSeconds, 600);
        assert.ok(payload.continueId);
        assert.ok(payload.continueToken);
        assert.equal(payload.interactionNonce, undefined);
        assert.deepEqual(payload.access, cmd.payload.access);
      });

      it('issues the access token with the configured expiry', async () => {
        aggregate = new GrantAggregate(repo, walletAddressService, logger, 30);
        const cmd = await makeCreateGrantCmd();
        const { events } = await aggregate.handleBatch([cmd]);
        await aggregate.flush();

        assert.equal(events[0].msgName, GrantCreatedEvent.name);
        const payload = (events[0] as GrantCreatedEvent).payload;
        assert.equal(payload.accessTokenExpiresInSeconds, 30);

        const stored = await repo.fetchById(cmd.payload.id);
        const token = stored?.accessTokens[0];
        assert.ok(token);
        assert.equal(token.expiresInSeconds, 30);
        assert.equal(
          token.expiresAt.getTime() - token.createdAt.getTime(),
          30_000
        );
      });

      it('creates an interactive grant pending continuation for OUTGOING_PAYMENT access', async () => {
        const cmd = await makeInteractiveGrantCmd(walletAddressService);
        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantCreatedEvent.name);
        const payload = (events[0] as GrantCreatedEvent).payload;
        assert.ok(payload.continueId);
        assert.ok(payload.continueToken);
        assert.ok(payload.interactionNonce);
        assert.equal(
          payload.continueWaitSeconds,
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS
        );
        assert.equal(payload.accessTokenValue, undefined);
        assert.equal(payload.accessTokenManagementId, undefined);
        assert.equal(payload.accessTokenExpiresInSeconds, undefined);
      });

      describe('interactive grant input validation', () => {
        it('fails with InvalidGrantInputError when the client is a raw JWK', async () => {
          const cmd = await makeCreateGrantCmd({
            access: [
              {
                type: AccessType.OUTGOING_PAYMENT,
                actions: [AccessAction.CREATE]
              }
            ],
            interact: { start: ['REDIRECT'] }
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'InvalidGrantInputError');
          assert.equal(payload.grantId, cmd.payload.id);
        });

        it('fails with InvalidGrantInputError when startMethods is missing', async () => {
          const cmd = await makeInteractiveGrantCmd(walletAddressService, {
            interact: { start: [] }
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'InvalidGrantInputError');
          assert.equal(payload.grantId, cmd.payload.id);
        });

        it('fails with InvalidGrantInputError when a client name cannot be resolved for the wallet address', async () => {
          const keys = generateTestKeys();
          const walletAddress = 'https://wallet.example/no-public-name';
          walletAddressService.setKeys(walletAddress, [keys.publicKey]);

          const cmd = await makeCreateGrantCmd({
            client: walletAddress,
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            ),
            access: [
              {
                type: AccessType.OUTGOING_PAYMENT,
                actions: [AccessAction.CREATE]
              }
            ],
            interact: { start: ['REDIRECT'] }
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'InvalidGrantInputError');
          assert.equal(payload.grantId, cmd.payload.id);
        });
      });

      describe('client key provided through directed identity', () => {
        it('creates the grant when the provided key successfully validates the signature', async () => {
          const cmd = await makeCreateGrantCmd();
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreatedEvent.name);
          const payload = (events[0] as GrantCreatedEvent).payload;
          assert.equal(payload.id, cmd.payload.id);
        });

        it('fails with UnauthorizedRequestError when the provided key does not validate the signature', async () => {
          const clientKeys = generateTestKeys();
          const signerKeys = generateTestKeys();
          const cmd = await makeCreateGrantCmd({
            client: JSON.stringify(clientKeys.publicKey),
            signatureData: await signedSignatureData(
              signerKeys.privateKey,
              clientKeys.publicKey.kid
            )
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'UnauthorizedRequestError');
          assert.equal(payload.grantId, cmd.payload.id);
        });
      });

      describe('client key resolved via wallet address lookup', () => {
        it('resolves the client key and creates the grant', async () => {
          const keys = generateTestKeys();
          const walletAddress = 'https://wallet.example/alice';
          const kid = 'wallet-key';
          walletAddressService.setKeys(walletAddress, [
            { ...keys.publicKey, kid }
          ]);

          const cmd = await makeCreateGrantCmd({
            client: walletAddress,
            signatureData: await signedSignatureData(keys.privateKey, kid)
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreatedEvent.name);
          const payload = (events[0] as GrantCreatedEvent).payload;
          assert.equal(payload.id, cmd.payload.id);
        });

        it('fails with UnauthorizedRequestError when the wallet address has no matching key', async () => {
          const keys = generateTestKeys();
          const walletAddress = 'https://wallet.example/bob';
          walletAddressService.setKeys(walletAddress, [
            { ...keys.publicKey, kid: 'some-other-key' }
          ]);

          const cmd = await makeCreateGrantCmd({
            client: walletAddress,
            signatureData: await signedSignatureData(
              keys.privateKey,
              'wallet-key'
            )
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'UnauthorizedRequestError');
          assert.equal(payload.grantId, cmd.payload.id);
        });

        it('fails with UnauthorizedRequestError when the wallet address has no keys at all', async () => {
          const keys = generateTestKeys();
          const cmd = await makeCreateGrantCmd({
            client: 'https://wallet.example/nokeys',
            signatureData: await signedSignatureData(
              keys.privateKey,
              'wallet-key'
            )
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'UnauthorizedRequestError');
        });

        it('fails with UnauthorizedRequestError when the resolved key does not validate the signature', async () => {
          const signerKeys = generateTestKeys();
          const wrongKeys = generateTestKeys();
          const walletAddress = 'https://wallet.example/carol';
          const kid = 'wallet-key';
          walletAddressService.setKeys(walletAddress, [
            { ...wrongKeys.publicKey, kid }
          ]);

          const cmd = await makeCreateGrantCmd({
            client: walletAddress,
            signatureData: await signedSignatureData(signerKeys.privateKey, kid)
          });
          const { events } = await aggregate.handleBatch([cmd]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          const payload = (events[0] as GrantCreateFailedEvent).payload;
          assert.equal(payload.errorName, 'UnauthorizedRequestError');
          assert.equal(payload.grantId, cmd.payload.id);
        });
      });

      it('fails with DuplicateGrantError when a grant with the same id already exists', async () => {
        const id = randomUUID();

        await aggregate.handleBatch([await makeCreateGrantCmd({ id })]);

        const { events } = await aggregate.handleBatch([
          await makeCreateGrantCmd({ id })
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
        const payload = (events[0] as GrantCreateFailedEvent).payload;
        assert.equal(payload.errorName, 'DuplicateGrantError');
        assert.equal(payload.grantId, id);
      });

      describe('SPC', () => {
        const ALICE = 'https://wallet.example/alice';
        const access = {
          type: AccessType.OUTGOING_PAYMENT,
          actions: [AccessAction.CREATE],
          identifier: ALICE,
          limits: {
            receiver: 'https://wallet.example/incoming-payments/1',
            assetCode: 'USD',
            assetScale: 2,
            debitAmount: 500n
          }
        };
        const account = {
          displayName: 'Alice',
          assetCode: 'EUR',
          passkeys: [
            { credentialId: 'cred-1', rpId: 'wallet.example', publicKey: '' },
            { credentialId: 'cred-2', rpId: 'other.example', publicKey: '' },
            { credentialId: 'cred-3', rpId: 'wallet.example', publicKey: '' }
          ]
        };

        const spcOrigins = { origin: 'https://shop.example' };

        async function createSpcGrant(
          overrides: Partial<CreateGrantCmdPayload> = {},
          spcAccount: typeof account | undefined = account
        ) {
          const grantRepo = new MockGrantRepo();
          const wallets = new MockWalletAddressService();
          const accounts = new MockSpcAccountService();
          if (spcAccount) accounts.setAccount(ALICE, spcAccount);
          accounts.setPayeeName(access.limits.receiver, 'Bob');
          const spcAggregate = new GrantAggregate(
            grantRepo,
            wallets,
            new NullLogger(),
            undefined,
            undefined,
            accounts,
            'https://wallet.example/icon.png'
          );
          const cmd = await makeInteractiveGrantCmd(wallets, {
            access: [access],
            interact: { start: ['spc'], spc: spcOrigins },
            ...overrides
          });
          const { events } = await spcAggregate.handleBatch([cmd]);
          await spcAggregate.flush();
          return {
            event: events[0],
            stored: await grantRepo.fetchById(cmd.payload.id)
          };
        }

        it('offers the payment details with a challenge and stores them on the grant', async () => {
          const { event, stored } = await createSpcGrant();

          assert.equal(event.msgName, GrantCreatedEvent.name);
          const { spc } = (event as GrantCreatedEvent).payload;
          assert.ok(spc);
          const { challenge, expiresAt, ...details } = spc;
          assert.deepEqual(details, {
            rpId: 'wallet.example',
            credentialIds: ['cred-1', 'cred-3'],
            instrument: {
              displayName: 'Alice',
              icon: 'https://wallet.example/icon.png'
            },
            payeeName: 'Bob',
            payeeOrigin: 'https://shop.example',
            total: { currency: 'USD', value: '5.00' }
          });
          assert.equal(Buffer.from(challenge, 'base64url').length, 32);
          assert.ok(expiresAt.getTime() > Date.now());
          assert.deepEqual(stored?.spc, spc);
          assert.equal(stored?.state, GrantState.PENDING);
        });

        it('creates a new challenge for every grant', async () => {
          const [first, second] = await Promise.all([
            createSpcGrant(),
            createSpcGrant()
          ]);

          assert.notEqual(
            first.stored?.spc?.challenge,
            second.stored?.spc?.challenge
          );
        });

        it('does not look up SPC details when the client key is unknown', async () => {
          const wallets = new MockWalletAddressService();
          const accounts = new MockSpcAccountService();
          const spcAggregate = new GrantAggregate(
            new MockGrantRepo(),
            wallets,
            new NullLogger(),
            undefined,
            undefined,
            accounts
          );
          const cmd = await makeInteractiveGrantCmd(wallets, {
            access: [access],
            interact: { start: ['spc'], spc: spcOrigins }
          });
          wallets.setKeys(cmd.payload.client as string, []);

          const { events } = await spcAggregate.handleBatch([cmd]);

          assert.equal(events[0].msgName, GrantCreateFailedEvent.name);
          assert.deepEqual(accounts.lookups, []);
        });

        it('does not offer SPC when only the redirect is requested', async () => {
          const { stored } = await createSpcGrant({
            interact: { start: ['redirect'] }
          });

          assert.ok(stored);
          assert.equal(stored.spc, undefined);
        });

        it('stores the frame origin the client declared', async () => {
          const { stored } = await createSpcGrant({
            interact: {
              start: ['spc'],
              spc: { ...spcOrigins, frameOrigin: 'https://psp.example' }
            }
          });

          assert.equal(stored?.spc?.payeeOrigin, 'https://shop.example');
          assert.equal(stored?.spc?.frameOrigin, 'https://psp.example');
        });

        const badOrigins: [string, CreateGrantCmdPayload['interact']][] = [
          ['the client declares no origin', { start: ['spc'] }],
          [
            'the origin is not https',
            { start: ['spc'], spc: { origin: 'http://shop.example' } }
          ],
          [
            'the origin has a path',
            { start: ['spc'], spc: { origin: 'https://shop.example/checkout' } }
          ],
          [
            'the frame origin is not an origin',
            {
              start: ['spc'],
              spc: { ...spcOrigins, frameOrigin: 'https://psp.example/pay' }
            }
          ]
        ];

        for (const [reason, interact] of badOrigins) {
          it(`does not offer SPC when ${reason}`, async () => {
            const { event, stored } = await createSpcGrant({ interact });

            assert.equal(event.msgName, GrantCreateFailedEvent.name);
            assert.equal(stored, undefined);
          });
        }

        it('lets the client also read the payment', async () => {
          const { stored } = await createSpcGrant({
            access: [
              { ...access, actions: [AccessAction.CREATE, AccessAction.READ] }
            ]
          });

          assert.ok(stored?.spc);
        });

        const withActions = (...actions: AccessAction[]) => ({
          access: [{ ...access, actions }]
        });
        const { debitAmount, ...noAmount } = access.limits;
        const withLimits = (limits: object) => ({
          access: [{ ...access, limits: { ...noAmount, ...limits } as never }]
        });

        it('offers SPC without a payee name when the name of the receiver is not known', async () => {
          const { event, stored } = await createSpcGrant(
            withLimits({
              debitAmount,
              receiver: 'https://other.example/incoming-payments/1'
            })
          );

          assert.equal(event.msgName, GrantCreatedEvent.name);
          const spc = stored?.spc;
          assert.ok(spc);
          assert.equal(spc.payeeOrigin, 'https://shop.example');
          assert.ok(!('payeeName' in spc));
        });

        const offered: [string, Partial<CreateGrantCmdPayload>, object][] = [
          [
            'the grant has no receiver',
            withLimits({ debitAmount, receiver: '' }),
            { displayName: 'Alice', total: { currency: 'USD', value: '5.00' } }
          ],
          [
            'the grant has no limits',
            { access: [{ ...access, limits: undefined }] },
            {
              displayName: 'Alice · no amount limit',
              total: { currency: 'EUR', value: '0' }
            }
          ]
        ];

        for (const [reason, overrides, expected] of offered) {
          it(`offers SPC without a payee name when ${reason}`, async () => {
            const { stored } = await createSpcGrant(overrides);

            const spc = stored?.spc;
            assert.ok(spc);
            assert.ok(!('payeeName' in spc));
            assert.equal(spc.payeeOrigin, 'https://shop.example');
            assert.deepEqual(
              { displayName: spc.instrument.displayName, total: spc.total },
              expected
            );
          });
        }

        it('offers SPC when the grant also reads and lists its payments', async () => {
          const { stored } = await createSpcGrant(
            withActions(
              AccessAction.CREATE,
              AccessAction.READ,
              AccessAction.LIST
            )
          );

          assert.ok(stored?.spc);
        });

        it('offers SPC when the grant also has non-interactive access items', async () => {
          const { stored } = await createSpcGrant({
            access: [
              {
                type: AccessType.QUOTE,
                actions: [AccessAction.CREATE, AccessAction.READ]
              },
              access,
              {
                type: AccessType.INCOMING_PAYMENT,
                actions: [AccessAction.READ_ALL]
              }
            ]
          });

          const spc = stored?.spc;
          assert.ok(spc);
          assert.equal(spc.payeeName, 'Bob');
          assert.deepEqual(spc.total, { currency: 'USD', value: '5.00' });
        });

        const terms: [string, object, object, string][] = [
          [
            'a recurring debit amount',
            { debitAmount, interval: 'R12/2026-01-01T00:00:00Z/P1M' },
            { currency: 'USD', value: '5.00' },
            'Alice · 5.00 USD per month, 12 times'
          ],
          [
            'only a receive amount',
            { receiveAmount: 500n },
            { currency: 'USD', value: '5.00' },
            'Alice · receiver gets 5.00 USD, fees may apply'
          ],
          [
            'a recurring receive amount',
            { receiveAmount: 500n, interval: 'R/2026-01-01T00:00:00Z/P1W' },
            { currency: 'USD', value: '5.00' },
            'Alice · receiver gets 5.00 USD per week, fees may apply'
          ],
          [
            'no amount limit',
            { assetCode: '', assetScale: 0 },
            { currency: 'EUR', value: '0' },
            'Alice · no amount limit'
          ]
        ];

        for (const [grantKind, limits, total, displayName] of terms) {
          it(`shows the terms in the display name for ${grantKind}`, async () => {
            const { stored } = await createSpcGrant(withLimits(limits));

            assert.equal(stored?.spc?.instrument.displayName, displayName);
            assert.deepEqual(stored?.spc?.total, total);
          });
        }

        const refused: [
          string,
          Partial<CreateGrantCmdPayload>,
          typeof account?
        ][] = [
          [
            'the grant has another outgoing payment item',
            {
              access: [
                access,
                { ...access, identifier: 'https://wallet.example/carol' }
              ]
            }
          ],
          [
            'the grant asks for a subject',
            { subjectIds: [{ format: 'uri', id: ALICE }] }
          ],
          [
            'the grant is not for an outgoing payment',
            {
              access: [
                {
                  type: AccessType.INCOMING_PAYMENT,
                  actions: [AccessAction.CREATE]
                }
              ]
            }
          ],
          [
            'the grant also lists payments of other clients',
            withActions(AccessAction.CREATE, AccessAction.LIST_ALL)
          ],
          [
            'the grant also reads payments of other clients',
            withActions(AccessAction.CREATE, AccessAction.READ_ALL)
          ],
          [
            'the grant does not create a payment',
            withActions(AccessAction.READ)
          ],
          [
            'the interval cannot be described',
            withLimits({
              debitAmount,
              interval: 'R/2026-01-01T00:00:00Z/P1M2D'
            })
          ],
          [
            'the asset is not a 3-letter currency',
            withLimits({ debitAmount, assetCode: 'USDC' })
          ],
          [
            'the payer has no active passkeys',
            {},
            { displayName: 'Alice', assetCode: 'EUR', passkeys: [] }
          ]
        ];

        for (const [reason, overrides, spcAccount] of refused) {
          it(`falls back to the redirect when ${reason}`, async () => {
            const { event, stored } = await createSpcGrant(
              {
                ...overrides,
                interact: { start: ['spc', 'redirect'], spc: spcOrigins }
              },
              spcAccount
            );

            assert.equal(event.msgName, GrantCreatedEvent.name);
            assert.ok(stored);
            assert.equal(stored.spc, undefined);
          });

          it(`fails an SPC-only request when ${reason}`, async () => {
            const { event, stored } = await createSpcGrant(
              overrides,
              spcAccount
            );

            assert.equal(event.msgName, GrantCreateFailedEvent.name);
            assert.equal(
              (event as GrantCreateFailedEvent).payload.errorName,
              'InvalidInteractionError'
            );
            assert.equal(stored, undefined);
          });
        }

        it('does not let an SPC-only grant start a redirect interaction', async () => {
          const { stored } = await createSpcGrant();
          assert.ok(stored);

          assert.throws(
            () => GrantEntity.fromObject(stored).startInteraction(),
            {
              name: 'InvalidInteractionError'
            }
          );
        });
      });

      it('carries subjectIds through to the created grant event', async () => {
        const subjectIds = [{ format: 'email', id: 'alice@example.com' }];
        const cmd = await makeCreateGrantCmd({ subjectIds });
        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events[0].msgName, GrantCreatedEvent.name);
        const payload = (events[0] as GrantCreatedEvent).payload;
        assert.deepEqual(payload.subjectIds, subjectIds);
      });
    });

    describe('continuing with an SPC assertion', () => {
      const ALICE = 'https://wallet.example/alice';

      async function setup(
        start: string[] = ['spc', 'redirect'],
        finishUri: string | undefined = 'https://shop.example/return',
        continueWaitSeconds?: number,
        payeeName: string | null = 'Bob'
      ) {
        const authenticator = new SpcAuthenticator('cred1', 'wallet.example');
        const accounts = new MockSpcAccountService();
        accounts.setAccount(ALICE, {
          displayName: 'Alice',
          assetCode: 'USD',
          passkeys: [authenticator.passkey]
        });
        const grants = new MockGrantRepo();
        const wallets = new MockWalletAddressService();
        const keys = generateTestKeys();
        const client = 'https://wallet.example/shop';
        wallets.setKeys(client, [keys.publicKey]);
        wallets.setPublicName(client, 'Shop');
        if (payeeName) {
          accounts.setPayeeName(
            'https://wallet.example/incoming-payments/1',
            payeeName
          );
        }
        const spcAggregate = new GrantAggregate(
          grants,
          wallets,
          new NullLogger(),
          undefined,
          continueWaitSeconds,
          accounts
        );
        const signatureData = await signedSignatureData(
          keys.privateKey,
          keys.publicKey.kid
        );

        const { events } = await spcAggregate.handleBatch([
          await makeCreateGrantCmd({
            client,
            signatureData,
            access: [
              {
                type: AccessType.OUTGOING_PAYMENT,
                actions: [AccessAction.CREATE],
                identifier: ALICE,
                limits: {
                  receiver: 'https://wallet.example/incoming-payments/1',
                  assetCode: 'USD',
                  assetScale: 2,
                  debitAmount: 500n
                }
              }
            ],
            interact: {
              start,
              spc: { origin: 'https://shop.example' },
              ...(finishUri && {
                finish: { method: 'redirect', uri: finishUri, nonce: 'nonce' }
              })
            }
          })
        ]);
        await spcAggregate.flush();
        const created = (events[0] as GrantCreatedEvent).payload;
        assert.ok(created.spc);
        const spc = created.spc;

        return {
          id: created.id,
          grants,
          accounts,
          passkey: authenticator.passkey,
          aggregate: spcAggregate,
          stored: () => grants.fetchById(created.id),
          pollCmd: () =>
            new ContinueGrantCmd(
              {
                id: created.id,
                continueId: created.continueId!,
                continueToken: created.continueToken!,
                signatureData
              },
              randomUUID()
            ),
          continueCmd: (options: SignOptions = {}, continueToken?: string) =>
            new ContinueGrantCmd(
              {
                id: created.id,
                continueId: created.continueId!,
                continueToken: continueToken ?? created.continueToken!,
                spcAssertion: authenticator.sign(spc, options),
                signatureData
              },
              randomUUID()
            )
        };
      }

      function assertInvalidInteraction(event: IMessage) {
        assert.equal(event.msgName, GrantContinueFailedEvent.name);
        assert.equal(
          (event as GrantContinueFailedEvent).payload.errorName,
          'InvalidInteractionError'
        );
      }

      for (const start of [['spc'], ['spc', 'redirect']]) {
        it(`issues an access token without waiting for a grant with start [${start}]`, async () => {
          const spc = await setup(
            start,
            start.includes('redirect') ? undefined : ''
          );

          const { events } = await spc.aggregate.handleBatch([
            spc.continueCmd()
          ]);
          await spc.aggregate.flush();

          assert.equal(events[0].msgName, GrantContinuedEvent.name);
          const { payload } = events[0] as GrantContinuedEvent;
          assert.equal(payload.state, GrantState.ISSUED);
          assert.ok(payload.accessTokenValue);
          const grant = await spc.stored();
          assert.equal(grant?.state, GrantState.ISSUED);
          assert.equal(grant?.accessTokens.length, 1);
        });
      }

      describe('for a grant offered without a payee name', () => {
        const setupWithoutPayeeName = () =>
          setup(['spc', 'redirect'], undefined, undefined, null);

        it('issues an access token', async () => {
          const spc = await setupWithoutPayeeName();
          const offered = (await spc.stored())?.spc;
          assert.ok(offered);
          assert.ok(!('payeeName' in offered));

          const { events } = await spc.aggregate.handleBatch([
            spc.continueCmd()
          ]);
          await spc.aggregate.flush();

          assert.equal(events[0].msgName, GrantContinuedEvent.name);
          const grant = await spc.stored();
          assert.equal(grant?.state, GrantState.ISSUED);
        });

        it('rejects an assertion that shows a payee name', async () => {
          const spc = await setupWithoutPayeeName();

          const { events } = await spc.aggregate.handleBatch([
            spc.continueCmd({ payment: { payeeName: 'Bob' } })
          ]);
          await spc.aggregate.flush();

          assertInvalidInteraction(events[0]);
          assert.equal((await spc.stored())?.state, GrantState.PENDING);
        });
      });

      it('uses up the challenge on a failed attempt but keeps the redirect', async () => {
        const spc = await setup();

        const failed = await spc.aggregate.handleBatch([
          spc.continueCmd({ payment: { payeeName: 'Other' } })
        ]);
        await spc.aggregate.flush();
        const retried = await spc.aggregate.handleBatch([spc.continueCmd()]);
        await spc.aggregate.flush();

        assertInvalidInteraction(failed.events[0]);
        assertInvalidInteraction(retried.events[0]);
        const grant = await spc.stored();
        assert.ok(grant);
        assert.equal(grant.state, GrantState.PENDING);
        assert.equal(grant.accessTokens.length, 0);
        assert.ok(GrantEntity.fromObject(grant).startInteraction());
      });

      it('accepts an assertion once when it is sent twice in a batch', async () => {
        const spc = await setup();

        const { events } = await spc.aggregate.handleBatch([
          spc.continueCmd(),
          spc.continueCmd()
        ]);
        await spc.aggregate.flush();

        assert.deepEqual(
          events.map((event) => event.msgName),
          [GrantContinuedEvent.name, GrantContinueFailedEvent.name]
        );
        assert.equal((await spc.stored())?.accessTokens.length, 1);
      });

      it('keeps the challenge when the client polls first', async () => {
        const spc = await setup(['spc'], '', 0);

        const polled = await spc.aggregate.handleBatch([spc.pollCmd()]);
        await spc.aggregate.flush();
        assert.equal(polled.events[0].msgName, GrantContinuedEvent.name);
        const { continueId, continueToken } = (
          polled.events[0] as GrantContinuedEvent
        ).payload;
        const cmd = spc.continueCmd();
        Object.assign(cmd.payload, { continueId, continueToken });
        const { events } = await spc.aggregate.handleBatch([cmd]);

        assert.equal(events[0].msgName, GrantContinuedEvent.name);
        assert.ok((events[0] as GrantContinuedEvent).payload.accessTokenValue);
      });

      it('rejects an expired challenge', async (context) => {
        const spc = await setup();
        const cmd = spc.continueCmd();
        context.mock.timers.enable({
          apis: ['Date'],
          now: Date.now() + 601_000
        });

        const { events } = await spc.aggregate.handleBatch([cmd]);

        assertInvalidInteraction(events[0]);
      });

      it('only accepts the origin the client declared', async () => {
        const spc = await setup();

        const { events } = await spc.aggregate.handleBatch([
          spc.continueCmd({ origin: 'https://evil.example' })
        ]);

        assertInvalidInteraction(events[0]);
      });

      it('rejects a passkey that was revoked after it was offered', async () => {
        const spc = await setup();
        spc.accounts.setAccount(ALICE, {
          displayName: 'Alice',
          assetCode: 'USD',
          passkeys: []
        });

        const { events } = await spc.aggregate.handleBatch([spc.continueCmd()]);

        assertInvalidInteraction(events[0]);
      });

      it('does not use up the challenge when the passkeys or the continue token are unavailable', async () => {
        const spc = await setup();
        const lookup = mock.method(
          spc.accounts,
          'getSpcAccount',
          async () => undefined
        );
        const unavailable = await spc.aggregate.handleBatch([
          spc.continueCmd()
        ]);
        await spc.aggregate.flush();
        lookup.mock.restore();
        const wrongToken = await spc.aggregate.handleBatch([
          spc.continueCmd({}, 'wrong')
        ]);
        await spc.aggregate.flush();

        const retried = await spc.aggregate.handleBatch([spc.continueCmd()]);

        assertInvalidInteraction(unavailable.events[0]);
        assert.equal(
          (wrongToken.events[0] as GrantContinueFailedEvent).payload.errorName,
          'InvalidContinuationError'
        );
        assert.equal(retried.events[0].msgName, GrantContinuedEvent.name);
      });
      it('rejects a wrong continue token before checking for SPC', async () => {
        const spc = await setup();
        mock.method(spc.accounts, 'getSpcAccount', async () => undefined);

        const { events } = await spc.aggregate.handleBatch([
          spc.continueCmd({}, 'wrong')
        ]);

        assert.equal(
          (events[0] as GrantContinueFailedEvent).payload.errorName,
          'InvalidContinuationError'
        );
      });

      it('rejects an assertion after the RO rejected the grant in the redirect', async () => {
        const spc = await setup();
        await spc.aggregate.handleBatch([
          new StartInteractionCmd({ id: spc.id }, randomUUID())
        ]);
        await spc.aggregate.flush();
        await spc.aggregate.handleBatch([
          new RejectInteractionCmd({ id: spc.id }, randomUUID())
        ]);
        await spc.aggregate.flush();

        const { events } = await spc.aggregate.handleBatch([spc.continueCmd()]);
        await spc.aggregate.flush();

        assertInvalidInteraction(events[0]);
        const grant = await spc.stored();
        assert.equal(grant?.state, GrantState.PENDING);
        assert.equal(grant?.accessTokens.length, 0);
      });

      it('rejects an assertion whose challenge another handler already claimed', async () => {
        const spc = await setup();
        const claim = spc.grants.claimSpcInteraction.bind(spc.grants);
        mock.method(
          spc.grants,
          'claimSpcInteraction',
          async (id: string, value: string) => {
            // Another handler that loaded the same pending grant claims it first.
            assert.ok(await claim(id, value));
            return claim(id, value);
          }
        );

        const { events } = await spc.aggregate.handleBatch([spc.continueCmd()]);
        await spc.aggregate.flush();

        assertInvalidInteraction(events[0]);
        assert.equal((await spc.stored())?.accessTokens.length, 0);
      });
    });

    describe('handleContinueGrantCommand', () => {
      async function createContinuableInteractiveGrant() {
        const keys = generateTestKeys();
        const walletAddress = `https://wallet.example/${randomUUID()}`;
        walletAddressService.setKeys(walletAddress, [keys.publicKey]);
        walletAddressService.setPublicName(walletAddress, 'Test Client');

        const createCmd = await makeCreateGrantCmd({
          client: walletAddress,
          signatureData: await signedSignatureData(
            keys.privateKey,
            keys.publicKey.kid
          ),
          access: [
            {
              type: AccessType.OUTGOING_PAYMENT,
              actions: [AccessAction.CREATE]
            }
          ],
          interact: { start: ['REDIRECT'] }
        });
        const { events } = await aggregate.handleBatch([createCmd]);
        await aggregate.flush();

        assert.equal(events[0].msgName, GrantCreatedEvent.name);
        const payload = (events[0] as GrantCreatedEvent).payload;

        return {
          keys,
          grantId: payload.id,
          continueToken: payload.continueToken!,
          continueId: payload.continueId!
        };
      }

      async function approveInteraction(grantId: string): Promise<string> {
        await aggregate.handleBatch([
          new StartInteractionCmd({ id: grantId }, randomUUID())
        ]);
        await aggregate.flush();

        await aggregate.handleBatch([
          new AcceptInteractionCmd({ id: grantId }, randomUUID())
        ]);
        await aggregate.flush();

        const approved = await repo.fetchById(grantId);
        const interactRef = approved!.interaction!.interactRef;

        await aggregate.handleBatch([
          new FinishInteractionCmd(
            { id: grantId, nonce: approved!.interactionNonce as string },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        return interactRef;
      }

      it('issues an access token when continued with an approved interact ref', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });

        const { keys, grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();
        const interactRef = await approveInteraction(grantId);

        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              interactRef,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinuedEvent.name);
        const payload = (events[0] as GrantContinuedEvent).payload;
        assert.equal(payload.id, grantId);
        assert.equal(payload.state, GrantState.ISSUED);
        assert.ok(payload.accessTokenValue);
        assert.ok(payload.accessTokenManagementId);
        assert.equal(payload.accessTokenExpiresInSeconds, 600);
        assert.ok(payload.continueToken);
        assert.ok(payload.continueId);

        const stored = await repo.fetchById(grantId);
        assert.equal(stored?.state, GrantState.ISSUED);
        assert.equal(stored?.accessTokens.length, 1);
      });

      it('issues the access token with the configured expiry when continued', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        aggregate = new GrantAggregate(repo, walletAddressService, logger, 30);

        const { keys, grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();
        const interactRef = await approveInteraction(grantId);

        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              interactRef,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events[0].msgName, GrantContinuedEvent.name);
        const payload = (events[0] as GrantContinuedEvent).payload;
        assert.equal(payload.accessTokenExpiresInSeconds, 30);
      });

      it('rotates the continue token and issues no access token when polled without an interact ref', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });

        const { keys, grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();

        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinuedEvent.name);
        const payload = (events[0] as GrantContinuedEvent).payload;
        assert.equal(payload.id, grantId);
        assert.equal(payload.state, GrantState.PENDING);
        assert.equal(payload.accessTokenValue, undefined);
        assert.equal(
          payload.continueWaitSeconds,
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS
        );
        assert.ok(payload.continueToken);
        assert.ok(payload.continueId);
        assert.notEqual(payload.continueToken, continueToken);
        assert.notEqual(payload.continueId, continueId);
      });

      it('uses the configured continue wait for the poll check and the event', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const continueWaitSeconds = 30;
        aggregate = new GrantAggregate(
          repo,
          walletAddressService,
          logger,
          DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS,
          continueWaitSeconds
        );

        const { keys, grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();

        const poll = async () =>
          aggregate.handleBatch([
            new ContinueGrantCmd(
              {
                id: grantId,
                continueToken,
                continueId,
                signatureData: await signedSignatureData(
                  keys.privateKey,
                  keys.publicKey.kid
                )
              },
              randomUUID()
            )
          ]);

        // Past the default wait, but still within the configured one.
        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );
        const tooFast = await poll();
        assert.equal(tooFast.events[0].msgName, GrantContinueFailedEvent.name);
        assert.equal(
          (tooFast.events[0] as GrantContinueFailedEvent).payload.errorName,
          'ContinuationTooFastError'
        );

        context.mock.timers.tick(continueWaitSeconds * 1000);
        const { events } = await poll();
        assert.equal(events[0].msgName, GrantContinuedEvent.name);
        const payload = (events[0] as GrantContinuedEvent).payload;
        assert.equal(payload.state, GrantState.PENDING);
        assert.equal(payload.continueWaitSeconds, continueWaitSeconds);
      });

      it('fails with GrantNotFoundError when the grant does not exist', async () => {
        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: randomUUID(),
              continueToken: 'any-token',
              continueId: 'any-id',
              signatureData: await signedSignatureData(
                generateTestKeys().privateKey,
                randomUUID()
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinueFailedEvent.name);
        const payload = (events[0] as GrantContinueFailedEvent).payload;
        assert.equal(payload.errorName, 'GrantNotFoundError');
      });

      it('fails with UnauthorizedRequestError for an invalid signature', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });

        const { grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();
        const wrongKeys = generateTestKeys();

        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                wrongKeys.privateKey,
                wrongKeys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinueFailedEvent.name);
        const payload = (events[0] as GrantContinueFailedEvent).payload;
        assert.equal(payload.errorName, 'UnauthorizedRequestError');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with InvalidContinuationError for an invalid continue token', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });

        const { keys, grantId, continueId } =
          await createContinuableInteractiveGrant();

        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken: 'invalid-continue-token',
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinueFailedEvent.name);
        const payload = (events[0] as GrantContinueFailedEvent).payload;
        assert.equal(payload.errorName, 'InvalidContinuationError');
        assert.equal(payload.message, 'Invalid continue token or continue id');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with ContinuationTooFastError when continued too soon after the last continuation', async () => {
        const { keys, grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinueFailedEvent.name);
        const payload = (events[0] as GrantContinueFailedEvent).payload;
        assert.equal(payload.errorName, 'ContinuationTooFastError');
        assert.equal(payload.message, 'Cannot continue grant too soon');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with InvalidInteractionError when the interact ref does not match', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });

        const { keys, grantId, continueToken, continueId } =
          await createContinuableInteractiveGrant();
        await approveInteraction(grantId);

        context.mock.timers.tick(
          DEFAULT_GRANT_CONTINUE_WAIT_SECONDS * 1000 + 1
        );

        const { events } = await aggregate.handleBatch([
          new ContinueGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              interactRef: randomUUID(),
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantContinueFailedEvent.name);
        const payload = (events[0] as GrantContinueFailedEvent).payload;
        assert.equal(payload.errorName, 'InvalidInteractionError');
        assert.equal(payload.grantId, grantId);
      });
    });

    describe('handleRotateTokenCommand', async () => {
      it('rotates the token and emits TokenRotatedEvent with a new value and managementId', async () => {
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant();

        const cmd = new RotateTokenCmd(
          {
            id: grantId,
            value: tokenValue,
            managementId,
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );

        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRotatedEvent.name);
        const payload = (events[0] as TokenRotatedEvent).payload;
        assert.equal(payload.id, grantId);
        assert.ok(payload.newAccessTokenValue);
        assert.ok(payload.newAccessTokenManagementId);
        assert.notEqual(payload.newAccessTokenValue, tokenValue);
        assert.notEqual(payload.newAccessTokenManagementId, managementId);
        assert.equal(payload.newAccessTokenExpiresInSeconds, 600);
      });

      it('issues the rotated token with the configured expiry', async () => {
        aggregate = new GrantAggregate(repo, walletAddressService, logger, 30);
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant();

        const { events } = await aggregate.handleBatch([
          new RotateTokenCmd(
            {
              id: grantId,
              value: tokenValue,
              managementId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events[0].msgName, TokenRotatedEvent.name);
        const payload = (events[0] as TokenRotatedEvent).payload;
        assert.equal(payload.newAccessTokenExpiresInSeconds, 30);
      });

      it('rotates the token when the client key is hosted at a wallet address', async () => {
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant({ useWalletAddress: true });

        const cmd = new RotateTokenCmd(
          {
            id: grantId,
            value: tokenValue,
            managementId,
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );

        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRotatedEvent.name);
        const payload = (events[0] as TokenRotatedEvent).payload;
        assert.equal(payload.id, grantId);
        assert.ok(payload.newAccessTokenValue);
        assert.ok(payload.newAccessTokenManagementId);
        assert.notEqual(payload.newAccessTokenValue, tokenValue);
        assert.notEqual(payload.newAccessTokenManagementId, managementId);
        assert.equal(payload.newAccessTokenExpiresInSeconds, 600);
      });

      it('fails with UnknownAccessTokenError for an unknown token value', async () => {
        const { keys, grantId, managementId } = await createIssuedGrant();

        const cmd = new RotateTokenCmd(
          {
            id: grantId,
            value: 'wrong-token-value',
            managementId,
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );

        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRotationFailedEvent.name);
        const payload = (events[0] as TokenRotationFailedEvent).payload;
        assert.equal(payload.errorName, 'UnknownAccessTokenError');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with UnknownAccessTokenError when managementId does not match', async () => {
        const { keys, grantId, tokenValue } = await createIssuedGrant();

        const cmd = new RotateTokenCmd(
          {
            id: grantId,
            value: tokenValue,
            managementId: 'wrong-management-id',
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );

        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRotationFailedEvent.name);
        const payload = (events[0] as TokenRotationFailedEvent).payload;
        assert.equal(payload.errorName, 'UnknownAccessTokenError');
      });

      it('fails with UnauthorizedRequestError when the signature is invalid', async () => {
        const signerKeys = generateTestKeys();
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant();

        const cmd = new RotateTokenCmd(
          {
            id: grantId,
            value: tokenValue,
            managementId,
            signatureData: await signedSignatureData(
              signerKeys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );

        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRotationFailedEvent.name);
        const payload = (events[0] as TokenRotationFailedEvent).payload;
        assert.equal(payload.errorName, 'UnauthorizedRequestError');
      });

      it('fails with InvalidTokenRotationError when rotating an already-revoked token', async () => {
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant();

        // Issue the first rotation and the replay attempt in the same batch so
        // the aggregate's in-memory grant map carries the revoked state into
        // the second command without needing cross-batch persistence.
        const firstCmd = new RotateTokenCmd(
          {
            id: grantId,
            value: tokenValue,
            managementId,
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );
        const replayCmd = new RotateTokenCmd(
          {
            id: grantId,
            value: tokenValue,
            managementId,
            signatureData: await signedSignatureData(
              keys.privateKey,
              keys.publicKey.kid
            )
          },
          randomUUID()
        );
        const { events } = await aggregate.handleBatch([firstCmd, replayCmd]);

        // Two events: first succeeds, second fails.
        assert.equal(events.length, 2);
        assert.equal(events[0].msgName, TokenRotatedEvent.name);
        assert.equal(events[1].msgName, TokenRotationFailedEvent.name);
        const failPayload = (events[1] as TokenRotationFailedEvent).payload;
        assert.equal(failPayload.errorName, 'InvalidTokenRotationError');
        assert.equal(failPayload.grantId, grantId);
      });
    });

    describe('handleRevokeTokenCommand', () => {
      it('revokes a valid token and persists the revocation', async () => {
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant();

        const before = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id: grantId, tokenValue }, keys)
        ]);
        assert.equal(before.events[0].msgName, TokenIntrospectedEvent.name);
        assert.equal(
          (before.events[0] as TokenIntrospectedEvent).payload.active,
          true
        );

        const { events } = await aggregate.handleBatch([
          new RevokeTokenCmd(
            {
              id: grantId,
              value: tokenValue,
              managementId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRevokedEvent.name);
        assert.equal((events[0] as TokenRevokedEvent).payload.id, grantId);

        const stored = await repo.fetchById(grantId);
        assert.ok(stored);
        const revoked = stored.accessTokens.find((t) => t.value === tokenValue);
        assert.ok(revoked?.revokedAt);

        const after = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id: grantId, tokenValue }, keys)
        ]);
        assert.equal(after.events[0].msgName, TokenIntrospectedEvent.name);
        assert.equal(
          (after.events[0] as TokenIntrospectedEvent).payload.active,
          false
        );
      });

      it('revokes a valid token when the client key is hosted at a wallet address', async () => {
        const { keys, grantId, tokenValue, managementId } =
          await createIssuedGrant({ useWalletAddress: true });

        const { events } = await aggregate.handleBatch([
          new RevokeTokenCmd(
            {
              id: grantId,
              value: tokenValue,
              managementId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRevokedEvent.name);
        assert.equal((events[0] as TokenRevokedEvent).payload.id, grantId);

        const stored = await repo.fetchById(grantId);
        assert.ok(stored);
        const revoked = stored.accessTokens.find((t) => t.value === tokenValue);
        assert.ok(revoked?.revokedAt);
      });

      it('fails with UnauthorizedRequestError for an invalid signature', async () => {
        const { grantId, tokenValue, managementId } = await createIssuedGrant();
        const wrongKeys = generateTestKeys();

        const { events } = await aggregate.handleBatch([
          new RevokeTokenCmd(
            {
              id: grantId,
              value: tokenValue,
              managementId,
              signatureData: await signedSignatureData(
                wrongKeys.privateKey,
                wrongKeys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRevokeFailedEvent.name);
        const payload = (events[0] as TokenRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'UnauthorizedRequestError');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with UnknownAccessTokenError for an unknown token value', async () => {
        const { keys, grantId, managementId } = await createIssuedGrant();

        const { events } = await aggregate.handleBatch([
          new RevokeTokenCmd(
            {
              id: grantId,
              value: 'unknown-token-value',
              managementId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRevokeFailedEvent.name);
        const payload = (events[0] as TokenRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'UnknownAccessTokenError');
      });

      it('fails with UnknownAccessTokenError for a mismatched managementId', async () => {
        const { keys, grantId, tokenValue } = await createIssuedGrant();

        const { events } = await aggregate.handleBatch([
          new RevokeTokenCmd(
            {
              id: grantId,
              value: tokenValue,
              managementId: 'wrong-management-id',
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRevokeFailedEvent.name);
        const payload = (events[0] as TokenRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'UnknownAccessTokenError');
      });

      it('fails with GrantNotFoundError when the grant does not exist', async () => {
        const keys = generateTestKeys();
        const missingGrantId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new RevokeTokenCmd(
            {
              id: missingGrantId,
              value: 'token',
              managementId: 'management-id',
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenRevokeFailedEvent.name);
        const payload = (events[0] as TokenRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'GrantNotFoundError');
        assert.equal(payload.grantId, missingGrantId);
      });
    });

    describe('handleRevokeGrantCommand', () => {
      async function createRevocableGrant({
        useWalletAddress = false
      }: { useWalletAddress?: boolean } = {}) {
        const keys = generateTestKeys();
        let client = JSON.stringify(keys.publicKey);
        if (useWalletAddress) {
          client = `https://wallet.example/${randomUUID()}`;
          walletAddressService.setKeys(client, [keys.publicKey]);
        }

        const createCmd = await makeCreateGrantCmd({
          client,
          signatureData: await signedSignatureData(
            keys.privateKey,
            keys.publicKey.kid
          )
        });
        const { events } = await aggregate.handleBatch([createCmd]);
        await aggregate.flush();

        assert.equal(events[0].msgName, GrantCreatedEvent.name);
        const payload = (events[0] as GrantCreatedEvent).payload;
        assert.ok(payload.continueToken);
        assert.ok(payload.continueId);

        return {
          keys,
          grantId: payload.id,
          continueToken: payload.continueToken!,
          continueId: payload.continueId!
        };
      }

      it('revokes a continuable grant and clears continue credentials', async () => {
        const { keys, grantId, continueToken, continueId } =
          await createRevocableGrant();

        const { events } = await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokedEvent.name);
        assert.equal((events[0] as GrantRevokedEvent).payload.id, grantId);

        const stored = await repo.fetchById(grantId);
        assert.ok(stored);
        assert.equal(stored.state, GrantState.REVOKED);
        assert.equal(stored.continueToken, undefined);
        assert.equal(stored.continueId, undefined);
      });

      it('revokes a continuable grant when the client key is hosted at a wallet address', async () => {
        const { keys, grantId, continueToken, continueId } =
          await createRevocableGrant({ useWalletAddress: true });

        const { events } = await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokedEvent.name);
        assert.equal((events[0] as GrantRevokedEvent).payload.id, grantId);

        const stored = await repo.fetchById(grantId);
        assert.ok(stored);
        assert.equal(stored.state, GrantState.REVOKED);
        assert.equal(stored.continueToken, undefined);
        assert.equal(stored.continueId, undefined);
      });

      it('fails with InvalidContinuationError for an invalid continue token', async () => {
        const { keys, grantId, continueId } = await createRevocableGrant();

        const { events } = await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: grantId,
              continueToken: 'invalid-continue-token',
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokeFailedEvent.name);
        const payload = (events[0] as GrantRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'InvalidContinuationError');
        assert.equal(payload.message, 'Invalid continue token or continue id');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with UnauthorizedRequestError for an invalid signature', async () => {
        const { grantId, continueToken, continueId } =
          await createRevocableGrant();
        const wrongKeys = generateTestKeys();

        const { events } = await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                wrongKeys.privateKey,
                wrongKeys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokeFailedEvent.name);
        const payload = (events[0] as GrantRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'UnauthorizedRequestError');
        assert.equal(payload.grantId, grantId);
      });

      it('fails with InvalidContinuationError when the grant has already been revoked', async () => {
        const { keys, grantId, continueToken, continueId } =
          await createRevocableGrant();

        await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);
        await aggregate.flush();

        const { events } = await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: grantId,
              continueToken,
              continueId,
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokeFailedEvent.name);
        const payload = (events[0] as GrantRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'InvalidContinuationError');
        assert.equal(
          payload.message,
          `Current state ${GrantState.REVOKED} is a finalized state and cannot be changed`
        );
      });

      it('fails with GrantNotFoundError when the grant does not exist', async () => {
        const keys = generateTestKeys();
        const missingGrantId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new RevokeGrantCmd(
            {
              id: missingGrantId,
              continueToken: 'token',
              continueId: 'id',
              signatureData: await signedSignatureData(
                keys.privateKey,
                keys.publicKey.kid
              )
            },
            randomUUID()
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokeFailedEvent.name);
        const payload = (events[0] as GrantRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'GrantNotFoundError');
        assert.equal(payload.grantId, missingGrantId);
      });
    });

    describe('handleAdminRevokeGrantCommand', () => {
      it('revokes an issued grant, clearing its continue credentials and active access tokens', async () => {
        const { grantId, tokenValue } = await createIssuedGrant();

        const { events } = await aggregate.handleBatch([
          new AdminRevokeGrantCmd({ id: grantId }, randomUUID())
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokedEvent.name);
        assert.equal((events[0] as GrantRevokedEvent).payload.id, grantId);

        const stored = await repo.fetchById(grantId);
        assert.ok(stored);
        assert.equal(stored.state, GrantState.REVOKED);
        assert.equal(stored.continueToken, undefined);
        assert.equal(stored.continueId, undefined);
        const revokedToken = stored.accessTokens.find(
          (t) => t.value === tokenValue
        );
        assert.ok(revokedToken?.revokedAt);
      });

      it('revokes a pending interactive grant without requiring continue credentials or a signature', async () => {
        const cmd = await makeInteractiveGrantCmd(walletAddressService);
        const { events: createEvents } = await aggregate.handleBatch([cmd]);
        const grantId = (createEvents[0] as GrantCreatedEvent).payload.id;

        const { events } = await aggregate.handleBatch([
          new AdminRevokeGrantCmd({ id: grantId }, randomUUID())
        ]);
        await aggregate.flush();

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokedEvent.name);
        assert.equal((events[0] as GrantRevokedEvent).payload.id, grantId);

        const stored = await repo.fetchById(grantId);
        assert.equal(stored?.state, GrantState.REVOKED);
      });

      it('fails with GrantNotFoundError when the grant does not exist', async () => {
        const missingGrantId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new AdminRevokeGrantCmd({ id: missingGrantId }, randomUUID())
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokeFailedEvent.name);
        const payload = (events[0] as GrantRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'GrantNotFoundError');
        assert.equal(payload.grantId, missingGrantId);
      });

      it('fails with InvalidGrantError when the grant has already been revoked', async () => {
        const { grantId } = await createIssuedGrant();

        await aggregate.handleBatch([
          new AdminRevokeGrantCmd({ id: grantId }, randomUUID())
        ]);
        await aggregate.flush();

        const { events } = await aggregate.handleBatch([
          new AdminRevokeGrantCmd({ id: grantId }, randomUUID())
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantRevokeFailedEvent.name);
        const payload = (events[0] as GrantRevokeFailedEvent).payload;
        assert.equal(payload.errorName, 'InvalidGrantError');
        assert.equal(
          payload.message,
          `Invalid state transition from ${GrantState.REVOKED} to ${GrantState.REVOKED}`
        );
        assert.equal(payload.grantId, grantId);
      });
    });

    describe('handleIntrospectTokenCommand', async () => {
      async function createAndFlushIssuedGrant(
        access: CreateGrantCmdPayload['access'] = [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
        ]
      ): Promise<{ id: string; tokenValue: string; keys: TestKeys }> {
        const keys = generateTestKeys();
        const createCmd = await makeCreateGrantCmd({
          client: JSON.stringify(keys.publicKey),
          signatureData: await signedSignatureData(
            keys.privateKey,
            keys.publicKey.kid
          ),
          access
        });
        const { events } = await aggregate.handleBatch([createCmd]);
        const payload = (events[0] as GrantCreatedEvent).payload;

        await aggregate.flush();

        return {
          id: createCmd.payload.id,
          tokenValue: payload.accessTokenValue as string,
          keys
        };
      }

      it('returns active: true for a valid access token', async () => {
        const access = [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
        ];
        const { id, tokenValue, keys } =
          await createAndFlushIssuedGrant(access);

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id, tokenValue }, keys)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.id, id);
        assert.equal(payload.active, true);
        assert.deepEqual(payload.access, access);
      });

      it('verifies the signature against a client key provided through directed identity', async () => {
        const { grantId, tokenValue, keys } = await createIssuedGrant();

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id: grantId, tokenValue }, keys)
        ]);

        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        assert.equal(
          (events[0] as TokenIntrospectedEvent).payload.active,
          true
        );
      });

      it('verifies the signature against a client key hosted at a wallet address', async () => {
        const { grantId, tokenValue, keys } = await createIssuedGrant({
          useWalletAddress: true
        });

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id: grantId, tokenValue }, keys)
        ]);

        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        assert.equal(
          (events[0] as TokenIntrospectedEvent).payload.active,
          true
        );
      });

      it('fails with UnauthorizedRequestError when the request is signed by a different key', async () => {
        const { id, tokenValue } = await createAndFlushIssuedGrant();

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id, tokenValue }, generateTestKeys())
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenIntrospectionFailedEvent.name);
        const payload = (events[0] as TokenIntrospectionFailedEvent).payload;
        assert.equal(payload.grantId, id);
        assert.equal(payload.errorName, 'UnauthorizedRequestError');
        assert.equal(payload.errorType, 'PermissionDenied');
      });

      it('fails with UnauthorizedRequestError when the signed request was tampered with', async () => {
        const { id, tokenValue, keys } = await createAndFlushIssuedGrant();
        const cmd = await makeIntrospectTokenCmd({ id, tokenValue }, keys);
        cmd.payload.signatureData.url = 'https://auth.example/other';

        const { events } = await aggregate.handleBatch([cmd]);

        assert.equal(events[0].msgName, TokenIntrospectionFailedEvent.name);
        assert.equal(
          (events[0] as TokenIntrospectionFailedEvent).payload.errorName,
          'UnauthorizedRequestError'
        );
      });

      it('returns active: false for an access token value that does not match', async () => {
        const { id, keys } = await createAndFlushIssuedGrant();

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd(
            { id, tokenValue: 'unknown-token-value' },
            keys
          )
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.active, false);
        assert.equal(payload.access, undefined);
      });

      it('returns active: false for an expired access token', async (context) => {
        context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        aggregate = new GrantAggregate(repo, walletAddressService, logger, 30);

        const { id, tokenValue, keys } = await createAndFlushIssuedGrant();

        const before = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id, tokenValue }, keys)
        ]);
        assert.equal(before.events[0].msgName, TokenIntrospectedEvent.name);
        assert.equal(
          (before.events[0] as TokenIntrospectedEvent).payload.active,
          true
        );

        context.mock.timers.tick(30_000 + 1);

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id, tokenValue }, keys)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.active, false);
        assert.equal(payload.access, undefined);
      });

      it('restricts the returned access to the requested access items', async () => {
        const access = [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] },
          { type: AccessType.QUOTE, actions: [AccessAction.CREATE] }
        ];
        const { id, tokenValue, keys } =
          await createAndFlushIssuedGrant(access);

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd(
            { id, tokenValue, access: [access[0]] },
            keys
          )
        ]);

        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.active, true);
        assert.deepEqual(payload.access, [access[0]]);
      });

      it('returns active: true with only the covered access items when the grant does not cover every requested item', async () => {
        const access = [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
        ];
        const { id, tokenValue, keys } =
          await createAndFlushIssuedGrant(access);

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd(
            {
              id,
              tokenValue,
              access: [
                ...access,
                { type: AccessType.QUOTE, actions: [AccessAction.CREATE] }
              ]
            },
            keys
          )
        ]);

        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.active, true);
        assert.deepEqual(payload.access, access);
      });

      it('returns active: true with no access items when nothing requested is covered', async () => {
        const { id, tokenValue, keys } = await createAndFlushIssuedGrant();

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd(
            {
              id,
              tokenValue,
              access: [
                { type: AccessType.QUOTE, actions: [AccessAction.CREATE] }
              ]
            },
            keys
          )
        ]);

        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.active, true);
        assert.deepEqual(payload.access, []);
      });

      it('returns active: false when the grant does not exist', async () => {
        const id = randomUUID();
        const debugMock = mock.method(logger, 'debug', () => {});

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id, tokenValue: 'some-token-value' })
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
        const payload = (events[0] as TokenIntrospectedEvent).payload;
        assert.equal(payload.id, id);
        assert.equal(payload.active, false);
        assert.equal(
          debugMock.mock.calls.some(
            (call) =>
              call.arguments[0] ===
              `Grant ${id} not found - command: IntrospectTokenCmd`
          ),
          true
        );
      });

      it('fails with TokenIntrospectionFailedEvent when introspection fails unexpectedly', async () => {
        const { id, tokenValue, keys } = await createAndFlushIssuedGrant();
        mock.method(GrantEntity.prototype, 'introspectAccessToken', () => {
          throw new Error('unexpected failure');
        });

        const { events } = await aggregate.handleBatch([
          await makeIntrospectTokenCmd({ id, tokenValue }, keys)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, TokenIntrospectionFailedEvent.name);
        const payload = (events[0] as TokenIntrospectionFailedEvent).payload;
        assert.equal(payload.grantId, id);
        assert.equal(payload.message, 'unexpected failure');
      });
    });

    describe('handleStartInteractionCommand', () => {
      it('starts the interaction and returns GrantInteractionStartedEvent when the nonce matches', async () => {
        const storeInteractionsMock = mock.method(repo, 'storeInteractions');

        const createCmd = await makeInteractiveGrantCmd(walletAddressService);
        const { events: createEvents } = await aggregate.handleBatch([
          createCmd
        ]);
        const grantId = (createEvents[0] as GrantCreatedEvent).payload.id;
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new StartInteractionCmd({ id: grantId }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantInteractionStartedEvent.name);
        const payload = (events[0] as GrantInteractionStartedEvent).payload;
        assert.equal(payload.id, grantId);
        assert.ok(payload.nonce);
        assert.equal(events[0].requestId, requestId);

        assert.equal(storeInteractionsMock.mock.callCount(), 0);

        await aggregate.flush();

        assert.equal(storeInteractionsMock.mock.callCount(), 1);
        const updates = storeInteractionsMock.mock.calls[0].arguments[0];
        assert.equal(updates.length, 1);
        assert.equal(updates[0].id, grantId);
        assert.ok(updates[0].interaction?.interactRef);
      });

      it('fails with GrantNotFoundError when the grant does not exist', async () => {
        const storeInteractionsMock = mock.method(repo, 'storeInteractions');
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new StartInteractionCmd({ id: randomUUID() }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantInteractionStartFailedEvent.name);
        const payload = (events[0] as GrantInteractionStartFailedEvent).payload;
        assert.equal(payload.errorName, 'GrantNotFoundError');
        assert.equal(events[0].requestId, requestId);
        await aggregate.flush();

        assert.equal(storeInteractionsMock.mock.callCount(), 0);
      });

      describe('handleFinishInteractionCommand', async () => {
        function makeGrantWithInteraction(
          interactionOverrides: Partial<{
            nonce: string;
            state: InteractionState;
          }> = {}
        ): IGrant {
          const createdAt = new Date();
          return {
            id: randomUUID(),
            createdAt,
            startMethods: ['REDIRECT'],
            state: GrantState.PENDING,
            interactionNonce: generateNonce(),
            finishNonce: generateNonce(),
            accessTokens: [],
            interaction: {
              interactRef: randomUUID(),
              nonce: 'correct-nonce',
              createdAt,
              expiresAt: new Date(createdAt.getTime() + 600_000),
              state: InteractionState.APPROVED,
              ...interactionOverrides
            }
          };
        }

        it('returns GrantInteractionFinishedEvent when the interaction was approved', async () => {
          const grant = makeGrantWithInteraction();
          await repo.storeMany([grant]);
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new FinishInteractionCmd(
              { id: grant.id, nonce: grant.interactionNonce as string },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, GrantInteractionFinishedEvent.name);
          assert.equal(events[0].requestId, requestId);
          const payload = (events[0] as GrantInteractionFinishedEvent).payload;
          assert.equal(payload.id, grant.id);
          assert.equal(payload.interactNonce, grant.interactionNonce);
          assert.equal(payload.clientNonce, grant.finishNonce);
          assert.equal(payload.interactRef, grant.interaction?.interactRef);
        });

        it('fails with UnknownInteractionError when the nonce does not match', async () => {
          const grant = makeGrantWithInteraction();
          await repo.storeMany([grant]);
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new FinishInteractionCmd(
              { id: grant.id, nonce: 'wrong-nonce' },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            GrantInteractionFinishFailedEvent.name
          );
          assert.equal(events[0].requestId, requestId);
          const payload = (events[0] as GrantInteractionFinishFailedEvent)
            .payload;
          assert.equal(payload.grantId, grant.id);
          assert.equal(payload.errorName, 'UnknownInteractionError');
        });

        it('fails with InvalidInteractionError when the interaction is still pending', async () => {
          const grant = makeGrantWithInteraction({
            state: InteractionState.PENDING
          });
          await repo.storeMany([grant]);
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new FinishInteractionCmd(
              { id: grant.id, nonce: grant.interactionNonce as string },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            GrantInteractionFinishFailedEvent.name
          );
          const payload = (events[0] as GrantInteractionFinishFailedEvent)
            .payload;
          assert.equal(payload.grantId, grant.id);
          assert.equal(payload.errorName, 'InvalidInteractionError');
        });

        it('fails with GrantNotFoundError when the grant does not exist', async () => {
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new FinishInteractionCmd(
              { id: randomUUID(), nonce: 'any-nonce' },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            GrantInteractionFinishFailedEvent.name
          );
          assert.equal(events[0].requestId, requestId);
          const payload = (events[0] as GrantInteractionFinishFailedEvent)
            .payload;
          assert.equal(payload.errorName, 'GrantNotFoundError');
        });
      });
    });

    describe('handleInteractionChoice', async () => {
      async function createGrantWithStartedInteraction(): Promise<{
        id: string;
      }> {
        const cmd = await makeInteractiveGrantCmd(walletAddressService);
        const { events } = await aggregate.handleBatch([cmd]);
        const createdPayload = (events[0] as GrantCreatedEvent).payload;
        const id = createdPayload.id;

        await aggregate.handleBatch([
          new StartInteractionCmd({ id }, randomUUID())
        ]);

        return { id };
      }

      it('approves the interaction and returns GrantInteractionChoiceHandledEvent', async () => {
        const { id } = await createGrantWithStartedInteraction();
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new AcceptInteractionCmd({ id }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(
          events[0].msgName,
          GrantInteractionChoiceHandledEvent.name
        );
        const payload = (events[0] as GrantInteractionChoiceHandledEvent)
          .payload;
        assert.equal(payload.id, id);
        assert.equal(events[0].requestId, requestId);
      });

      it('denies the interaction and returns GrantInteractionChoiceHandledEvent', async () => {
        const { id } = await createGrantWithStartedInteraction();
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new RejectInteractionCmd({ id }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(
          events[0].msgName,
          GrantInteractionChoiceHandledEvent.name
        );
        const payload = (events[0] as GrantInteractionChoiceHandledEvent)
          .payload;
        assert.equal(payload.id, id);
        assert.equal(events[0].requestId, requestId);
      });

      it('fails with GrantNotFoundError when the grant does not exist', async () => {
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new AcceptInteractionCmd({ id: randomUUID() }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantInteractionChoiceFailedEvent.name);
        const payload = (events[0] as GrantInteractionChoiceFailedEvent)
          .payload;
        assert.equal(payload.errorName, 'GrantNotFoundError');
        assert.equal(events[0].requestId, requestId);
      });

      it('fails with UnknownInteractionError when the interaction was never started', async () => {
        const cmd = await makeInteractiveGrantCmd(walletAddressService);
        const { events: createEvents } = await aggregate.handleBatch([cmd]);
        const id = (createEvents[0] as GrantCreatedEvent).payload.id;
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new AcceptInteractionCmd({ id }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantInteractionChoiceFailedEvent.name);
        const payload = (events[0] as GrantInteractionChoiceFailedEvent)
          .payload;
        assert.equal(payload.errorName, 'UnknownInteractionError');
        assert.equal(events[0].requestId, requestId);
      });

      it('fails with InvalidInteractionError when the interaction has expired', async () => {
        const id = randomUUID();
        const interactionNonce = 'nonce';
        await repo.storeMany([
          {
            id,
            interactionNonce,
            startMethods: ['REDIRECT'],
            state: 'PENDING',
            interaction: {
              interactRef: randomUUID(),
              state: 'PENDING',
              createdAt: new Date(Date.now() - 20_000),
              expiresAt: new Date(Date.now() - 10_000)
            }
          } as IGrant
        ]);
        const requestId = randomUUID();

        const { events } = await aggregate.handleBatch([
          new AcceptInteractionCmd({ id }, requestId)
        ]);

        assert.equal(events.length, 1);
        assert.equal(events[0].msgName, GrantInteractionChoiceFailedEvent.name);
        const payload = (events[0] as GrantInteractionChoiceFailedEvent)
          .payload;
        assert.equal(payload.errorName, 'InvalidInteractionError');
        assert.equal(events[0].requestId, requestId);
      });
    });

    describe('spentAmounts', () => {
      function makeIssuedOutgoingPaymentGrant(
        overrides: {
          limits?: Partial<IAccessLimit>;
          spentAmounts?: IGrant['spentAmounts'];
        } = {}
      ): IGrant {
        return {
          id: randomUUID(),
          createdAt: new Date(),
          state: GrantState.ISSUED,
          accessTokens: [],
          accesses: [
            {
              type: AccessType.OUTGOING_PAYMENT,
              actions: [AccessAction.CREATE],
              ...(overrides.limits
                ? {
                    limits: {
                      receiver: 'https://wallet.example/bob',
                      assetCode: 'USD',
                      assetScale: 2,
                      ...overrides.limits
                    } as IAccessLimit
                  }
                : {})
            }
          ],
          spentAmounts:
            'spentAmounts' in overrides
              ? overrides.spentAmounts
              : { total: { debit: 0n, receive: 0n } }
        };
      }

      describe('handleIntrospectTokenCommand with returnSpentAmounts', () => {
        const TOKEN_VALUE = 'op-token';

        async function storeGrantWithToken(
          grant: IGrant,
          keys: TestKeys
        ): Promise<IGrant> {
          const now = new Date();
          const withToken: IGrant = {
            ...grant,
            client: JSON.stringify(keys.publicKey),
            accessTokens: [
              {
                value: TOKEN_VALUE,
                managementId: randomUUID(),
                expiresInSeconds: 600,
                expiresAt: new Date(now.getTime() + 600_000),
                createdAt: now
              }
            ]
          };
          await repo.storeMany([withToken]);
          return withToken;
        }

        const introspect = async (
          id: string,
          keys: TestKeys,
          overrides: Partial<IntrospectTokenCmdPayload> = {}
        ) => {
          const { events } = await aggregate.handleBatch([
            await makeIntrospectTokenCmd(
              {
                id,
                tokenValue: TOKEN_VALUE,
                returnSpentAmounts: true,
                access: [
                  {
                    type: AccessType.OUTGOING_PAYMENT,
                    actions: [AccessAction.CREATE]
                  }
                ],
                ...overrides
              },
              keys
            )
          ]);
          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, TokenIntrospectedEvent.name);
          return (events[0] as TokenIntrospectedEvent).payload;
        };

        it('returns the total spent amounts when requested', async () => {
          const keys = generateTestKeys();
          const grant = await storeGrantWithToken(
            makeIssuedOutgoingPaymentGrant({
              limits: { debitAmount: 100n },
              spentAmounts: { total: { debit: 40n, receive: 35n } }
            }),
            keys
          );

          const payload = await introspect(grant.id, keys);

          assert.equal(payload.active, true);
          assert.deepEqual(payload.spentAmounts, {
            total: { debit: '40', receive: '35' },
            interval: undefined
          });
        });

        it('returns a zeroed current interval when the tracked interval has passed', async () => {
          const keys = generateTestKeys();
          const grant = await storeGrantWithToken(
            makeIssuedOutgoingPaymentGrant({
              limits: {
                debitAmount: 100n,
                interval: 'R/2024-01-01T00:00:00.000Z/P1M'
              },
              spentAmounts: {
                total: { debit: 40n, receive: 35n },
                interval: {
                  start: new Date('2024-01-01T00:00:00.000Z').getTime(),
                  end: new Date('2024-02-01T00:00:00.000Z').getTime(),
                  total: { debit: 40n, receive: 35n }
                }
              }
            }),
            keys
          );

          const payload = await introspect(grant.id, keys);

          assert.deepEqual(payload.spentAmounts?.total, {
            debit: '40',
            receive: '35'
          });
          assert.deepEqual(payload.spentAmounts?.interval?.total, {
            debit: '0',
            receive: '0'
          });
          assert.ok(payload.spentAmounts!.interval!.start <= Date.now());
          assert.ok(payload.spentAmounts!.interval!.end > Date.now());
        });

        it('does not return spent amounts unless requested', async () => {
          const keys = generateTestKeys();
          const grant = await storeGrantWithToken(
            makeIssuedOutgoingPaymentGrant({ limits: { debitAmount: 100n } }),
            keys
          );

          const payload = await introspect(grant.id, keys, {
            returnSpentAmounts: false
          });

          assert.equal(payload.active, true);
          assert.equal(payload.spentAmounts, undefined);
        });

        it('does not return spent amounts when the requested access is not granted', async () => {
          const keys = generateTestKeys();
          const grant = await storeGrantWithToken(
            makeIssuedOutgoingPaymentGrant({ limits: { debitAmount: 100n } }),
            keys
          );

          const payload = await introspect(grant.id, keys, {
            access: [
              {
                type: AccessType.INCOMING_PAYMENT,
                actions: [AccessAction.READ]
              }
            ]
          });

          assert.equal(payload.active, true);
          assert.deepEqual(payload.access, []);
          assert.equal(payload.spentAmounts, undefined);
        });

        it('does not return spent amounts for an inactive token', async () => {
          const keys = generateTestKeys();
          const grant = await storeGrantWithToken(
            makeIssuedOutgoingPaymentGrant({ limits: { debitAmount: 100n } }),
            keys
          );

          const payload = await introspect(grant.id, keys, {
            tokenValue: 'unknown-token'
          });

          assert.equal(payload.active, false);
          assert.equal(payload.spentAmounts, undefined);
        });
      });

      describe('handleValidateOutgoingPaymentGrantLimitCommand', () => {
        it('validates and updates the debit total, returning OutgoingPaymentGrantLimitValidatedEvent', async () => {
          const grant = makeIssuedOutgoingPaymentGrant({
            limits: { debitAmount: 100n }
          });
          await repo.storeMany([grant]);
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: grant.id,
                debitAmountValue: '10',
                receiveAmountValue: '',
                createdAt: new Date().toISOString()
              },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            OutgoingPaymentGrantLimitValidatedEvent.name
          );
          const payload = (events[0] as OutgoingPaymentGrantLimitValidatedEvent)
            .payload;
          assert.equal(payload.id, grant.id);
          assert.equal(payload.spentAmounts?.total.debit, '10');
          assert.equal(events[0].requestId, requestId);
        });

        it('validates and updates the receive total, returning OutgoingPaymentGrantLimitValidatedEvent', async () => {
          const grant = makeIssuedOutgoingPaymentGrant({
            limits: { receiveAmount: 100n }
          });
          await repo.storeMany([grant]);

          const { events } = await aggregate.handleBatch([
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: grant.id,
                debitAmountValue: '',
                receiveAmountValue: '25',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            OutgoingPaymentGrantLimitValidatedEvent.name
          );
          const payload = (events[0] as OutgoingPaymentGrantLimitValidatedEvent)
            .payload;
          assert.equal(payload.spentAmounts?.total.receive, '25');
        });

        it('fails with OutgoingPaymentGrantLimitValidationFailedEvent and errorName InsufficientGrantError when the debit amount would exceed the limit', async () => {
          const grant = makeIssuedOutgoingPaymentGrant({
            limits: { debitAmount: 100n }
          });
          await repo.storeMany([grant]);
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: grant.id,
                debitAmountValue: '150',
                receiveAmountValue: '',
                createdAt: new Date().toISOString()
              },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            OutgoingPaymentGrantLimitValidationFailedEvent.name
          );
          const payload = (
            events[0] as OutgoingPaymentGrantLimitValidationFailedEvent
          ).payload;
          assert.equal(payload.errorName, 'InsufficientGrantError');
          assert.equal(payload.errorType, 'FailedPrecondition');
          assert.equal(payload.grantId, grant.id);
          assert.equal(events[0].requestId, requestId);

          const stored = await repo.fetchById(grant.id);
          assert.equal(stored?.spentAmounts?.total.debit, 0n);
        });

        it('fails with GrantNotFoundError when the grant does not exist', async () => {
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: randomUUID(),
                debitAmountValue: '10',
                receiveAmountValue: '',
                createdAt: new Date().toISOString()
              },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            OutgoingPaymentGrantLimitValidationFailedEvent.name
          );
          const payload = (
            events[0] as OutgoingPaymentGrantLimitValidationFailedEvent
          ).payload;
          assert.equal(payload.errorName, 'GrantNotFoundError');
          assert.equal(payload.errorType, 'NotFound');
          assert.equal(events[0].requestId, requestId);
        });

        it('persists the updated spent amounts via storeUpdatedSpentAmountGrants on flush', async () => {
          const storeUpdatedSpentAmountGrantsMock = mock.method(
            repo,
            'storeUpdatedSpentAmountGrants'
          );
          const grant = makeIssuedOutgoingPaymentGrant({
            limits: { debitAmount: 100n }
          });
          await repo.storeMany([grant]);

          await aggregate.handleBatch([
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: grant.id,
                debitAmountValue: '10',
                receiveAmountValue: '',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            )
          ]);

          assert.equal(storeUpdatedSpentAmountGrantsMock.mock.callCount(), 0);

          await aggregate.flush();

          assert.equal(storeUpdatedSpentAmountGrantsMock.mock.callCount(), 1);
          const updates =
            storeUpdatedSpentAmountGrantsMock.mock.calls[0].arguments[0];
          assert.equal(updates.length, 1);
          assert.equal(updates[0].id, grant.id);
          assert.equal(updates[0].spentAmounts.total.debit, 10n);

          const stored = await repo.fetchById(grant.id);
          assert.equal(stored?.spentAmounts?.total.debit, 10n);
        });
      });

      describe('handleRevertGrantSpentAmountCommand', () => {
        it('reverts the debit total', async () => {
          const grant = makeIssuedOutgoingPaymentGrant({
            spentAmounts: { total: { debit: 50n, receive: 0n } }
          });
          await repo.storeMany([grant]);
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new RevertGrantSpentAmountCmd(
              {
                id: grant.id,
                debitAmountValue: '20',
                createdAt: new Date().toISOString()
              },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, RevertedGrantSpentAmountEvent.name);
          const payload = (events[0] as RevertedGrantSpentAmountEvent).payload;
          assert.equal(payload.id, grant.id);
          assert.equal(payload.spentAmounts?.total.debit, '30');
          assert.equal(events[0].requestId, requestId);
        });

        it('reverts the receive total', async () => {
          const grant = makeIssuedOutgoingPaymentGrant({
            spentAmounts: { total: { debit: 0n, receive: 40n } }
          });
          await repo.storeMany([grant]);

          const { events } = await aggregate.handleBatch([
            new RevertGrantSpentAmountCmd(
              {
                id: grant.id,
                receiveAmountValue: '15',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(events[0].msgName, RevertedGrantSpentAmountEvent.name);
          const payload = (events[0] as RevertedGrantSpentAmountEvent).payload;
          assert.equal(payload.spentAmounts?.total.receive, '25');
        });

        it('fails with RevertGrantSpentAmountFailedEvent when the grant does not exist', async () => {
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new RevertGrantSpentAmountCmd(
              {
                id: randomUUID(),
                debitAmountValue: '10',
                createdAt: new Date().toISOString()
              },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            RevertGrantSpentAmountFailedEvent.name
          );
          const payload = (events[0] as RevertGrantSpentAmountFailedEvent)
            .payload;
          assert.equal(payload.errorName, 'GrantNotFoundError');
          assert.equal(events[0].requestId, requestId);
        });

        it('fails with RevertGrantSpentAmountFailedEvent and errorName InvalidGrantError when spent amounts have not been initialized', async () => {
          const { grantId } = await createIssuedGrant();
          const requestId = randomUUID();

          const { events } = await aggregate.handleBatch([
            new RevertGrantSpentAmountCmd(
              {
                id: grantId,
                debitAmountValue: '10',
                createdAt: new Date().toISOString()
              },
              requestId
            )
          ]);

          assert.equal(events.length, 1);
          assert.equal(
            events[0].msgName,
            RevertGrantSpentAmountFailedEvent.name
          );
          const payload = (events[0] as RevertGrantSpentAmountFailedEvent)
            .payload;
          assert.equal(payload.errorName, 'InvalidGrantError');
          assert.equal(payload.grantId, grantId);
        });

        it('persists the reverted spent amounts via storeUpdatedSpentAmountGrants on flush', async () => {
          const storeUpdatedSpentAmountGrantsMock = mock.method(
            repo,
            'storeUpdatedSpentAmountGrants'
          );
          const grant = makeIssuedOutgoingPaymentGrant({
            spentAmounts: { total: { debit: 50n, receive: 0n } }
          });
          await repo.storeMany([grant]);

          await aggregate.handleBatch([
            new RevertGrantSpentAmountCmd(
              {
                id: grant.id,
                debitAmountValue: '20',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            )
          ]);

          assert.equal(storeUpdatedSpentAmountGrantsMock.mock.callCount(), 0);

          await aggregate.flush();

          assert.equal(storeUpdatedSpentAmountGrantsMock.mock.callCount(), 1);
          const updates =
            storeUpdatedSpentAmountGrantsMock.mock.calls[0].arguments[0];
          assert.equal(updates.length, 1);
          assert.equal(updates[0].id, grant.id);
          assert.equal(updates[0].spentAmounts.total.debit, 30n);

          const stored = await repo.fetchById(grant.id);
          assert.equal(stored?.spentAmounts?.total.debit, 30n);
        });

        it('persists the correct spent amount when a spent amount vaidation precedes a reversion in the same batch', async () => {
          const storeUpdatedSpentAmountGrantsMock = mock.method(
            repo,
            'storeUpdatedSpentAmountGrants'
          );
          const grant = makeIssuedOutgoingPaymentGrant({
            spentAmounts: { total: { debit: 0n, receive: 0n } }
          });
          await repo.storeMany([grant]);

          await aggregate.handleBatch([
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: grant.id,
                debitAmountValue: '50',
                receiveAmountValue: '',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            ),
            new RevertGrantSpentAmountCmd(
              {
                id: grant.id,
                debitAmountValue: '20',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            )
          ]);

          await aggregate.flush();

          assert.equal(storeUpdatedSpentAmountGrantsMock.mock.callCount(), 1);
          const updates =
            storeUpdatedSpentAmountGrantsMock.mock.calls[0].arguments[0];
          assert.equal(updates.length, 1);
          assert.equal(updates[0].id, grant.id);
          assert.equal(updates[0].spentAmounts.total.debit, 30n);

          const stored = await repo.fetchById(grant.id);
          assert.equal(stored?.spentAmounts?.total.debit, 30n);
        });

        it('persists the correct spent amount when a spent amount validation follows a reversion in the same batch', async () => {
          const storeUpdatedSpentAmountGrantsMock = mock.method(
            repo,
            'storeUpdatedSpentAmountGrants'
          );
          const grant = makeIssuedOutgoingPaymentGrant({
            spentAmounts: { total: { debit: 50n, receive: 0n } }
          });
          await repo.storeMany([grant]);

          await aggregate.handleBatch([
            new RevertGrantSpentAmountCmd(
              {
                id: grant.id,
                debitAmountValue: '20',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            ),
            new ValidateOutgoingPaymentGrantLimitCmd(
              {
                id: grant.id,
                debitAmountValue: '15',
                receiveAmountValue: '',
                createdAt: new Date().toISOString()
              },
              randomUUID()
            )
          ]);

          await aggregate.flush();

          assert.equal(storeUpdatedSpentAmountGrantsMock.mock.callCount(), 1);
          const updates =
            storeUpdatedSpentAmountGrantsMock.mock.calls[0].arguments[0];
          assert.equal(updates.length, 1);
          assert.equal(updates[0].id, grant.id);
          assert.equal(updates[0].spentAmounts.total.debit, 45n);

          const stored = await repo.fetchById(grant.id);
          assert.equal(stored?.spentAmounts?.total.debit, 45n);
        });
      });
    });
  });
});
