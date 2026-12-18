import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { IMessage, NullLogger } from 'common-types-lib';
import {
  InboundPaymentAcceptFailedEvent,
  InboundPaymentFinalizedEvent,
  InboundPaymentFulfillFailedEvent,
  InboundPaymentValidationFailedEvent,
  PaymentCompletedEvent,
  PaymentCompleteFailedEvent,
  PaymentCreateFailedEvent,
  PaymentIntentCompletedEvent,
  PaymentIntentExpiredEvent
} from 'payments-public-types-lib';

import { PaymentIntentAggregate } from '../../../src/payment-intent/aggregate';
import {
  IInboundPayment,
  InboundPaymentState,
  IPaymentIntent
} from '../../../src/payment-intent/interfaces';
import {
  AcceptInboundPaymentCmd,
  ApprovePaymentCmd,
  CompletePaymentIntentCmd,
  CreatePaymentCmd,
  ExpirePaymentIntentCmd,
  FailInboundPaymentCmd,
  FinalizeInboundPaymentCmd,
  FinishPaymentIntentCompletionCmd,
  MarkInboundPaymentFulfilledCmd,
  ValidateInboundPaymentCmd
} from '../../../src/commands';
import { UNCREDITED_WAIT_MS } from '../../../src/payment-intent/entity';
import {
  MockPalService,
  MockPaymentIntentRepo,
  MockRemotePaymentIntentService
} from '../mocks';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const INTENT_ID = 'intent-1';
const EXPIRES_IN_MS = 60_000;
const UNCREDITED_STATES = ['ACCEPTED', 'FULFILLED'] as const;

const FINAL_NOTICES: string[] = [
  PaymentIntentCompletedEvent.name,
  PaymentIntentExpiredEvent.name
];

