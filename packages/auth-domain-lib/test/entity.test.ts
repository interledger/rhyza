import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

import { GrantEntity } from '../src/grant/entity';
import {
  CardAuthorizationFinalizedError,
  CardAuthorizationTimeoutError,
  NotCardAuthorizationGrantError,
  ContinuationTooFastError,
  InvalidContinuationError,
  InvalidGrantError,
  InvalidTokenRotationError,
  InsufficientGrantError,
  InvalidGrantInputError,
  InvalidInteractionError,
  UnknownAccessTokenError,
  UnknownInteractionError
} from '../src/grant/errors';
import {
  AccessAction,
  AccessType,
  GrantState,
  IAccessItem,
  IAccessLimit,
  ICardAuthorization,
  IFinishMethod,
  IGrant,
  IJsonWebKey,
  InteractionState,
  IInteraction,
  ISpentAmounts
} from '../src/grant/interfaces';

function generateNonce(): string {
  return randomBytes(16).toString('hex').toUpperCase();
}

function makeCreateGrantInput(
  overrides: Partial<Parameters<typeof GrantEntity.create>[0]> = {}
) {
  return {
    id: randomUUID(),
    startMethods: [],
    client: 'https://wallet.example/alice',
    accesses: [
      { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
    ],
    ...overrides
  };
}

function makeInteractiveCreateInput(
  overrides: Partial<Parameters<typeof GrantEntity.create>[0]> = {}
) {
  return makeCreateGrantInput({
    startMethods: ['REDIRECT'],
    clientName: 'Test Client',
    accesses: [
      { type: AccessType.OUTGOING_PAYMENT, actions: [AccessAction.CREATE] }
    ],
    ...overrides
  });
}

function makeCardAccess(
  cardAuthorization: Partial<ICardAuthorization> = {},
  limits: IAccessLimit = {
    receiver: 'https://merchant.example/incoming-payments/1',
    receiveAmount: 100n,
    assetCode: 'USD',
    assetScale: 2
  }
): IAccessItem {
  return {
    type: AccessType.OUTGOING_PAYMENT,
    actions: [AccessAction.CREATE],
    identifier: 'https://wallet.example/alice',
    limits,
    cardAuthorization: {
      tlvData: '9F02060000000001009F1A020840',
      requestId: randomUUID(),
      ...cardAuthorization
    }
  };
}

function makeCardRequest(
  overrides: Partial<
    Parameters<typeof GrantEntity.validateCardGrantRequest>[0]
  > = {}
): Parameters<typeof GrantEntity.validateCardGrantRequest>[0] {
  return { accesses: [makeCardAccess()], ...overrides };
}

function makeContinuableGrant(overrides: Partial<IGrant> = {}): GrantEntity {
  const { entity } = GrantEntity.create(makeInteractiveCreateInput());
  const obj = entity.toObject();
  return GrantEntity.fromObject({
    ...obj,
    lastContinuedAt: new Date(0),
    ...overrides
  });
}

describe('GrantEntity', () => {
  describe('create', () => {
    it('issues an access token and continue credentials if the grant is non-interactive', () => {
      const id = randomUUID();
      const client = 'https://wallet.example/alice';
      const subjectIds = [{ format: 'email', id: 'alice@example.com' }];
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ];
      const finishUri = 'https://client.example/finish';
      const input = makeCreateGrantInput({
        id,
        client,
        subjectIds,
        accesses,
        finishUri
      });

      const { entity, accessToken } = GrantEntity.create(input);

      assert.equal(entity.state, 'ISSUED');
      assert.ok(entity.continueToken);
      assert.ok(entity.continueId);
      assert.ok(entity.lastContinuedAt instanceof Date);
      assert.ok(entity.createdAt instanceof Date);

      assert.equal(entity.interaction, undefined);

      assert.ok(accessToken);
      assert.ok(accessToken.value);
      assert.ok(accessToken.managementId);
      assert.equal(accessToken.expiresInSeconds, 600); // Default access token expiry
      assert.ok(accessToken.expiresAt instanceof Date);
      assert.equal(
        accessToken.expiresAt.getTime() - accessToken.createdAt.getTime(),
        600_000
      ); // Default access token expiry
      assert.ok(accessToken.createdAt instanceof Date);

      assert.equal(entity.accessTokens.length, 1);
      assert.equal(
        entity.accessTokens.find(
          (entityAccessToken) => entityAccessToken.value === accessToken.value
        ),
        accessToken
      );

      // Input fields are carried onto the created entity.
      assert.equal(entity.client, client);
      assert.deepEqual(entity.subjectIds, subjectIds);
      assert.deepEqual(entity.accesses, accesses);
      assert.deepEqual(entity.startMethods, []);
      const obj = entity.toObject();
      assert.equal(obj.id, id);
      assert.equal(obj.finishUri, finishUri);
      assert.equal(obj.spentAmounts, undefined); // Only initialized for interactive grants.
    });

    it('issues the access token with the given expiry', () => {
      const { accessToken } = GrantEntity.create(makeCreateGrantInput(), 30);

      assert.ok(accessToken);
      assert.equal(accessToken.expiresInSeconds, 30);
      assert.equal(
        accessToken.expiresAt.getTime() - accessToken.createdAt.getTime(),
        30_000
      );
    });

    it('leaves the grant in pending state without an access token and creates continuation information for interactive grants', () => {
      const id = randomUUID();
      const client = 'https://wallet.example/alice';
      const subjectIds = [{ format: 'email', id: 'alice@example.com' }];
      const accesses = [
        {
          type: AccessType.OUTGOING_PAYMENT,
          actions: [AccessAction.CREATE]
        }
      ];
      const finishUri = 'https://client.example/finish';
      const finishMethod = IFinishMethod.REDIRECT;
      const finishNonce = randomUUID();
      const input = makeCreateGrantInput({
        id,
        client,
        clientName: 'Test Client',
        subjectIds,
        accesses,
        finishUri,
        finishMethod,
        finishNonce,
        startMethods: ['REDIRECT']
      });

      const { entity, accessToken } = GrantEntity.create(input);

      assert.equal(entity.state, 'PENDING');
      assert.ok(entity.continueToken);
      assert.ok(entity.continueId);
      assert.ok(entity.lastContinuedAt instanceof Date);
      assert.ok(entity.lastContinuedAt!.getTime() <= Date.now());
      assert.ok(entity.createdAt instanceof Date);
      assert.ok(entity.createdAt.getTime() <= Date.now());

      assert.equal(entity.interaction, undefined); // This should not be initalized until startInteraction is called on the entity.

      assert.equal(accessToken, undefined);
      assert.equal(entity.accessTokens.length, 0);

      // Input fields are carried onto the created entity.
      assert.equal(entity.client, client);
      assert.deepEqual(entity.subjectIds, subjectIds);
      assert.deepEqual(entity.accesses, accesses);
      assert.deepEqual(entity.startMethods, ['REDIRECT']);
      const obj = entity.toObject();
      assert.equal(obj.id, id);
      assert.equal(obj.finishUri, finishUri);
      assert.equal(obj.finishMethod, finishMethod);
      assert.equal(obj.finishNonce, finishNonce);
      assert.deepEqual(obj.spentAmounts, {
        total: {
          debit: 0n,
          receive: 0n
        }
      });
    });

    it('treats the grant as continuable if any requested access is interactive', () => {
      const input = makeCreateGrantInput({
        startMethods: ['REDIRECT'],
        clientName: 'Test Client',
        accesses: [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] },
          {
            type: AccessType.OUTGOING_PAYMENT,
            actions: [AccessAction.CREATE]
          }
        ]
      });
      const { entity, accessToken } = GrantEntity.create(input);

      assert.equal(entity.state, 'PENDING');
      assert.ok(entity.continueToken);
      assert.ok(entity.continueId);
      assert.ok(entity.lastContinuedAt instanceof Date);
      assert.equal(entity.interaction, undefined); // This should not be initialized at this point.
      assert.equal(accessToken, undefined);

      const obj = entity.toObject();
      assert.deepEqual(obj.spentAmounts, {
        total: {
          debit: 0n,
          receive: 0n
        }
      });
    });

    it('throws InvalidGrantInputError when creating an interactive grant with a client that is a JWK', () => {
      const jwkClient: IJsonWebKey = {
        kty: 'OKP',
        kid: 'test-key',
        alg: 'EdDSA',
        crv: 'Ed25519',
        x: 'test-x-value'
      };
      const input = makeInteractiveCreateInput({ client: jwkClient });

      assert.throws(() => GrantEntity.create(input), InvalidGrantInputError);
    });

    it('throws InvalidGrantInputError when creating an interactive grant without a clientName', () => {
      const input = makeInteractiveCreateInput({ clientName: undefined });

      assert.throws(() => GrantEntity.create(input), InvalidGrantInputError);
    });

    it('throws InvalidGrantInputError when creating an interactive grant without startMethods', () => {
      const input = makeInteractiveCreateInput({ startMethods: [] });

      assert.throws(() => GrantEntity.create(input), InvalidGrantInputError);
    });

    describe('card authorization grant', () => {
      function makeCardGrantInput(
        overrides: Partial<
          Parameters<typeof GrantEntity.createCardAuthorization>[0]
        > = {}
      ): Parameters<typeof GrantEntity.createCardAuthorization>[0] {
        return {
          ...makeCreateGrantInput({ accesses: [makeCardAccess()] }),
          cardAuthorizationDeadline: new Date(Date.now() + 10_000),
          ...overrides
        };
      }

      it('creates a PENDING grant with no access token, continue credentials or interaction', () => {
        const entity =
          GrantEntity.createCardAuthorization(makeCardGrantInput());

        assert.equal(entity.state, GrantState.PENDING);
        assert.equal(entity.accessTokens.length, 0);
        assert.equal(entity.continueId, undefined);
        assert.equal(entity.continueToken, undefined);
        assert.equal(entity.interactionNonce, undefined);
        assert.deepEqual(entity.spentAmounts, {
          total: { debit: 0n, receive: 0n }
        });
      });

      it('keeps only the requestId of the card data on the access', () => {
        const cardAccess = makeCardAccess({
          pinBlock: 'pin-block',
          pwk: { key: 'key', kvc: 'kvc', iv: 'iv' }
        });
        const quoteAccess = {
          type: AccessType.QUOTE,
          actions: [AccessAction.CREATE]
        };

        const entity = GrantEntity.createCardAuthorization(
          makeCardGrantInput({ accesses: [cardAccess, quoteAccess] })
        );

        assert.deepEqual(entity.accesses, [
          {
            ...cardAccess,
            cardAuthorization: {
              requestId: cardAccess.cardAuthorization?.requestId
            }
          },
          quoteAccess
        ]);
      });

      it('stores the given decision deadline', () => {
        const cardAuthorizationDeadline = new Date(Date.now() + 30_000);

        const entity = GrantEntity.createCardAuthorization(
          makeCardGrantInput({ cardAuthorizationDeadline })
        );

        assert.deepEqual(
          entity.cardAuthorizationDeadline,
          cardAuthorizationDeadline
        );
        assert.deepEqual(
          entity.toObject().cardAuthorizationDeadline,
          cardAuthorizationDeadline
        );
      });

      it('throws InvalidGrantInputError when the request is not a valid card grant request', () => {
        assert.throws(
          () =>
            GrantEntity.createCardAuthorization(
              makeCardGrantInput({
                accesses: [{ ...makeCardAccess(), limits: undefined }]
              })
            ),
          InvalidGrantInputError
        );
      });

      it('throws CardAuthorizationTimeoutError when the decision deadline has passed', () => {
        assert.throws(
          () =>
            GrantEntity.createCardAuthorization(
              makeCardGrantInput({
                cardAuthorizationDeadline: new Date(Date.now() - 1)
              })
            ),
          CardAuthorizationTimeoutError
        );
      });
    });

    it('throws InvalidGrantInputError when an access has cardAuthorization', () => {
      const input = makeCreateGrantInput({ accesses: [makeCardAccess()] });

      assert.throws(() => GrantEntity.create(input), InvalidGrantInputError);
    });
  });

  describe('card authorization decision', () => {
    const resultTlvData = '8A023030910A0102030405060708090A';

    function makeCardGrant(overrides: Partial<IGrant> = {}): GrantEntity {
      const entity = GrantEntity.createCardAuthorization({
        ...makeCreateGrantInput({ accesses: [makeCardAccess()] }),
        cardAuthorizationDeadline: new Date(Date.now() + 10_000)
      });
      return GrantEntity.fromObject({ ...entity.toObject(), ...overrides });
    }

    describe('approve', () => {
      it('issues the grant with continue credentials and a new access token', () => {
        const grant = makeCardGrant();
        const approvedAt = Date.now();

        const { accessToken, continueId, continueToken } =
          grant.approveCardAuthorization(resultTlvData);

        assert.equal(grant.state, GrantState.ISSUED);
        assert.equal(grant.continueId, continueId);
        assert.equal(grant.continueToken, continueToken);
        assert.deepEqual(grant.accessTokens, [accessToken]);
        assert.equal(accessToken.revokedAt, undefined);
        // Expiry runs from the approval, not from the grant request.
        assert.ok(accessToken.createdAt.getTime() >= approvedAt);
        assert.equal(
          accessToken.expiresAt.getTime() - accessToken.createdAt.getTime(),
          accessToken.expiresInSeconds * 1000
        );
      });

      it('keeps the receiveAmount limit', () => {
        const grant = makeCardGrant();
        const limits = grant.accesses?.[0].limits;

        grant.approveCardAuthorization(resultTlvData);

        assert.deepEqual(grant.accesses?.[0].limits, limits);
      });
    });

    describe('decline', () => {
      it('revokes the grant with the access token and continue credentials it issues', () => {
        const grant = makeCardGrant();

        const { accessToken, continueId, continueToken } =
          grant.declineCardAuthorization(resultTlvData);

        assert.equal(grant.state, GrantState.REVOKED);
        assert.ok(continueId);
        assert.ok(continueToken);
        // Revoking clears them from the grant, so they no longer continue it.
        assert.equal(grant.continueId, undefined);
        assert.equal(grant.continueToken, undefined);
        assert.deepEqual(grant.accessTokens, [accessToken]);
        assert.ok(accessToken.revokedAt instanceof Date);
        assert.equal(
          grant.introspectAccessToken(accessToken.value).active,
          false
        );
      });

      it('sets the receiveAmount limit to 0', () => {
        const grant = makeCardGrant();
        const limits = grant.accesses?.[0].limits;

        grant.declineCardAuthorization(resultTlvData);

        assert.deepEqual(grant.accesses?.[0].limits, {
          ...limits,
          receiveAmount: '0'
        });
      });
    });

    for (const decision of ['approve', 'decline'] as const) {
      const decide = (grant: GrantEntity, tlvData = resultTlvData) =>
        decision === 'approve'
          ? grant.approveCardAuthorization(tlvData)
          : grant.declineCardAuthorization(tlvData);

      describe(decision, () => {
        it('stores the result tlvData next to the requestId', () => {
          const grant = makeCardGrant();
          const [{ cardAuthorization }] = grant.accesses ?? [];

          decide(grant);

          assert.deepEqual(grant.accesses?.[0].cardAuthorization, {
            requestId: cardAuthorization?.requestId,
            tlvData: resultTlvData
          });
        });

        it('throws NotCardAuthorizationGrantError for another grant', () => {
          const { entity } = GrantEntity.create(makeInteractiveCreateInput());

          assert.throws(() => decide(entity), NotCardAuthorizationGrantError);
        });

        it('throws CardAuthorizationFinalizedError once decided', () => {
          const grant = makeCardGrant();
          decide(grant);

          assert.throws(() => decide(grant), CardAuthorizationFinalizedError);
        });

        it('throws CardAuthorizationFinalizedError after the deadline', () => {
          const grant = makeCardGrant({
            cardAuthorizationDeadline: new Date(Date.now() - 1)
          });

          assert.throws(() => decide(grant), CardAuthorizationFinalizedError);
        });

        it('throws CardAuthorizationFinalizedError when the grant is no longer pending', () => {
          const grant = makeCardGrant({ state: GrantState.REVOKED });

          assert.throws(() => decide(grant), CardAuthorizationFinalizedError);
        });

        it('throws InvalidGrantInputError without tlvData', () => {
          const grant = makeCardGrant();

          assert.throws(() => decide(grant, ''), InvalidGrantInputError);
        });
      });
    }
  });

  describe('validateCardGrantRequest', () => {
    const walletAddress = 'https://wallet.example/alice';
    const quoteAccess = {
      type: AccessType.QUOTE,
      actions: [AccessAction.CREATE]
    };

    it('accepts a card grant request with only the outgoing-payment access', () => {
      assert.doesNotThrow(() =>
        GrantEntity.validateCardGrantRequest(makeCardRequest({}))
      );
    });

    it('accepts a quote create access without an identifier', () => {
      assert.doesNotThrow(() =>
        GrantEntity.validateCardGrantRequest(
          makeCardRequest({ accesses: [makeCardAccess(), quoteAccess] })
        )
      );
    });

    it('accepts a quote create access for the same wallet address', () => {
      assert.doesNotThrow(() =>
        GrantEntity.validateCardGrantRequest(
          makeCardRequest({
            accesses: [
              makeCardAccess(),
              { ...quoteAccess, identifier: walletAddress }
            ]
          })
        )
      );
    });

    it('accepts pinBlock with pwk', () => {
      assert.doesNotThrow(() =>
        GrantEntity.validateCardGrantRequest(
          makeCardRequest({
            accesses: [
              makeCardAccess({
                pinBlock: 'pin-block',
                pwk: { key: 'key', kvc: 'kvc', iv: 'iv' }
              })
            ]
          })
        )
      );
    });

    it('accepts an empty start list', () => {
      assert.doesNotThrow(() =>
        GrantEntity.validateCardGrantRequest(
          makeCardRequest({ startMethods: [] })
        )
      );
    });

    it('throws InvalidGrantInputError without limits.receiver', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(undefined, {
                  receiver: '',
                  receiveAmount: 100n,
                  assetCode: 'USD',
                  assetScale: 2
                })
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'limits.receiver is required with cardAuthorization'
        }
      );
    });

    it('throws InvalidGrantInputError without limits.receiveAmount', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(undefined, {
                  receiver: 'https://merchant.example/incoming-payments/1',
                  debitAmount: 100n,
                  assetCode: 'USD',
                  assetScale: 2
                })
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'limits.receiveAmount is required with cardAuthorization'
        }
      );
    });

    it('throws InvalidGrantInputError for cardAuthorization on a non outgoing-payment access', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                { ...makeCardAccess(), type: AccessType.INCOMING_PAYMENT }
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'cardAuthorization is only allowed on an outgoing-payment access'
        }
      );
    });

    it('throws InvalidGrantInputError for two accesses with cardAuthorization', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [makeCardAccess(), makeCardAccess()]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'exactly one access must carry cardAuthorization'
        }
      );
    });

    it('throws InvalidGrantInputError for an incoming-payment access', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(),
                {
                  type: AccessType.INCOMING_PAYMENT,
                  actions: [AccessAction.READ]
                }
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'the only other access allowed is a quote access with just the create action'
        }
      );
    });

    it('throws InvalidGrantInputError for a second outgoing-payment access', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(),
                {
                  type: AccessType.OUTGOING_PAYMENT,
                  actions: [AccessAction.READ],
                  identifier: walletAddress
                }
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'the only other access allowed is a quote access with just the create action'
        }
      );
    });

    it('throws InvalidGrantInputError for a quote access with an action other than create', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(),
                { type: AccessType.QUOTE, actions: [AccessAction.READ] }
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'the only other access allowed is a quote access with just the create action'
        }
      );
    });

    it('throws InvalidGrantInputError for a quote access with more actions than create', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(),
                {
                  type: AccessType.QUOTE,
                  actions: [AccessAction.CREATE, AccessAction.READ]
                }
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'the only other access allowed is a quote access with just the create action'
        }
      );
    });

    it('throws InvalidGrantInputError for a quote access for another wallet address', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [
                makeCardAccess(),
                { ...quoteAccess, identifier: 'https://wallet.example/bob' }
              ]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'the quote access must be for the same wallet address as the card access'
        }
      );
    });

    it('throws InvalidGrantInputError for two quote accesses', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [makeCardAccess(), quoteAccess, quoteAccess]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message:
            'a card grant request allows at most one access besides the card access'
        }
      );
    });

    it('throws InvalidGrantInputError for pinBlock without pwk', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({
              accesses: [makeCardAccess({ pinBlock: 'pin-block' })]
            })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'cardAuthorization.pwk is required with pinBlock'
        }
      );
    });

    it('throws InvalidGrantInputError without tlvData', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({ accesses: [makeCardAccess({ tlvData: '' })] })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'cardAuthorization.tlvData is required'
        }
      );
    });

    it('throws InvalidGrantInputError without requestId', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({ accesses: [makeCardAccess({ requestId: '' })] })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'cardAuthorization.requestId is required'
        }
      );
    });

    it('throws InvalidGrantInputError for interact start methods', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({ startMethods: ['REDIRECT'] })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'a card grant request must not include interact'
        }
      );
    });

    it('throws InvalidGrantInputError for an interact finish method', () => {
      assert.throws(
        () =>
          GrantEntity.validateCardGrantRequest(
            makeCardRequest({ finishMethod: 'REDIRECT' })
          ),
        {
          name: 'InvalidGrantInputError',
          message: 'a card grant request must not include interact'
        }
      );
    });
  });

  describe('stateTransition', () => {
    function transition(entity: GrantEntity, newState: GrantState): void {
      (
        entity as unknown as {
          stateTransition: (state: GrantState) => void;
        }
      ).stateTransition(newState);
    }

    it('allows valid transitions used by the grant lifecycle', () => {
      const pending = makeContinuableGrant({ state: GrantState.PENDING });
      transition(pending, GrantState.ISSUED);
      assert.equal(pending.state, GrantState.ISSUED);

      const approved = makeContinuableGrant({ state: GrantState.APPROVED });
      transition(approved, GrantState.ISSUED);
      assert.equal(approved.state, GrantState.ISSUED);
    });

    it('allows valid transitions used by revocation', () => {
      const pending = makeContinuableGrant({ state: GrantState.PENDING });
      transition(pending, GrantState.REVOKED);
      assert.equal(pending.state, GrantState.REVOKED);

      const processing = makeContinuableGrant({ state: GrantState.PROCESSING });
      transition(processing, GrantState.REVOKED);
      assert.equal(processing.state, GrantState.REVOKED);

      const approved = makeContinuableGrant({ state: GrantState.APPROVED });
      transition(approved, GrantState.REVOKED);
      assert.equal(approved.state, GrantState.REVOKED);

      const issued = makeContinuableGrant({ state: GrantState.ISSUED });
      transition(issued, GrantState.REVOKED);
      assert.equal(issued.state, GrantState.REVOKED);
    });

    it('rejects impossible transitions', () => {
      const issued = makeContinuableGrant({ state: GrantState.ISSUED });
      assert.throws(
        () => transition(issued, GrantState.REJECTED),
        (err: Error) =>
          err instanceof InvalidGrantError &&
          err.message ===
            `Invalid state transition from ${GrantState.ISSUED} to ${GrantState.REJECTED}`
      );

      const revoked = makeContinuableGrant({ state: GrantState.REVOKED });
      assert.throws(
        () => transition(revoked, GrantState.PENDING),
        (err: Error) =>
          err instanceof InvalidGrantError &&
          err.message ===
            `Invalid state transition from ${GrantState.REVOKED} to ${GrantState.PENDING}`
      );

      const rejected = makeContinuableGrant({ state: GrantState.REJECTED });
      assert.throws(
        () => transition(rejected, GrantState.ISSUED),
        (err: Error) =>
          err instanceof InvalidGrantError &&
          err.message ===
            `Invalid state transition from ${GrantState.REJECTED} to ${GrantState.ISSUED}`
      );
    });
  });

  describe('rotateAccessToken', () => {
    function makeIssuedGrant() {
      const { entity, accessToken } = GrantEntity.create(
        makeCreateGrantInput({
          accesses: [
            { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
          ]
        })
      );
      assert.ok(accessToken);
      return { entity, accessToken };
    }

    it('issues a new token, revokes the old one, and preserves grant state', () => {
      const { entity, accessToken } = makeIssuedGrant();

      const rotated = entity.rotateAccessToken(
        accessToken.value,
        accessToken.managementId
      );

      assert.ok(rotated.value);
      assert.ok(rotated.managementId);
      assert.notEqual(rotated.value, accessToken.value);
      assert.notEqual(rotated.managementId, accessToken.managementId);
      assert.ok(rotated.createdAt instanceof Date);
      assert.equal(rotated.expiresInSeconds, 600);

      // Old token is now revoked on the entity.
      const revoked = entity.accessTokens.find(
        (t) => t.value === accessToken.value
      );
      assert.ok(revoked);
      assert.ok(revoked.revokedAt instanceof Date);

      // New token is present on the entity.
      const fresh = entity.accessTokens.find((t) => t.value === rotated.value);
      assert.ok(fresh);
      assert.equal(fresh.revokedAt, undefined);

      // Grant state is unchanged.
      assert.equal(entity.state, 'ISSUED');
    });

    it('issues the new token with the given expiry', () => {
      const { entity, accessToken } = makeIssuedGrant();

      const rotated = entity.rotateAccessToken(
        accessToken.value,
        accessToken.managementId,
        30
      );

      assert.equal(rotated.expiresInSeconds, 30);
      assert.equal(
        rotated.expiresAt.getTime() - rotated.createdAt.getTime(),
        30_000
      );
    });

    it('throws UnknownAccessTokenError for an unknown token value', () => {
      const { entity } = makeIssuedGrant();

      assert.throws(
        () => entity.rotateAccessToken('unknown-value', 'any-id'),
        UnknownAccessTokenError
      );
    });

    it('throws UnknownAccessTokenError when the managementId does not match', () => {
      const { entity, accessToken } = makeIssuedGrant();

      assert.throws(
        () =>
          entity.rotateAccessToken(accessToken.value, 'wrong-management-id'),
        UnknownAccessTokenError
      );
    });

    it('throws InvalidTokenRotationError when the token is already revoked', () => {
      const { entity, accessToken } = makeIssuedGrant();

      entity.revokeAccessToken(accessToken.value, accessToken.managementId);

      assert.throws(
        () =>
          entity.rotateAccessToken(accessToken.value, accessToken.managementId),
        InvalidTokenRotationError
      );
    });

    it('throws UnknownAccessTokenError for a revoked token with a mismatched managementId', () => {
      const { entity, accessToken } = makeIssuedGrant();

      entity.revokeAccessToken(accessToken.value, accessToken.managementId);

      assert.throws(
        () =>
          entity.rotateAccessToken(accessToken.value, 'wrong-management-id'),
        UnknownAccessTokenError
      );
    });

    it('throws InvalidTokenRotationError when the token has expired', (context) => {
      const { entity, accessToken } = makeIssuedGrant();

      context.mock.timers.enable({
        apis: ['Date'],
        now: accessToken.expiresAt.getTime() + 1
      });

      assert.throws(
        () =>
          entity.rotateAccessToken(accessToken.value, accessToken.managementId),
        InvalidTokenRotationError
      );
    });
  });

  describe('continue', () => {
    it('rejects an invalid continue token or continue id', () => {
      const entity = makeContinuableGrant();

      assert.throws(
        () => entity.continue('wrong-token', entity.continueId!),
        InvalidContinuationError
      );
      assert.throws(
        () => entity.continue(entity.continueToken!, 'wrong-id'),
        InvalidContinuationError
      );
    });

    it('rejects continuation within the poll window after lastContinuedAt', () => {
      const { entity } = GrantEntity.create(makeInteractiveCreateInput());

      assert.throws(
        () => entity.continue(entity.continueToken!, entity.continueId!),
        (err: Error) =>
          err instanceof ContinuationTooFastError &&
          err.message === 'Cannot continue grant too soon'
      );
    });

    it('rotates the continue token when the grant is pending and no interact ref is provided', () => {
      const entity = makeContinuableGrant();
      const prevToken = entity.continueToken!;
      const prevId = entity.continueId!;

      const accessToken = entity.continue(prevToken, prevId);

      assert.equal(accessToken, undefined);
      assert.equal(entity.state, GrantState.PENDING);
      assert.ok(entity.continueToken);
      assert.notEqual(entity.continueToken, prevToken);
      assert.notEqual(entity.continueId, prevId);
      assert.ok(entity.lastContinuedAt!.getTime() <= Date.now());
      assert.equal(entity.accessTokens.length, 0);
    });

    it('rotates the continue token when the grant is issued and no interact ref is provided', () => {
      const { entity: created } = GrantEntity.create(makeCreateGrantInput());
      const entity = GrantEntity.fromObject({
        ...created.toObject(),
        lastContinuedAt: new Date(0)
      });
      const prevToken = entity.continueToken!;
      const prevId = entity.continueId!;

      const accessToken = entity.continue(prevToken, prevId);

      assert.equal(accessToken, undefined);
      assert.equal(entity.state, GrantState.ISSUED);
      assert.ok(entity.continueToken);
      assert.notEqual(entity.continueToken, prevToken);
      assert.notEqual(entity.continueId, prevId);
      assert.equal(entity.accessTokens.length, 1);
    });

    it('issues an access token and marks the grant issued when approved without an interact ref', () => {
      const entity = makeContinuableGrant({ state: GrantState.APPROVED });
      const token = entity.continueToken!;
      const id = entity.continueId!;

      const accessToken = entity.continue(token, id);

      assert.equal(entity.state, GrantState.ISSUED);
      assert.ok(entity.continueToken);
      assert.ok(entity.continueId);
      assert.notEqual(entity.continueToken, token);
      assert.notEqual(entity.continueId, id);
      assert.ok(accessToken);
      assert.ok(accessToken.value);
      assert.ok(accessToken.managementId);
      assert.equal(accessToken.expiresInSeconds, 600);
      assert.equal(
        accessToken.expiresAt.getTime() - accessToken.createdAt.getTime(),
        600_000
      );
      assert.equal(entity.accessTokens.length, 1);
      assert.equal(
        entity.accessTokens.find(
          (entityAccessToken) => entityAccessToken.value === accessToken.value
        ),
        accessToken
      );
    });

    it('rejects continuation without an interact ref when the grant is not pending, issued, or approved', () => {
      const entity = makeContinuableGrant({ state: GrantState.PROCESSING });

      assert.throws(
        () => entity.continue(entity.continueToken!, entity.continueId!),
        (err: Error) =>
          err instanceof InvalidGrantError &&
          err.message === 'Grant is not in a state that can be continued'
      );
    });

    it('requires an interact ref when the grant has a finish method', () => {
      const { entity: created } = GrantEntity.create(
        makeInteractiveCreateInput({
          finishMethod: IFinishMethod.REDIRECT,
          finishUri: 'https://client.example/finish'
        })
      );
      const entity = GrantEntity.fromObject({
        ...created.toObject(),
        lastContinuedAt: new Date(0)
      });

      assert.throws(
        () => entity.continue(entity.continueToken!, entity.continueId!),
        (err: Error) =>
          err instanceof InvalidGrantError &&
          err.message === 'Grant requires an interaction reference to continue'
      );
    });

    it('issues an access token when continued with an approved interact ref', () => {
      const entity = makeContinuableGrant();
      const interaction = entity.startInteraction();
      entity.handleInteraction(InteractionState.APPROVED);
      entity.finishInteraction(entity.interactionNonce!);
      const prevToken = entity.continueToken!;
      const prevId = entity.continueId!;

      const accessToken = entity.continue(
        prevToken,
        prevId,
        interaction.interactRef
      );

      assert.equal(entity.state, GrantState.ISSUED);
      assert.ok(entity.continueToken);
      assert.ok(entity.continueId);
      assert.notEqual(entity.continueToken, prevToken);
      assert.notEqual(entity.continueId, prevId);
      assert.ok(accessToken);
      assert.equal(accessToken.expiresInSeconds, 600); // Default access token expiry
      assert.equal(
        accessToken.expiresAt.getTime() - accessToken.createdAt.getTime(),
        600_000
      ); // Default access token expiry
      assert.equal(entity.accessTokens.length, 1);
      assert.equal(
        entity.accessTokens.find(
          (entityAccessToken) => entityAccessToken.value === accessToken.value
        ),
        accessToken
      );
    });

    it('rejects continuation when a grant interaction was rejected', () => {
      const entity = makeContinuableGrant();
      const interaction = entity.startInteraction();
      entity.handleInteraction(InteractionState.REJECTED);
      entity.finishInteraction(entity.interactionNonce!);

      assert.equal(entity.state, GrantState.REJECTED);

      assert.throws(
        () =>
          entity.continue(
            entity.continueToken!,
            entity.continueId!,
            interaction.interactRef
          ),
        (err: Error) =>
          err instanceof InvalidContinuationError &&
          err.message ===
            'Current state REJECTED is a finalized state and cannot be changed'
      );

      assert.equal(entity.state, GrantState.REJECTED);
      assert.equal(entity.accessTokens.length, 0);
    });

    it('rejects an unknown or unmatched interact ref', () => {
      const entity = makeContinuableGrant();
      const token = entity.continueToken!;
      const id = entity.continueId!;

      assert.throws(
        () => entity.continue(token, id, 'missing-interact-ref'),
        InvalidInteractionError
      );

      const interaction = entity.startInteraction();
      assert.throws(
        () => entity.continue(token, id, interaction.interactRef),
        InvalidInteractionError
      );
    });
  });

  describe('revoke', () => {
    it('finalizes the grant as revoked and clears continue credentials', () => {
      const entity = makeContinuableGrant();
      const token = entity.continueToken!;
      const id = entity.continueId!;

      const revokedTokens = entity.revoke(token, id);

      assert.equal(entity.state, GrantState.REVOKED);
      assert.equal(entity.continueToken, undefined);
      assert.equal(entity.continueId, undefined);
      assert.deepEqual(revokedTokens, []);
    });

    it('revokes an issued grant using its continue credentials', () => {
      const { entity: created, accessToken } = GrantEntity.create(
        makeCreateGrantInput()
      );
      assert.ok(accessToken);
      const entity = GrantEntity.fromObject({
        ...created.toObject(),
        lastContinuedAt: new Date(0)
      });

      const revokedTokens = entity.revoke(
        entity.continueToken!,
        entity.continueId!
      );

      assert.equal(entity.state, GrantState.REVOKED);
      assert.equal(entity.continueToken, undefined);
      assert.equal(entity.continueId, undefined);
      assert.equal(revokedTokens.length, 1);
      assert.equal(revokedTokens[0].value, accessToken.value);
    });

    it('revokes active access tokens on the grant', () => {
      const continuable = makeContinuableGrant();
      const { accessToken } = GrantEntity.create(makeCreateGrantInput());
      assert.ok(accessToken);

      const entity = GrantEntity.fromObject({
        ...continuable.toObject(),
        accessTokens: [accessToken]
      });

      const revokedTokens = entity.revoke(
        entity.continueToken!,
        entity.continueId!
      );

      assert.equal(entity.state, GrantState.REVOKED);
      assert.equal(entity.continueToken, undefined);
      assert.equal(entity.continueId, undefined);
      assert.equal(revokedTokens.length, 1);
      assert.equal(revokedTokens[0].value, accessToken.value);
      assert.ok(revokedTokens[0].revokedAt instanceof Date);
    });

    it('rejects an invalid continue token or continue id', () => {
      const entity = makeContinuableGrant();

      assert.throws(
        () => entity.revoke('wrong-token', entity.continueId!),
        (err: Error) =>
          err instanceof InvalidContinuationError &&
          err.message === 'Invalid continue token or continue id'
      );
      assert.throws(
        () => entity.revoke(entity.continueToken!, 'wrong-id'),
        (err: Error) =>
          err instanceof InvalidContinuationError &&
          err.message === 'Invalid continue token or continue id'
      );
    });

    it('rejects revoking a grant that has already been finalized', () => {
      const entity = makeContinuableGrant();
      entity.revoke(entity.continueToken!, entity.continueId!);

      assert.throws(
        () => entity.revoke('token', 'id'),
        (err: Error) =>
          err instanceof InvalidContinuationError &&
          err.message ===
            `Current state ${GrantState.REVOKED} is a finalized state and cannot be changed`
      );
    });
  });

  describe('revokeAccessToken', () => {
    function makeIssuedGrantWithToken() {
      const { entity, accessToken } = GrantEntity.create(
        makeCreateGrantInput()
      );
      assert.ok(accessToken);
      return { entity, accessToken };
    }

    it('revokes a valid token when managementId matches', () => {
      const { entity, accessToken } = makeIssuedGrantWithToken();

      assert.equal(
        entity.introspectAccessToken(accessToken.value).active,
        true
      );

      const revoked = entity.revokeAccessToken(
        accessToken.value,
        accessToken.managementId
      );

      assert.ok(revoked.revokedAt);
      assert.equal(
        entity.accessTokens.find((t) => t.value === accessToken.value)
          ?.revokedAt,
        revoked.revokedAt
      );
      assert.equal(
        entity.introspectAccessToken(accessToken.value).active,
        false
      );
    });

    it('is idempotent when the token is already revoked', () => {
      const { entity, accessToken } = makeIssuedGrantWithToken();
      const first = entity.revokeAccessToken(
        accessToken.value,
        accessToken.managementId
      );
      const second = entity.revokeAccessToken(
        accessToken.value,
        accessToken.managementId
      );

      assert.equal(second.revokedAt?.getTime(), first.revokedAt?.getTime());
    });

    it('rejects an unknown token value', () => {
      const { entity, accessToken } = makeIssuedGrantWithToken();

      assert.throws(
        () =>
          entity.revokeAccessToken('unknown-token', accessToken.managementId),
        UnknownAccessTokenError
      );
    });

    it('rejects a mismatched managementId', () => {
      const { entity, accessToken } = makeIssuedGrantWithToken();

      assert.throws(
        () =>
          entity.revokeAccessToken(accessToken.value, 'wrong-management-id'),
        UnknownAccessTokenError
      );
    });
  });
  describe('startInteraction', () => {
    it('creates a pending interaction when the grant is pending', () => {
      const entity = makeContinuableGrant();

      const { nonce, clientUri, clientName, ...interaction } =
        entity.startInteraction();

      assert.ok(interaction.interactRef);
      assert.equal(nonce, entity.interactionNonce);
      assert.equal(clientUri, entity.client);
      assert.equal(clientName, entity.clientName);
      assert.equal(typeof interaction.createdAt.getTime(), 'number');
      assert.equal(
        interaction.expiresAt.getTime(),
        interaction.createdAt.getTime() + 600_000
      ); // Default interaction expiry
      assert.equal(interaction.state, InteractionState.PENDING);

      assert.equal(entity.state, GrantState.PENDING);
      assert.deepEqual(entity.interaction, interaction);
    });

    it('throws InvalidInteractionError when the grant has no start methods', () => {
      const entity = GrantEntity.fromObject({
        id: randomUUID(),
        state: GrantState.PENDING
      } as IGrant);

      assert.throws(
        () => entity.startInteraction(),
        (err: Error) => {
          assert(err instanceof InvalidInteractionError);
          return true;
        }
      );
    });

    it('throws InvalidGrantError when the grant is not pending', () => {
      for (const state of [
        GrantState.PROCESSING,
        GrantState.APPROVED,
        GrantState.ISSUED,
        GrantState.REVOKED,
        GrantState.REJECTED
      ]) {
        const entity = GrantEntity.fromObject({
          id: randomUUID(),
          startMethods: ['REDIRECT'],
          interactionNonce: randomUUID(),
          state
        } as IGrant);

        assert.throws(
          () => entity.startInteraction(),
          (err: Error) => {
            assert(err instanceof InvalidGrantError);
            return true;
          }
        );
      }
    });
  });

  describe('introspectAccessToken', () => {
    function createIssuedGrant(accesses = makeCreateGrantInput().accesses) {
      const input = makeCreateGrantInput({ accesses });
      const { entity, accessToken } = GrantEntity.create(input);
      assert.ok(accessToken); // Non-interactive grants issue a token immediately.
      return { entity, accessToken };
    }

    it('returns active: false for a value that does not match any access token', () => {
      const { entity } = createIssuedGrant();

      const result = entity.introspectAccessToken('unknown-token-value');

      assert.deepEqual(result, { active: false });
    });

    it('returns active: false for a revoked access token', () => {
      const { entity, accessToken } = createIssuedGrant();
      entity.revokeAccessToken(accessToken.value, accessToken.managementId);

      const result = entity.introspectAccessToken(accessToken.value);

      assert.deepEqual(result, { active: false });
    });

    it('returns active: false for an expired access token', (context) => {
      const now = Date.now();
      context.mock.timers.enable({ apis: ['Date'], now });

      const { entity, accessToken } = createIssuedGrant();
      context.mock.timers.tick(accessToken.expiresInSeconds * 1000 + 1);

      const result = entity.introspectAccessToken(accessToken.value);

      assert.deepEqual(result, { active: false });
    });

    it('returns active: true with the grant accesses when no requestedAccesses are given', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const result = entity.introspectAccessToken(accessToken.value);

      assert.deepEqual(result, { active: true, access: accesses });
    });

    it('returns active: true with the matching access items when the grant covers every requested access', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] },
        { type: AccessType.QUOTE, actions: [AccessAction.CREATE] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const result = entity.introspectAccessToken(accessToken.value, [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ]);

      assert.deepEqual(result, {
        active: true,
        access: [accesses[0]]
      });
    });

    it('returns active: true when the requested actions are a subset of the actions on a matching grant access item', () => {
      const accesses = [
        {
          type: AccessType.INCOMING_PAYMENT,
          actions: [AccessAction.READ, AccessAction.CREATE]
        }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const requestedAccesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ];
      const result = entity.introspectAccessToken(
        accessToken.value,
        requestedAccesses
      );

      assert.deepEqual(result, { active: true, access: [accesses[0]] });
    });

    it('returns active: true with no access when a matching access item does not have sufficiently overlapping actions', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const requestedAccesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.CREATE] }
      ];
      const result = entity.introspectAccessToken(
        accessToken.value,
        requestedAccesses
      );

      assert.deepEqual(result, { active: true, access: [] });
    });

    it('returns active: true with no access when a matching access item only has a subset of the requested actions', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.CREATE] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const requestedAccesses = [
        {
          type: AccessType.INCOMING_PAYMENT,
          actions: [AccessAction.CREATE, AccessAction.READ]
        }
      ];
      const result = entity.introspectAccessToken(
        accessToken.value,
        requestedAccesses
      );

      assert.deepEqual(result, { active: true, access: [] });
    });

    it('returns active: true when a read request matches a grant access item with read-all', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ_ALL] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const requestedAccesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ];
      const result = entity.introspectAccessToken(
        accessToken.value,
        requestedAccesses
      );

      assert.deepEqual(result, { active: true, access: [accesses[0]] });
    });

    it('returns active: true when a list request matches a grant access item with list-all', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.LIST_ALL] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const requestedAccesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.LIST] }
      ];
      const result = entity.introspectAccessToken(
        accessToken.value,
        requestedAccesses
      );

      assert.deepEqual(result, { active: true, access: [accesses[0]] });
    });

    it('returns active: true with only the covered access items when the grant does not cover every requested access', () => {
      const accesses = [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
      ];
      const { entity, accessToken } = createIssuedGrant(accesses);

      const result = entity.introspectAccessToken(accessToken.value, [
        { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] },
        {
          type: AccessType.OUTGOING_PAYMENT,
          actions: [AccessAction.CREATE]
        }
      ]);

      assert.deepEqual(result, { active: true, access: [accesses[0]] });
    });

    describe('identifier', () => {
      const walletAddress = 'https://wallet.example/alice';

      it('matches a grant access item with an identifier when the request omits one', () => {
        const accesses = [
          {
            type: AccessType.INCOMING_PAYMENT,
            actions: [AccessAction.READ],
            identifier: walletAddress
          }
        ];
        const { entity, accessToken } = createIssuedGrant(accesses);

        const result = entity.introspectAccessToken(accessToken.value, [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
        ]);

        assert.deepEqual(result, { active: true, access: [accesses[0]] });
      });

      it('matches when the requested identifier equals the grant identifier', () => {
        const accesses = [
          {
            type: AccessType.INCOMING_PAYMENT,
            actions: [AccessAction.READ],
            identifier: walletAddress
          }
        ];
        const { entity, accessToken } = createIssuedGrant(accesses);

        const result = entity.introspectAccessToken(accessToken.value, [
          {
            type: AccessType.INCOMING_PAYMENT,
            actions: [AccessAction.READ],
            identifier: walletAddress
          }
        ]);

        assert.deepEqual(result, { active: true, access: [accesses[0]] });
      });

      it('matches a grant access item without an identifier when the request sets one', () => {
        const accesses = [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
        ];
        const { entity, accessToken } = createIssuedGrant(accesses);

        const result = entity.introspectAccessToken(accessToken.value, [
          {
            type: AccessType.INCOMING_PAYMENT,
            actions: [AccessAction.READ],
            identifier: walletAddress
          }
        ]);

        assert.deepEqual(result, { active: true, access: [accesses[0]] });
      });

      it('does not match when the requested identifier differs from the grant identifier', () => {
        const accesses = [
          {
            type: AccessType.INCOMING_PAYMENT,
            actions: [AccessAction.READ],
            identifier: walletAddress
          }
        ];
        const { entity, accessToken } = createIssuedGrant(accesses);

        const result = entity.introspectAccessToken(accessToken.value, [
          {
            type: AccessType.INCOMING_PAYMENT,
            actions: [AccessAction.READ],
            identifier: 'https://wallet.example/bob'
          }
        ]);

        assert.deepEqual(result, { active: true, access: [] });
      });
    });
    describe('finishInteraction', () => {
      function makeGrant(overrides: Partial<IGrant> = {}): GrantEntity {
        return GrantEntity.fromObject({
          id: randomUUID(),
          state: GrantState.PENDING,
          startMethods: ['REDIRECT'],
          ...overrides
        } as IGrant);
      }

      it('transitions the grant to APPROVED when the interaction was approved', () => {
        const createdAt = new Date();
        const nonce = generateNonce();
        const entity = makeGrant({
          interactionNonce: nonce,
          interaction: {
            interactRef: randomUUID(),
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 600_000),
            state: InteractionState.APPROVED
          }
        });

        const result = entity.finishInteraction(nonce);

        assert.equal(entity.state, GrantState.APPROVED);
        assert.equal(result.id, entity.id);
        assert.equal(result.state, GrantState.APPROVED);
      });

      it('preserves the continue credentials when the interaction was approved', () => {
        const { entity: created } = GrantEntity.create(
          makeInteractiveCreateInput()
        );
        const entity = GrantEntity.fromObject({
          ...created.toObject(),
          lastContinuedAt: new Date(0)
        });
        const continueToken = entity.continueToken!;
        const continueId = entity.continueId!;
        const lastContinuedAt = entity.lastContinuedAt;

        entity.startInteraction();
        entity.handleInteraction(InteractionState.APPROVED);
        const result = entity.finishInteraction(entity.interactionNonce!);

        assert.equal(entity.state, GrantState.APPROVED);
        assert.equal(entity.continueToken, continueToken);
        assert.equal(entity.continueId, continueId);
        assert.equal(entity.lastContinuedAt, lastContinuedAt);
        assert.equal(result.continueToken, continueToken);
        assert.equal(result.continueId, continueId);

        const accessToken = entity.continue(continueToken, continueId);

        assert.ok(accessToken);
        assert.equal(entity.state, GrantState.ISSUED);
        assert.ok(entity.continueToken);
        assert.notEqual(entity.continueToken, continueToken);
        assert.notEqual(entity.continueId, continueId);
      });

      it('clears the continue credentials when the interaction was rejected', () => {
        const { entity } = GrantEntity.create(makeInteractiveCreateInput());
        assert.ok(entity.continueToken);

        entity.startInteraction();
        entity.handleInteraction(InteractionState.REJECTED);
        entity.finishInteraction(entity.interactionNonce!);

        assert.equal(entity.state, GrantState.REJECTED);
        assert.equal(entity.continueToken, undefined);
        assert.equal(entity.continueId, undefined);
      });

      it('finalizes the grant as REJECTED when the interaction was rejected', () => {
        const nonce = generateNonce();
        const createdAt = new Date();
        const entity = makeGrant({
          interactionNonce: nonce,
          interaction: {
            interactRef: randomUUID(),
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 600_000),
            state: InteractionState.REJECTED
          }
        });

        const result = entity.finishInteraction(nonce);

        assert.equal(entity.state, GrantState.REJECTED);
        assert.equal(result.state, GrantState.REJECTED);
      });

      it('throws InvalidInteractionError when the interaction is still pending', () => {
        const createdAt = new Date();
        const entity = makeGrant({
          interaction: {
            interactRef: randomUUID(),
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 600_000),
            state: InteractionState.PENDING
          }
        });

        assert.throws(
          () => entity.finishInteraction(entity.interactionNonce as string),
          (err: Error) => {
            assert(err instanceof InvalidInteractionError);
            return true;
          }
        );
        assert.equal(entity.state, GrantState.PENDING);
      });

      it('throws UnknownInteractionError when there is no interaction on the grant', () => {
        const entity = makeGrant();

        assert.throws(
          () => entity.finishInteraction('any-nonce'),
          (err: Error) => {
            assert(err instanceof UnknownInteractionError);
            return true;
          }
        );
      });

      it('throws UnknownInteractionError when the provided nonce does not match', () => {
        const createdAt = new Date();
        const entity = makeGrant({
          interactionNonce: generateNonce(),
          interaction: {
            interactRef: randomUUID(),
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 600_000),
            state: InteractionState.APPROVED
          }
        });

        assert.throws(
          () => entity.finishInteraction('wrong-nonce'),
          (err: Error) => {
            assert(err instanceof UnknownInteractionError);
            return true;
          }
        );
        assert.equal(entity.state, GrantState.PENDING);
      });

      it('throws InvalidGrantError when the grant is already FINALIZED', () => {
        const nonce = generateNonce();
        const createdAt = new Date();
        const entity = makeGrant({
          state: GrantState.ISSUED,
          interactionNonce: nonce,
          interaction: {
            interactRef: randomUUID(),
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 600_000),
            state: InteractionState.APPROVED
          }
        });

        assert.throws(
          () => entity.finishInteraction(nonce),
          (err: Error) => {
            assert(err instanceof InvalidGrantError);
            return true;
          }
        );
      });

      it('throws InvalidGrantError when the grant is already APPROVED', () => {
        const nonce = generateNonce();
        const createdAt = new Date();
        const entity = makeGrant({
          interactionNonce: nonce,
          state: GrantState.APPROVED,
          interaction: {
            interactRef: randomUUID(),
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 600_000),
            state: InteractionState.APPROVED
          }
        });

        assert.throws(
          () => entity.finishInteraction(nonce),
          (err: Error) => {
            assert(err instanceof InvalidGrantError);
            return true;
          }
        );
      });
    });
  });

  describe('validateAndUpdateSpentAmounts', () => {
    const limits = (overrides: Partial<IAccessLimit> = {}): IAccessLimit =>
      ({
        receiver: 'https://wallet.example/bob',
        assetCode: 'USD',
        assetScale: 2,
        ...overrides
      }) as IAccessLimit;

    function makeGrantWithOutgoingPaymentAccess(
      overrides: {
        limits?: IAccessLimit;
        spentAmounts?: ISpentAmounts;
        state?: GrantState;
      } = {}
    ): GrantEntity {
      return GrantEntity.fromObject({
        id: randomUUID(),
        createdAt: new Date(),
        state: overrides.state ?? GrantState.ISSUED,
        accessTokens: [],
        accesses: [
          {
            type: AccessType.OUTGOING_PAYMENT,
            actions: [AccessAction.CREATE],
            ...(overrides.limits ? { limits: overrides.limits } : {})
          }
        ],
        spentAmounts: overrides.spentAmounts ?? {
          total: { debit: 0n, receive: 0n }
        }
      } as IGrant);
    }

    it('throws InvalidGrantError when the grant has no outgoing payment access', () => {
      const entity = GrantEntity.fromObject({
        id: randomUUID(),
        createdAt: new Date(),
        state: GrantState.ISSUED,
        accessTokens: [],
        accesses: [
          { type: AccessType.INCOMING_PAYMENT, actions: [AccessAction.READ] }
        ],
        spentAmounts: { total: { debit: 0n, receive: 0n } }
      } as IGrant);

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            debitAmountValue: '10',
            createdAt: new Date().toISOString()
          }),
        InvalidGrantError
      );
    });

    it('throws InvalidGrantError when spent amounts have not been initialized', () => {
      const entity = GrantEntity.fromObject({
        id: randomUUID(),
        createdAt: new Date(),
        state: GrantState.ISSUED,
        accessTokens: [],
        accesses: [
          { type: AccessType.OUTGOING_PAYMENT, actions: [AccessAction.CREATE] }
        ]
      } as IGrant);

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            debitAmountValue: '10',
            createdAt: new Date().toISOString()
          }),
        InvalidGrantError
      );
    });

    const nonIssuedStates = (Object.keys(GrantState) as GrantState[]).filter(
      (state) => state !== GrantState.ISSUED
    );

    for (const state of nonIssuedStates) {
      it(`throws InvalidGrantError when the grant state is ${state}`, () => {
        const entity = makeGrantWithOutgoingPaymentAccess({ state });

        assert.throws(
          () =>
            entity.validateAndUpdateSpentAmounts({
              debitAmountValue: '10',
              createdAt: new Date().toISOString()
            }),
          InvalidGrantError
        );
      });
    }

    const invalidAmountValues = [
      { description: 'not a valid integer string', value: 'abc' },
      { description: 'a decimal string', value: '10.5' },
      { description: 'zero', value: '0' },
      { description: 'negative', value: '-10' }
    ];

    const amountFields = ['debitAmountValue', 'receiveAmountValue'] as const;

    for (const field of amountFields) {
      for (const { description, value } of invalidAmountValues) {
        it(`throws InvalidGrantInputError when ${field} is ${description}`, () => {
          const entity = makeGrantWithOutgoingPaymentAccess({
            limits: limits({ debitAmount: 100n, receiveAmount: 100n })
          });

          assert.throws(
            () =>
              entity.validateAndUpdateSpentAmounts({
                [field]: value,
                createdAt: new Date().toISOString()
              }),
            InvalidGrantInputError
          );

          const obj = entity.toObject();
          assert.equal(obj.spentAmounts?.total.debit, 0n);
          assert.equal(obj.spentAmounts?.total.receive, 0n);
        });
      }
    }

    it('leaves both totals unchanged when one amount value is invalid, even if the other is valid', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({ debitAmount: 100n, receiveAmount: 100n })
      });

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            debitAmountValue: '10',
            receiveAmountValue: '-5',
            createdAt: new Date().toISOString()
          }),
        InvalidGrantInputError
      );

      const obj = entity.toObject();
      assert.equal(obj.spentAmounts?.total.debit, 0n);
      assert.equal(obj.spentAmounts?.total.receive, 0n);
    });

    it('updates the debit and receive totals without validating a limit when the access has no limits', () => {
      const entity = makeGrantWithOutgoingPaymentAccess();

      const result = entity.validateAndUpdateSpentAmounts({
        debitAmountValue: '50',
        receiveAmountValue: '20',
        createdAt: new Date().toISOString()
      });

      assert.equal(result.total.debit, 50n);
      assert.equal(result.total.receive, 20n);
      assert.equal(result.interval, undefined);
    });

    it('validates and updates the debit total against the limit', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({ debitAmount: 100n })
      });

      const result = entity.validateAndUpdateSpentAmounts({
        debitAmountValue: '40',
        createdAt: new Date().toISOString()
      });

      assert.equal(result.total.debit, 40n);
    });

    it('throws InsufficientGrantError and leaves the total unchanged when the debit amount would exceed the limit', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({ debitAmount: 100n }),
        spentAmounts: { total: { debit: 60n, receive: 0n } }
      });

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            debitAmountValue: '50',
            createdAt: new Date().toISOString()
          }),
        InsufficientGrantError
      );

      const obj = entity.toObject();
      assert.equal(obj.spentAmounts?.total.debit, 60n);
    });

    it('validates and updates the receive total against the limit', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({ receiveAmount: 100n })
      });

      const result = entity.validateAndUpdateSpentAmounts({
        receiveAmountValue: '30',
        createdAt: new Date().toISOString()
      });

      assert.equal(result.total.receive, 30n);
    });

    it('throws InsufficientGrantError and leaves the total unchanged when the receive amount would exceed the limit', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({ receiveAmount: 100n }),
        spentAmounts: { total: { debit: 0n, receive: 70n } }
      });

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            receiveAmountValue: '40',
            createdAt: new Date().toISOString()
          }),
        InsufficientGrantError
      );

      const obj = entity.toObject();
      assert.equal(obj.spentAmounts?.total.receive, 70n);
    });

    it('initializes the interval tracker on the first spend, scoped to the repetition containing the spend date', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          debitAmount: 100n,
          interval: 'R/2024-01-01T00:00:00.000Z/P1M'
        })
      });

      const result = entity.validateAndUpdateSpentAmounts({
        debitAmountValue: '10',
        createdAt: '2024-01-15T00:00:00.000Z'
      });

      assert.equal(result.total.debit, 10n);
      assert.equal(result.interval?.total.debit, 10n);
      assert.equal(result.interval?.total.receive, 0n);
      assert.equal(
        new Date(result.interval!.start).toISOString(),
        '2024-01-01T00:00:00.000Z'
      );
      assert.equal(
        new Date(result.interval!.end).toISOString(),
        '2024-02-01T00:00:00.000Z'
      );
    });

    it('initializes the interval tracker to the receive-amount total when the first spend is a receive amount', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          receiveAmount: 100n,
          interval: 'R/2024-01-01T00:00:00.000Z/P1M'
        })
      });

      const result = entity.validateAndUpdateSpentAmounts({
        receiveAmountValue: '25',
        createdAt: '2024-01-15T00:00:00.000Z'
      });

      assert.equal(result.interval?.total.receive, 25n);
      assert.equal(result.interval?.total.debit, 0n);
    });

    it('initializes the interval tracker to the repetition containing the spend date, even when that is after the configured start', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          debitAmount: 100n,
          interval: 'R/2024-01-01T00:00:00.000Z/P1M'
        })
      });

      const result = entity.validateAndUpdateSpentAmounts({
        debitAmountValue: '10',
        createdAt: '2024-03-10T00:00:00.000Z'
      });

      assert.equal(result.interval?.total.debit, 10n);
      assert.equal(
        new Date(result.interval!.start).toISOString(),
        '2024-03-01T00:00:00.000Z'
      );
      assert.equal(
        new Date(result.interval!.end).toISOString(),
        '2024-04-01T00:00:00.000Z'
      );
    });

    it('accumulates within an already-tracked interval', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          debitAmount: 100n,
          interval: 'R/2024-01-01T00:00:00.000Z/P1M'
        }),
        spentAmounts: {
          total: { debit: 10n, receive: 0n },
          interval: {
            start: new Date('2024-01-01T00:00:00.000Z').getTime(),
            end: new Date('2024-02-01T00:00:00.000Z').getTime(),
            total: { debit: 10n, receive: 0n }
          }
        }
      });

      const result = entity.validateAndUpdateSpentAmounts({
        debitAmountValue: '20',
        createdAt: '2024-01-20T00:00:00.000Z'
      });

      assert.equal(result.total.debit, 30n);
      assert.equal(result.interval?.total.debit, 30n);
    });

    it('throws InsufficientGrantError when the spend would exceed the limit within the currently tracked interval', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          debitAmount: 100n,
          interval: 'R/2024-01-01T00:00:00.000Z/P1M'
        }),
        spentAmounts: {
          total: { debit: 20n, receive: 0n },
          interval: {
            start: new Date('2024-01-01T00:00:00.000Z').getTime(),
            end: new Date('2024-02-01T00:00:00.000Z').getTime(),
            total: { debit: 80n, receive: 0n }
          }
        }
      });

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            debitAmountValue: '30',
            createdAt: '2024-01-20T00:00:00.000Z'
          }),
        InsufficientGrantError
      );
    });

    it('rolls over to a new interval window when the spend falls after the currently tracked interval', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          debitAmount: 1_000n,
          interval: 'R/2024-01-01T00:00:00.000Z/P1M'
        }),
        spentAmounts: {
          total: { debit: 90n, receive: 0n },
          interval: {
            start: new Date('2024-01-01T00:00:00.000Z').getTime(),
            end: new Date('2024-02-01T00:00:00.000Z').getTime(),
            total: { debit: 90n, receive: 0n }
          }
        }
      });

      const result = entity.validateAndUpdateSpentAmounts({
        debitAmountValue: '15',
        createdAt: '2024-02-10T00:00:00.000Z'
      });

      // The lifetime total keeps accumulating...
      assert.equal(result.total.debit, 105n);
      // ...but the interval resets to a fresh window scoped to just this
      // spend, rather than carrying over January's tracked total.
      assert.equal(result.interval?.total.debit, 15n);
      assert.equal(
        new Date(result.interval!.start).toISOString(),
        '2024-02-01T00:00:00.000Z'
      );
      assert.equal(
        new Date(result.interval!.end).toISOString(),
        '2024-03-01T00:00:00.000Z'
      );
    });

    it('throws InvalidGrantError when the spend date is not covered by any repetition of the interval', () => {
      const entity = makeGrantWithOutgoingPaymentAccess({
        limits: limits({
          debitAmount: 1_000n,
          interval: 'R2/2024-01-01T00:00:00.000Z/P1M'
        }),
        spentAmounts: {
          total: { debit: 10n, receive: 0n },
          interval: {
            start: new Date('2024-01-01T00:00:00.000Z').getTime(),
            end: new Date('2024-02-01T00:00:00.000Z').getTime(),
            total: { debit: 10n, receive: 0n }
          }
        }
      });

      assert.throws(
        () =>
          entity.validateAndUpdateSpentAmounts({
            debitAmountValue: '5',
            createdAt: '2024-05-15T00:00:00.000Z'
          }),
        InvalidGrantError
      );
    });
    const noIntervalExceedsCases = [
      {
        description:
          'the receive amount exceeds its limit but the debit amount does not',
        debitAmountValue: '10',
        receiveAmountValue: '60'
      },
      {
        description:
          'the debit amount exceeds its limit but the receive amount does not',
        debitAmountValue: '110',
        receiveAmountValue: '10'
      }
    ];

    for (const {
      description,
      debitAmountValue,
      receiveAmountValue
    } of noIntervalExceedsCases) {
      it(`leaves both totals unchanged when ${description}, with no interval configured`, () => {
        const entity = makeGrantWithOutgoingPaymentAccess({
          limits: limits({ debitAmount: 100n, receiveAmount: 50n }),
          spentAmounts: { total: { debit: 0n, receive: 0n } }
        });

        assert.throws(
          () =>
            entity.validateAndUpdateSpentAmounts({
              debitAmountValue,
              receiveAmountValue,
              createdAt: new Date().toISOString()
            }),
          InsufficientGrantError
        );

        const obj = entity.toObject();
        assert.equal(obj.spentAmounts?.total.debit, 0n);
        assert.equal(obj.spentAmounts?.total.receive, 0n);
      });
    }

    const intervalExceedsCases = [
      {
        description:
          'the debit amount exceeds its limit but the receive amount does not',
        total: { debit: 90n, receive: 10n },
        debitAmountValue: '20',
        receiveAmountValue: '5'
      },
      {
        description:
          'the receive amount exceeds its limit but the debit amount does not',
        total: { debit: 10n, receive: 40n },
        debitAmountValue: '5',
        receiveAmountValue: '20'
      }
    ];

    for (const {
      description,
      total,
      debitAmountValue,
      receiveAmountValue
    } of intervalExceedsCases) {
      it(`leaves both totals unchanged when ${description}, within a tracked interval`, () => {
        const entity = makeGrantWithOutgoingPaymentAccess({
          limits: limits({
            debitAmount: 100n,
            receiveAmount: 50n,
            interval: 'R/2024-01-01T00:00:00.000Z/P1M'
          }),
          spentAmounts: {
            total,
            interval: {
              start: new Date('2024-01-01T00:00:00.000Z').getTime(),
              end: new Date('2024-02-01T00:00:00.000Z').getTime(),
              total
            }
          }
        });

        assert.throws(
          () =>
            entity.validateAndUpdateSpentAmounts({
              debitAmountValue,
              receiveAmountValue,
              createdAt: '2024-01-20T00:00:00.000Z'
            }),
          InsufficientGrantError
        );

        const obj = entity.toObject();
        assert.equal(obj.spentAmounts?.total.debit, total.debit);
        assert.equal(obj.spentAmounts?.total.receive, total.receive);
        assert.equal(obj.spentAmounts?.interval?.total.debit, total.debit);
        assert.equal(obj.spentAmounts?.interval?.total.receive, total.receive);
      });
    }
  });

  describe('revertSpentAmounts', () => {
    function makeGrantWithSpentAmounts(
      spentAmounts?: ISpentAmounts
    ): GrantEntity {
      return GrantEntity.fromObject({
        id: randomUUID(),
        createdAt: new Date(),
        state: GrantState.ISSUED,
        accessTokens: [],
        accesses: [
          { type: AccessType.OUTGOING_PAYMENT, actions: [AccessAction.CREATE] }
        ],
        spentAmounts
      } as IGrant);
    }

    it('returns undefined and does nothing when spent amounts have not been initialized', () => {
      const entity = makeGrantWithSpentAmounts(undefined);

      const result = entity.revertSpentAmounts({
        debitAmountValue: '10',
        createdAt: new Date().toISOString()
      });

      assert.equal(result, undefined);
    });

    it('reverts the lifetime debit total', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 50n, receive: 0n }
      });

      const result = entity.revertSpentAmounts({
        debitAmountValue: '20',
        createdAt: new Date().toISOString()
      });

      assert.equal(result?.total.debit, 30n);
    });

    it('reverts the lifetime receive total', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 0n, receive: 50n }
      });

      const result = entity.revertSpentAmounts({
        receiveAmountValue: '15',
        createdAt: new Date().toISOString()
      });

      assert.equal(result?.total.receive, 35n);
    });

    it('reverts both the debit and receive totals in a single call', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 50n, receive: 50n }
      });

      const result = entity.revertSpentAmounts({
        debitAmountValue: '20',
        receiveAmountValue: '10',
        createdAt: new Date().toISOString()
      });

      assert.equal(result?.total.debit, 30n);
      assert.equal(result?.total.receive, 40n);
    });

    it('leaves the totals unchanged when neither amount is given', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 50n, receive: 50n }
      });

      const result = entity.revertSpentAmounts({
        createdAt: new Date().toISOString()
      });

      assert.equal(result?.total.debit, 50n);
      assert.equal(result?.total.receive, 50n);
    });

    it('clamps the lifetime totals at zero rather than going negative', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 10n, receive: 10n }
      });

      const result = entity.revertSpentAmounts({
        debitAmountValue: '50',
        receiveAmountValue: '50',
        createdAt: new Date().toISOString()
      });

      assert.equal(result?.total.debit, 0n);
      assert.equal(result?.total.receive, 0n);
    });

    it('also reverts the interval debit total when the reverted payment falls within the currently tracked interval', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 100n, receive: 0n },
        interval: {
          start: new Date('2024-01-01T00:00:00.000Z').getTime(),
          end: new Date('2024-02-01T00:00:00.000Z').getTime(),
          total: { debit: 30n, receive: 0n }
        }
      });

      const result = entity.revertSpentAmounts({
        debitAmountValue: '20',
        createdAt: '2024-01-15T00:00:00.000Z'
      });

      assert.equal(result?.total.debit, 80n);
      assert.equal(result?.interval?.total.debit, 10n);
    });

    it('also reverts the interval receive total when the reverted payment falls within the currently tracked interval', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 0n, receive: 60n },
        interval: {
          start: new Date('2024-01-01T00:00:00.000Z').getTime(),
          end: new Date('2024-02-01T00:00:00.000Z').getTime(),
          total: { debit: 0n, receive: 25n }
        }
      });

      const result = entity.revertSpentAmounts({
        receiveAmountValue: '10',
        createdAt: '2024-01-15T00:00:00.000Z'
      });

      assert.equal(result?.total.receive, 50n);
      assert.equal(result?.interval?.total.receive, 15n);
    });

    it('leaves the interval total unchanged when the reverted payment falls outside the currently tracked interval', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 100n, receive: 0n },
        interval: {
          start: new Date('2024-02-01T00:00:00.000Z').getTime(),
          end: new Date('2024-03-01T00:00:00.000Z').getTime(),
          total: { debit: 15n, receive: 0n }
        }
      });

      const result = entity.revertSpentAmounts({
        debitAmountValue: '20',
        createdAt: '2024-01-15T00:00:00.000Z'
      });

      assert.equal(result?.total.debit, 80n);
      assert.equal(result?.interval?.total.debit, 15n);
    });

    it('clamps the interval total at zero rather than going negative', () => {
      const entity = makeGrantWithSpentAmounts({
        total: { debit: 100n, receive: 0n },
        interval: {
          start: new Date('2024-01-01T00:00:00.000Z').getTime(),
          end: new Date('2024-02-01T00:00:00.000Z').getTime(),
          total: { debit: 10n, receive: 0n }
        }
      });

      const result = entity.revertSpentAmounts({
        debitAmountValue: '50',
        createdAt: '2024-01-15T00:00:00.000Z'
      });

      assert.equal(result?.total.debit, 50n);
      assert.equal(result?.interval?.total.debit, 0n);
    });
  });

  describe('getCurrentSpentAmounts', () => {
    const MONTHLY = 'R/2024-01-01T00:00:00.000Z/P1M';
    const january = {
      start: new Date('2024-01-01T00:00:00.000Z').getTime(),
      end: new Date('2024-02-01T00:00:00.000Z').getTime(),
      total: { debit: 30n, receive: 25n }
    };

    function makeGrant(
      spentAmounts: ISpentAmounts | undefined,
      interval?: string
    ): GrantEntity {
      return GrantEntity.fromObject({
        id: randomUUID(),
        createdAt: new Date(),
        state: GrantState.ISSUED,
        accessTokens: [],
        accesses: [
          {
            type: AccessType.OUTGOING_PAYMENT,
            actions: [AccessAction.CREATE],
            limits: {
              receiver: 'https://wallet.example/bob',
              debitAmount: 100n,
              assetCode: 'USD',
              assetScale: 2,
              ...(interval ? { interval } : {})
            } as IAccessLimit
          }
        ],
        spentAmounts
      } as IGrant);
    }

    it('returns undefined when spent amounts have not been initialized', () => {
      assert.equal(makeGrant(undefined).getCurrentSpentAmounts(), undefined);
    });

    it('returns only the totals for a grant without an interval', () => {
      const entity = makeGrant({
        total: { debit: 40n, receive: 35n },
        interval: january
      });

      assert.deepEqual(
        entity.getCurrentSpentAmounts(new Date('2024-01-15T00:00:00.000Z')),
        { total: { debit: 40n, receive: 35n } }
      );
    });

    it('returns the tracked interval when it contains the given date', () => {
      const entity = makeGrant(
        { total: { debit: 40n, receive: 35n }, interval: january },
        MONTHLY
      );

      assert.deepEqual(
        entity.getCurrentSpentAmounts(new Date('2024-01-15T00:00:00.000Z')),
        { total: { debit: 40n, receive: 35n }, interval: january }
      );
    });

    it('returns a zeroed current interval when the tracked interval has passed', () => {
      const entity = makeGrant(
        { total: { debit: 40n, receive: 35n }, interval: january },
        MONTHLY
      );

      const result = entity.getCurrentSpentAmounts(
        new Date('2024-03-10T00:00:00.000Z')
      );

      assert.deepEqual(result, {
        total: { debit: 40n, receive: 35n },
        interval: {
          start: new Date('2024-03-01T00:00:00.000Z').getTime(),
          end: new Date('2024-04-01T00:00:00.000Z').getTime(),
          total: { debit: 0n, receive: 0n }
        }
      });
      assert.deepEqual(entity.spentAmounts?.interval, january);
    });

    it('returns a zeroed current interval when nothing has been spent yet', () => {
      const entity = makeGrant({ total: { debit: 0n, receive: 0n } }, MONTHLY);

      const result = entity.getCurrentSpentAmounts(
        new Date('2024-01-15T00:00:00.000Z')
      );

      assert.deepEqual(result?.interval?.total, { debit: 0n, receive: 0n });
    });

    it('omits the interval when no repetition contains the given date', () => {
      const entity = makeGrant(
        { total: { debit: 40n, receive: 35n }, interval: january },
        'R2/2024-01-01T00:00:00.000Z/P1M'
      );

      assert.deepEqual(
        entity.getCurrentSpentAmounts(new Date('2024-06-10T00:00:00.000Z')),
        { total: { debit: 40n, receive: 35n } }
      );
    });
  });

  describe('handleInteractionChoice', () => {
    function makeGrantWithInteraction(
      overrides: Partial<IInteraction> = {}
    ): GrantEntity {
      const createdAt = new Date();
      return GrantEntity.fromObject({
        id: randomUUID(),
        state: 'PENDING',
        interaction: {
          interactRef: randomUUID(),
          state: 'PENDING',
          createdAt,
          expiresAt: new Date(createdAt.getTime() + 600_000),
          ...overrides
        }
      } as IGrant);
    }

    it('approves a pending interaction', () => {
      const entity = makeGrantWithInteraction();

      entity.handleInteraction('APPROVED');

      assert.equal(entity.interaction?.state, 'APPROVED');
    });

    it('denies a pending interaction', () => {
      const entity = makeGrantWithInteraction();

      entity.handleInteraction('REJECTED');

      assert.equal(entity.interaction?.state, 'REJECTED');
    });

    it('throws UnknownInteractionError when there is no interaction', () => {
      const entity = GrantEntity.fromObject({
        id: randomUUID(),
        state: 'PENDING'
      } as IGrant);

      assert.throws(
        () => entity.handleInteraction('APPROVED'),
        (err: Error) => {
          assert(err instanceof UnknownInteractionError);
          return true;
        }
      );
    });

    it('throws InvalidInteractionError when the interaction has expired', () => {
      const entity = makeGrantWithInteraction({
        createdAt: new Date(Date.now() - 20_000),
        expiresAt: new Date(Date.now() - 20_000)
      });

      assert.throws(
        () => entity.handleInteraction('APPROVED'),
        (err: Error) => {
          assert(err instanceof InvalidInteractionError);
          return true;
        }
      );
    });

    it('throws InvalidInteractionError when the interaction is not pending', () => {
      const entity = makeGrantWithInteraction({ state: 'APPROVED' });

      assert.throws(
        () => entity.handleInteraction('REJECTED'),
        (err: Error) => {
          assert(err instanceof InvalidInteractionError);
          return true;
        }
      );
    });
  });
});