describe('final notice of an incoming payment', () => {
  let repo: MockPaymentIntentRepo;
  let aggregate: PaymentIntentAggregate;
  let notices: (PaymentIntentCompletedEvent | PaymentIntentExpiredEvent)[];

  beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: NOW });
    repo = new MockPaymentIntentRepo();
    const palService = new MockPalService();
    palService.addWalletAddress({
      id: 'wallet-1',
      isActive: true,
      assetCode: 'USD',
      assetScale: 2
    });
    aggregate = new PaymentIntentAggregate(
      repo,
      palService,
      new MockRemotePaymentIntentService(),
      new NullLogger()
    );
    notices = [];
  });

  afterEach(() => mock.timers.reset());

  function inbound(id: string, state: InboundPaymentState): IInboundPayment {
    return {
      id,
      state,
      paymentIntentId: INTENT_ID,
      packetId: `packet-${id}`,
      peerId: 'peer-1',
      peerAssetCode: 'USD',
      peerAssetScale: 2,
      sourceAmount: 100n,
      receiveAmount: 100n,
      createdAt: new Date(),
      ledgerTransferId: `transfer-${id}`
    };
  }

  async function storeIntent(
    inboundPayments: IInboundPayment[],
    incomingAmount: bigint | null = null
  ): Promise<void> {
    const intent: IPaymentIntent = {
      id: INTENT_ID,
      receivedAmount: 0n,
      receiverWalletAddress: 'domain.com/alice',
      receiverWalletAddressId: 'wallet-1',
      assetCode: 'USD',
      assetScale: 2,
      state: 'CREATED',
      destination: 'LOCAL',
      createdAt: new Date(),
      expiresAt: new Date(NOW + EXPIRES_IN_MS),
      incomingAmount,
      quotes: [],
      sentPayments: [],
      inboundPayments
    };
    await repo.storeMany([intent]);
  }

  /** Handles and stores one batch, and collects its final notices. */
  async function send(...cmds: IMessage[]): Promise<IMessage[]> {
    const { events } = await aggregate.handleBatch(cmds);
    await aggregate.flush();
    notices.push(
      ...(events.filter((e) =>
        FINAL_NOTICES.includes(e.msgName)
      ) as typeof notices)
    );
    return events;
  }

  const stored = () => repo.getAll()[0];
  const names = (events: IMessage[]) => events.map((e) => e.msgName);

  const complete = (requestId = 'complete-request') =>
    new CompletePaymentIntentCmd({ id: INTENT_ID }, requestId);
  const expire = () =>
    new ExpirePaymentIntentCmd({ paymentIntentId: INTENT_ID }, 'tick');
  const finishCompletion = () =>
    new FinishPaymentIntentCompletionCmd(
      { paymentIntentId: INTENT_ID },
      'tick'
    );
  const accept = (inboundPaymentId: string) =>
    new AcceptInboundPaymentCmd(
      { inboundPaymentId, paymentIntentId: INTENT_ID },
      'packet'
    );
  const fulfilled = (inboundPaymentId: string) =>
    new MarkInboundPaymentFulfilledCmd(
      { inboundPaymentId, paymentIntentId: INTENT_ID },
      'packet'
    );
  const credit = (inboundPaymentId: string) =>
    new FinalizeInboundPaymentCmd(
      { inboundPaymentId, paymentIntentId: INTENT_ID },
      'packet'
    );
  const fail = (inboundPaymentId: string) =>
    new FailInboundPaymentCmd(
      {
        inboundPaymentId,
        paymentIntentId: INTENT_ID,
        failedStep: 'FULFILL',
        reason: 'no fulfill'
      },
      'packet'
    );
  const validate = () =>
    new ValidateInboundPaymentCmd(
      {
        paymentIntentId: INTENT_ID,
        id: 'new',
        ledgerTransferId: 'transfer-new',
        packetId: 'packet-new',
        peerId: 'peer-1',
        sourceAmount: '100'
      },
      'packet'
    );

  // A payment from a wallet of the same ASE.
  const createLocalPayment = (debitAmount: number) =>
    new CreatePaymentCmd(
      {
        id: 'local-1',
        paymentIntentId: INTENT_ID,
        senderWalletAddressId: 'wallet-1',
        senderWalletAddress: 'domain.com/bob',
        debitAmount
      },
      'local'
    );
  const approveLocalPayment = () =>
    new ApprovePaymentCmd(
      { id: 'local-1', paymentIntentId: INTENT_ID },
      'local'
    );
  async function payLocally(debitAmount: number): Promise<IMessage[]> {
    await send(createLocalPayment(debitAmount));
    return send(approveLocalPayment());
  }

  function assertOneNotice(
    expected:
      | typeof PaymentIntentCompletedEvent
      | typeof PaymentIntentExpiredEvent,
    receivedAmount: string
  ) {
    assert.deepEqual(names(notices), [expected.name]);
    assert.equal(notices[0].payload.receivedAmount, receivedAmount);
  }

  describe('when it expires', () => {
    for (const state of UNCREDITED_STATES) {
      it(`waits for a packet that is ${state}, and counts it`, async () => {
        await storeIntent([inbound('a', state)]);
        mock.timers.setTime(NOW + EXPIRES_IN_MS);

        assert.deepEqual(await send(expire()), []);
        assert.equal(stored().state, 'CREATED');

        await send(fulfilled('a'));
        await send(credit('a'));
        assert.deepEqual(notices, []);
        await send(expire());

        assertOneNotice(PaymentIntentExpiredEvent, '100');
        assert.equal(stored().state, 'EXPIRED');
      });
    }

    it('leaves out a packet that failed', async () => {
      await storeIntent([inbound('a', 'ACCEPTED')]);
      mock.timers.setTime(NOW + EXPIRES_IN_MS);

      await send(expire());
      await send(fail('a'));
      await send(expire());

      assertOneNotice(PaymentIntentExpiredEvent, '0');
    });

    it('only completes when the packet it waited for pays it in full', async () => {
      await storeIntent([inbound('a', 'FULFILLED')], 100n);
      mock.timers.setTime(NOW + EXPIRES_IN_MS);

      await send(expire());
      await send(credit('a'));
      await send(expire());

      assertOneNotice(PaymentIntentCompletedEvent, '100');
      assert.equal(stored().state, 'COMPLETED');
    });

    it('stops waiting at the limit, and sends no second notice for a later credit', async () => {
      await storeIntent([inbound('a', 'FULFILLED'), inbound('b', 'FULFILLED')]);
      await send(credit('b'));

      mock.timers.setTime(NOW + EXPIRES_IN_MS + UNCREDITED_WAIT_MS - 1);
      await send(expire());
      assert.deepEqual(notices, []);

      mock.timers.setTime(NOW + EXPIRES_IN_MS + UNCREDITED_WAIT_MS);
      await send(expire());
      assertOneNotice(PaymentIntentExpiredEvent, '100');

      assert.deepEqual(names(await send(credit('a'))), [
        InboundPaymentFinalizedEvent.name
      ]);
      assert.equal(stored().receivedAmount, 200n);
      assert.equal(stored().state, 'EXPIRED');
    });

    // The FSP is not notified of an intent that expires with nothing received,
    // so the first money credited after that is the first it hears of.
    it('reports late credits of an intent that expired with nothing', async () => {
      await storeIntent([
        inbound('a', 'FULFILLED'),
        inbound('b', 'FULFILLED'),
        inbound('c', 'FULFILLED')
      ]);
      mock.timers.setTime(NOW + EXPIRES_IN_MS + UNCREDITED_WAIT_MS);
      await send(expire());
      assertOneNotice(PaymentIntentExpiredEvent, '0');
      notices = [];

      await send(credit('a'), credit('b'));
      assertOneNotice(PaymentIntentExpiredEvent, '200');

      await send(credit('c'));
      assertOneNotice(PaymentIntentExpiredEvent, '200');
      assert.equal(stored().receivedAmount, 300n);
      assert.equal(stored().state, 'EXPIRED');
    });
  });

  describe('when its client completes it', () => {
    for (const state of UNCREDITED_STATES) {
      it(`waits for a packet that is ${state}, then answers the client`, async () => {
        await storeIntent([inbound('a', state)]);

        assert.deepEqual(await send(complete()), []);
        assert.equal(stored().state, 'CREATED');

        await send(fulfilled('a'));
        await send(credit('a'));

        assertOneNotice(PaymentIntentCompletedEvent, '100');
        assert.equal(notices[0].requestId, 'complete-request');
        assert.equal(notices[0].payload.state, 'COMPLETED');
        assert.equal(stored().state, 'COMPLETED');
      });
    }

    it('leaves out a packet that failed', async () => {
      await storeIntent([inbound('a', 'ACCEPTED')]);

      await send(complete());
      const events = await send(fail('a'));

      assert.deepEqual(names(events), [
        InboundPaymentFulfillFailedEvent.name,
        PaymentIntentCompletedEvent.name
      ]);
      assertOneNotice(PaymentIntentCompletedEvent, '0');
      assert.equal(notices[0].requestId, 'complete-request');
      assert.equal(stored().state, 'COMPLETED');
    });

    it('waits for the last of several packets', async () => {
      await storeIntent([inbound('a', 'FULFILLED'), inbound('b', 'FULFILLED')]);

      await send(complete());
      await send(credit('a'));
      assert.deepEqual(notices, []);
      await send(credit('b'));

      assertOneNotice(PaymentIntentCompletedEvent, '200');
    });

    it('sends one notice when the packet is credited in the same batch', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);

      await send(complete(), credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '100');
      assert.equal(stored().state, 'COMPLETED');
    });

    it('takes no new money while it waits', async () => {
      await storeIntent([inbound('a', 'FULFILLED'), inbound('b', 'VALIDATED')]);
      await send(complete());

      const [notValidated] = await send(validate());
      assert.equal(
        notValidated.msgName,
        InboundPaymentValidationFailedEvent.name
      );
      assert.match(
        (notValidated as InboundPaymentValidationFailedEvent).payload.message,
        /is completing/
      );
      const [notAccepted] = await send(accept('b'));
      assert.equal(notAccepted.msgName, InboundPaymentAcceptFailedEvent.name);
      assert.match(
        (notAccepted as InboundPaymentAcceptFailedEvent).payload.reason,
        /is completing/
      );
      const [notCreated] = await send(createLocalPayment(50));
      assert.equal(notCreated.msgName, PaymentCreateFailedEvent.name);
      assert.match(
        (notCreated as PaymentCreateFailedEvent).payload.message,
        /is completing/
      );

      await send(credit('a'));
      assertOneNotice(PaymentIntentCompletedEvent, '100');
    });

    it('refuses a local payment created before it was completed', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);
      await send(createLocalPayment(50));
      await send(complete());

      const [notCompleted] = await send(approveLocalPayment());
      assert.equal(notCompleted.msgName, PaymentCompleteFailedEvent.name);
      await send(credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '100');
    });

    it('sends one notice when it is asked again while it waits', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);

      await send(complete());
      assert.deepEqual(await send(complete()), []);
      await send(credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '100');
    });

    it('completes, not expires, when its expiry passes while it waits', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);
      mock.timers.setTime(NOW + EXPIRES_IN_MS - 1);
      await send(complete());

      mock.timers.setTime(NOW + EXPIRES_IN_MS + 1);
      assert.deepEqual(await send(expire()), []);
      await send(credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '100');
    });

    it('stops waiting at the limit, and sends no second notice for a later credit', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);
      await send(complete());

      mock.timers.setTime(NOW + UNCREDITED_WAIT_MS - 1);
      assert.deepEqual(await send(finishCompletion()), []);

      mock.timers.setTime(NOW + UNCREDITED_WAIT_MS);
      await send(finishCompletion());
      assertOneNotice(PaymentIntentCompletedEvent, '0');
      assert.equal(notices[0].requestId, 'complete-request');
      assert.equal(stored().state, 'COMPLETED');

      assert.deepEqual(await send(finishCompletion()), []);
      assert.deepEqual(names(await send(credit('a'))), [
        InboundPaymentFinalizedEvent.name
      ]);
      assert.equal(stored().receivedAmount, 100n);
    });

    it('counts a packet credited in the batch that ends the wait', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);
      await send(complete());

      mock.timers.setTime(NOW + UNCREDITED_WAIT_MS);
      await send(finishCompletion(), finishCompletion(), credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '100');
      assert.equal(stored().state, 'COMPLETED');
    });

    it('counts every packet credited in one batch after the wait is over', async () => {
      await storeIntent([inbound('a', 'FULFILLED'), inbound('b', 'FULFILLED')]);
      await send(complete());

      mock.timers.setTime(NOW + UNCREDITED_WAIT_MS);
      await send(credit('a'), credit('b'));

      assertOneNotice(PaymentIntentCompletedEvent, '200');
    });

    it('counts a packet credited after another failed, once the wait is over', async () => {
      await storeIntent([inbound('a', 'ACCEPTED'), inbound('b', 'FULFILLED')]);
      await send(complete());

      mock.timers.setTime(NOW + UNCREDITED_WAIT_MS);
      await send(fail('a'), credit('b'));

      assertOneNotice(PaymentIntentCompletedEvent, '100');
    });

    it('is not ended by a repeated failure of a packet', async () => {
      await storeIntent([inbound('a', 'FULFILLED'), inbound('b', 'ACCEPTED')]);
      await send(complete());
      await send(fail('b'));

      mock.timers.setTime(NOW + UNCREDITED_WAIT_MS);
      assert.deepEqual(names(await send(fail('b'))), [
        InboundPaymentFulfillFailedEvent.name
      ]);
      assert.equal(stored().state, 'CREATED');

      await send(finishCompletion());
      assertOneNotice(PaymentIntentCompletedEvent, '0');
      assert.equal(stored().state, 'COMPLETED');
    });

    it('is found by the check only once the wait is over', async () => {
      await storeIntent([inbound('a', 'FULFILLED')]);
      await send(complete());
      const due = (ms: number) =>
        repo.fetchOverdueCompletionIds(new Date(NOW + ms), 10);

      assert.deepEqual(await due(UNCREDITED_WAIT_MS - 1), []);
      assert.deepEqual(await due(UNCREDITED_WAIT_MS), [INTENT_ID]);

      await send(credit('a'));
      assert.deepEqual(await due(UNCREDITED_WAIT_MS), []);
    });

    it('does not finish an intent nobody completed', async () => {
      await storeIntent([]);

      assert.deepEqual(await send(finishCompletion()), []);
      assert.equal(stored().state, 'CREATED');
    });
  });

  describe('when a local payment fills it', () => {
    it('waits for a packet that is not credited yet, and counts it', async () => {
      await storeIntent([inbound('a', 'FULFILLED')], 150n);

      assert.deepEqual(names(await payLocally(150)), [
        PaymentCompletedEvent.name
      ]);
      await send(credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '250');
    });

    it('stores the wait together with the money that filled it', async () => {
      await storeIntent([inbound('a', 'FULFILLED')], 150n);
      mock.method(repo, 'storeCompletionWaits', async () => {
        throw new Error('not stored');
      });

      await payLocally(150);

      assert.equal(stored().receivedAmount, 150n);
      assert.equal(
        stored().completionDueAt?.getTime(),
        NOW + UNCREDITED_WAIT_MS
      );
    });

    it('answers a client that completes it while it waits', async () => {
      await storeIntent([inbound('a', 'FULFILLED')], 150n);
      await payLocally(150);

      assert.deepEqual(await send(complete()), []);
      await send(credit('a'));

      assertOneNotice(PaymentIntentCompletedEvent, '250');
      assert.equal(notices[0].requestId, 'complete-request');
    });
  });
});
