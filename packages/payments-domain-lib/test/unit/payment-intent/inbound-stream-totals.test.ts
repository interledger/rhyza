import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';
import type { IMessage } from 'common-types-lib';
import {
  InboundPaymentAcceptedEvent,
  InboundPaymentFulfillFailedEvent,
  InboundPaymentValidatedEvent,
  InboundPaymentValidationFailedEvent,
  RemoteQuoteCalculatedEvent
} from 'payments-public-types-lib';

import { PaymentIntentAggregate } from '../../../src/payment-intent/aggregate';
import type { IPaymentIntent } from '../../../src/payment-intent/interfaces';
import {
  AcceptInboundPaymentCmd,
  CalculateRemoteQuoteCmd,
  FailInboundPaymentCmd,
  FinalizeInboundPaymentCmd,
  MarkInboundPaymentFulfilledCmd,
  ValidateInboundPaymentCmd
} from '../../../src/commands';
import {
  MockPalService,
  MockPaymentIntentRepo,
  MockRemotePaymentIntentService
} from '../mocks';

const STREAM_A = 'connection-a:1';
const STREAM_B = 'connection-b:1';

describe('PaymentIntentAggregate — inbound STREAM totals and the incomingAmount cap', () => {
  let repo: MockPaymentIntentRepo;
  let pal: MockPalService;
  let aggregate: PaymentIntentAggregate;

  beforeEach(() => {
    repo = new MockPaymentIntentRepo();
    pal = new MockPalService();
    pal.setPeerById({ peerId: 'peer-1', assetCode: 'USD', assetScale: 2 });
    aggregate = new PaymentIntentAggregate(
      repo,
      pal,
      new MockRemotePaymentIntentService(),
      new NullLogger()
    );
  });

  async function storeIntent(
    overrides: Partial<IPaymentIntent> = {}
  ): Promise<string> {
    const id = crypto.randomUUID();
    await repo.storeMany([
      {
        id,
        receivedAmount: 0n,
        receiverWalletAddress: 'domain.com/alice',
        receiverWalletAddressId: 'wallet-1',
        assetCode: 'USD',
        assetScale: 2,
        state: 'CREATED',
        destination: 'LOCAL',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        incomingAmount: 1000n,
        quotes: [],
        sentPayments: [],
        inboundPayments: [],
        ...overrides
      }
    ]);
    return id;
  }

  async function run(...cmds: IMessage[]): Promise<IMessage[]> {
    const { events } = await aggregate.handleBatch(cmds);
    await aggregate.flush();
    return events;
  }

  function validate(
    paymentIntentId: string,
    id: string,
    sourceAmount: string,
    streamRef?: string
  ): ValidateInboundPaymentCmd {
    return new ValidateInboundPaymentCmd(
      {
        id,
        paymentIntentId,
        packetId: `packet-${id}`,
        peerId: 'peer-1',
        sourceAmount,
        streamRef,
        ledgerTransferId: `transfer-${id}`
      },
      crypto.randomUUID()
    );
  }

  async function accept(
    paymentIntentId: string,
    inboundPaymentId: string
  ): Promise<InboundPaymentAcceptedEvent> {
    const [event] = await run(
      new AcceptInboundPaymentCmd(
        { inboundPaymentId, paymentIntentId },
        crypto.randomUUID()
      )
    );
    assert.equal(event.msgName, InboundPaymentAcceptedEvent.name);
    return event as InboundPaymentAcceptedEvent;
  }

  async function fulfill(
    paymentIntentId: string,
    inboundPaymentId: string
  ): Promise<void> {
    await run(
      new MarkInboundPaymentFulfilledCmd(
        { inboundPaymentId, paymentIntentId },
        crypto.randomUUID()
      )
    );
  }

  async function receive(
    paymentIntentId: string,
    id: string,
    amount: string,
    streamRef?: string
  ): Promise<InboundPaymentAcceptedEvent> {
    await run(validate(paymentIntentId, id, amount, streamRef));
    const accepted = await accept(paymentIntentId, id);
    await fulfill(paymentIntentId, id);
    await run(
      new FinalizeInboundPaymentCmd(
        { inboundPaymentId: id, paymentIntentId },
        crypto.randomUUID()
      )
    );
    return accepted;
  }

  async function probe(
    paymentIntentId: string,
    sourceAmount: string,
    streamRef?: string
  ): Promise<RemoteQuoteCalculatedEvent> {
    const [event] = await run(
      new CalculateRemoteQuoteCmd(
        {
          packetId: crypto.randomUUID(),
          peerId: 'peer-1',
          paymentIntentId,
          sourceAmount,
          streamRef
        },
        crypto.randomUUID()
      )
    );
    assert.equal(event.msgName, RemoteQuoteCalculatedEvent.name);
    return event as RemoteQuoteCalculatedEvent;
  }

  function refusal(event: IMessage) {
    assert.equal(event.msgName, InboundPaymentValidationFailedEvent.name);
    const { payload } = event as InboundPaymentValidationFailedEvent;
    assert.equal(payload.errorName, 'IncomingAmountExceededError');
    assert.ok(payload.overIncomingAmount);
    return payload.overIncomingAmount;
  }

  describe('totals', () => {
    it('reports the running total over the packets of one stream', async () => {
      const intentId = await storeIntent();

      const first = await receive(intentId, 'p1', '300', STREAM_A);
      const second = await receive(intentId, 'p2', '200', STREAM_A);

      assert.deepEqual(first.payload.streamTotals, {
        totalReceived: '300',
        receiveMax: '1000'
      });
      assert.deepEqual(second.payload.streamTotals, {
        totalReceived: '500',
        receiveMax: '1000'
      });
      assert.equal(
        second.payload.receiveAmount,
        '200',
        'the packet amount itself stays per packet'
      );
    });

    for (const state of ['accepted', 'fulfilled'] as const) {
      it(`counts a packet that is ${state} but not yet finalized`, async () => {
        const intentId = await storeIntent();
        await run(
          validate(intentId, 'p1', '300', STREAM_A),
          validate(intentId, 'p2', '200', STREAM_A)
        );
        await accept(intentId, 'p1');
        if (state === 'fulfilled') {
          await fulfill(intentId, 'p1');
        }

        const second = await accept(intentId, 'p2');

        assert.deepEqual(second.payload.streamTotals, {
          totalReceived: '500',
          receiveMax: '1000'
        });
      });
    }

    it('lowers a stream receiveMax by what another connection paid', async () => {
      const intentId = await storeIntent();
      await receive(intentId, 'p1', '300', STREAM_A);
      await receive(intentId, 'p2', '400', STREAM_B);

      const third = await receive(intentId, 'p3', '100', STREAM_A);

      // 1000 - 800 = 200 left, on top of the 400 stream A delivered.
      assert.deepEqual(third.payload.streamTotals, {
        totalReceived: '400',
        receiveMax: '600'
      });
    });

    it('leaves out receiveMax when there is no incomingAmount', async () => {
      const intentId = await storeIntent({ incomingAmount: null });

      const first = await receive(intentId, 'p1', '300', STREAM_A);
      const second = await receive(intentId, 'p2', '200', STREAM_A);

      assert.deepEqual(first.payload.streamTotals, { totalReceived: '300' });
      assert.deepEqual(second.payload.streamTotals, { totalReceived: '500' });
    });

    it('reports no stream totals for a packet that names no single stream', async () => {
      const intentId = await storeIntent();

      const event = await receive(intentId, 'p1', '300');

      assert.equal(event.payload.streamTotals, undefined);
    });

    it('answers a probe with what it would add and the totals, unchanged by it', async () => {
      const intentId = await storeIntent();
      await receive(intentId, 'p1', '300', STREAM_A);

      const first = await probe(intentId, '50', STREAM_A);
      const second = await probe(intentId, '50', STREAM_A);

      assert.equal(first.payload.receiveAmount, '50');
      for (const { payload } of [first, second]) {
        assert.deepEqual(payload.streamTotals, {
          totalReceived: '300',
          receiveMax: '1000'
        });
      }
    });
  });

  describe('cap', () => {
    it('a replayed packet is a duplicate, not one over the cap', async () => {
      const intentId = await storeIntent();
      const first = validate(intentId, 'a', '600', STREAM_A);
      // Every delivery of the packet's event gives its payment a new id.
      const replay = new ValidateInboundPaymentCmd(
        { ...first.payload, id: 'a-replayed' },
        crypto.randomUUID()
      );
      await run(first);

      const [event] = await run(replay);

      assert.equal(event.msgName, InboundPaymentValidationFailedEvent.name);
      const { payload } = event as InboundPaymentValidationFailedEvent;
      assert.equal(payload.errorName, 'DuplicatePaymentIdError');
      assert.equal(payload.overIncomingAmount, undefined);
    });

    // ILP rejects a refused packet, so a replay must be told apart from one:
    // a Reject for it would settle the packet's first delivery.
    async function assertReplayIsDuplicate(
      first: ValidateInboundPaymentCmd
    ): Promise<void> {
      const [event] = await run(
        new ValidateInboundPaymentCmd(
          { ...first.payload, id: `${first.payload.id}-replayed` },
          crypto.randomUUID()
        )
      );
      assert.equal(event.msgName, InboundPaymentValidationFailedEvent.name);
      assert.equal(
        (event as InboundPaymentValidationFailedEvent).payload.errorName,
        'DuplicatePaymentIdError'
      );
    }

    it('a replay of the packet that completed the payment intent is a duplicate', async () => {
      const intentId = await storeIntent();
      await receive(intentId, 'a', '1000', STREAM_A);
      const [stored] = await repo.fetchByIdsWithPayments([intentId]);
      assert.equal(stored.state, 'COMPLETED');

      await assertReplayIsDuplicate(validate(intentId, 'a', '1000', STREAM_A));
    });

    it('a replay after the payment intent expired is a duplicate', async () => {
      const intentId = await storeIntent();
      const first = validate(intentId, 'a', '400', STREAM_A);
      await run(first);
      const [stored] = await repo.fetchByIdsWithPayments([intentId]);
      await repo.storeMany([
        { ...stored, expiresAt: new Date(Date.now() - 1000) }
      ]);

      await assertReplayIsDuplicate(first);
    });

    it('a replay while PAL cannot be reached is a duplicate', async () => {
      const intentId = await storeIntent();
      const first = validate(intentId, 'a', '400', STREAM_A);
      await run(first);
      pal.getPeerById = async () => {
        throw new Error('PAL unavailable');
      };

      await assertReplayIsDuplicate(first);
    });

    describe('a packet refused for a reason that may pass', () => {
      const reachable = () => ({
        peerId: 'peer-1',
        assetCode: 'USD',
        assetScale: 2
      });

      it('is not taken when its event comes again, and leaves the room to the retry', async () => {
        const intentId = await storeIntent();
        const first = validate(intentId, 'a', '1000', STREAM_A);
        pal.getPeerById = async () => {
          throw new Error('PAL unavailable');
        };
        const [refused] = await run(first);
        assert.equal(refused.msgName, InboundPaymentValidationFailedEvent.name);
        pal.getPeerById = async () => reachable();

        await assertReplayIsDuplicate(first);
        await assertReplayIsDuplicate(first);

        const [stored] = await repo.fetchByIdsWithPayments([intentId]);
        assert.equal(stored.inboundPayments.length, 0);
        // The sender's retry is a new packet.
        const [retry] = await run(validate(intentId, 'b', '1000', STREAM_A));
        assert.equal(retry.msgName, InboundPaymentValidatedEvent.name);
      });

      it('is a duplicate also within one batch', async () => {
        const intentId = await storeIntent();
        const first = validate(intentId, 'a', '1500', STREAM_A);
        const [, replayed] = await run(
          first,
          new ValidateInboundPaymentCmd(
            { ...first.payload, id: 'a-replayed' },
            crypto.randomUUID()
          )
        );
        assert.equal(
          (replayed as InboundPaymentValidationFailedEvent).payload.errorName,
          'DuplicatePaymentIdError'
        );
        assert.equal(repo.refusedInboundPackets.length, 1);
      });

      // The refusal is stored before its event is sent, which can fail.
      it('repeats its event when the same command comes again', async () => {
        const intentId = await storeIntent();
        const cmd = validate(intentId, 'a', '1500', STREAM_A);
        const [first] = await run(cmd);
        const [again] = await run(cmd);

        assert.ok(refusal(again));
        assert.deepEqual(
          (again as InboundPaymentValidationFailedEvent).payload,
          (first as InboundPaymentValidationFailedEvent).payload
        );
        assert.equal(repo.refusedInboundPackets.length, 1);
      });

      it('is not stored when the refusal is final', async () => {
        const intentId = await storeIntent({ state: 'COMPLETED' });
        await run(validate(intentId, 'a', '100', STREAM_A));
        assert.equal(repo.refusedInboundPackets.length, 0);
      });
    });

    it('a replayed packet that still fits is not counted twice', async () => {
      const intentId = await storeIntent();
      const first = validate(intentId, 'a', '400', STREAM_A);
      await run(first);
      await run(
        new ValidateInboundPaymentCmd(
          { ...first.payload, id: 'a-replayed' },
          crypto.randomUUID()
        )
      );

      const [event] = await run(validate(intentId, 'b', '600', STREAM_A));

      assert.equal(event.msgName, InboundPaymentValidatedEvent.name);
    });

    it('refuses one packet larger than what is lacking, and adds nothing', async () => {
      const intentId = await storeIntent();

      const [event] = await run(validate(intentId, 'p1', '1500', STREAM_A));

      assert.deepEqual(refusal(event), {
        receiveAmount: '1500',
        receiveAssetCode: 'USD',
        receiveAssetScale: 2,
        streamTotals: { totalReceived: '0', receiveMax: '1000' }
      });
      const [stored] = await repo.fetchByIdsWithPayments([intentId]);
      assert.equal(stored.receivedAmount, 0n);
      assert.equal(stored.inboundPayments.length, 0);
    });

    it('refuses the second of two packets in flight that together pass it', async () => {
      const intentId = await storeIntent();

      const events = await run(
        validate(intentId, 'p1', '600', STREAM_A),
        validate(intentId, 'p2', '600', STREAM_A)
      );

      assert.equal(events[0].msgName, InboundPaymentValidatedEvent.name);
      // The sender subtracts its own packet in flight, so it is not taken off here.
      assert.deepEqual(refusal(events[1]).streamTotals, {
        totalReceived: '0',
        receiveMax: '1000'
      });
      await accept(intentId, 'p1');
      await fulfill(intentId, 'p1');
      await run(
        new FinalizeInboundPaymentCmd(
          { inboundPaymentId: 'p1', paymentIntentId: intentId },
          crypto.randomUUID()
        )
      );
      const [stored] = await repo.fetchByIdsWithPayments([intentId]);
      assert.equal(stored.receivedAmount, 600n);
    });

    it('tells a refused stream the room another connection in flight leaves', async () => {
      const intentId = await storeIntent();

      const events = await run(
        validate(intentId, 'p1', '600', STREAM_B),
        validate(intentId, 'p2', '600', STREAM_A),
        validate(intentId, 'p3', '400', STREAM_A)
      );

      assert.deepEqual(refusal(events[1]).streamTotals, {
        totalReceived: '0',
        receiveMax: '400'
      });
      assert.equal(
        events[2].msgName,
        InboundPaymentValidatedEvent.name,
        'a packet sized to the reported room is taken'
      );
    });

    it('takes a packet that lands exactly on incomingAmount', async () => {
      const intentId = await storeIntent();
      await receive(intentId, 'p1', '600', STREAM_A);

      const last = await receive(intentId, 'p2', '400', STREAM_A);

      assert.deepEqual(last.payload.streamTotals, {
        totalReceived: '1000',
        receiveMax: '1000'
      });
      const [stored] = await repo.fetchByIdsWithPayments([intentId]);
      assert.equal(stored.receivedAmount, 1000n);
      assert.equal(stored.state, 'COMPLETED');
    });

    it('frees the room of a packet that failed', async () => {
      const intentId = await storeIntent();
      await run(validate(intentId, 'p1', '600', STREAM_A));
      await run(
        new FailInboundPaymentCmd(
          {
            inboundPaymentId: 'p1',
            paymentIntentId: intentId,
            failedStep: 'RESERVE'
          },
          crypto.randomUUID()
        )
      );

      const [event] = await run(validate(intentId, 'p2', '1000', STREAM_A));

      assert.equal(event.msgName, InboundPaymentValidatedEvent.name);
    });

    it('credits one packet when another fails to be fulfilled, and frees its room', async () => {
      const intentId = await storeIntent();
      await run(
        validate(intentId, 'p1', '400', STREAM_A),
        validate(intentId, 'p2', '600', STREAM_A)
      );
      await accept(intentId, 'p1');
      await accept(intentId, 'p2');

      const [failed] = await run(
        new FailInboundPaymentCmd(
          {
            inboundPaymentId: 'p2',
            paymentIntentId: intentId,
            failedStep: 'FULFILL'
          },
          crypto.randomUUID()
        )
      );
      await fulfill(intentId, 'p1');
      await run(
        new FinalizeInboundPaymentCmd(
          { inboundPaymentId: 'p1', paymentIntentId: intentId },
          crypto.randomUUID()
        )
      );

      assert.equal(failed.msgName, InboundPaymentFulfillFailedEvent.name);
      const [stored] = await repo.fetchByIdsWithPayments([intentId]);
      assert.equal(stored.receivedAmount, 400n);
      const retried = await receive(intentId, 'p3', '600', STREAM_A);
      assert.deepEqual(retried.payload.streamTotals, {
        totalReceived: '1000',
        receiveMax: '1000'
      });
    });

    it('compares in the receiving asset, after conversion', async () => {
      pal.setPeerById({ peerId: 'peer-1', assetCode: 'USD', assetScale: 9 });
      const intentId = await storeIntent();

      const events = await run(
        validate(intentId, 'p1', '10010000000', STREAM_A),
        validate(intentId, 'p2', '10000000000', STREAM_A)
      );

      assert.equal(refusal(events[0]).receiveAmount, '1001');
      assert.equal(events[1].msgName, InboundPaymentValidatedEvent.name);
    });

    it('takes any amount when there is no incomingAmount', async () => {
      const intentId = await storeIntent({ incomingAmount: null });

      const [event] = await run(validate(intentId, 'p1', '999999', STREAM_A));

      assert.equal(event.msgName, InboundPaymentValidatedEvent.name);
    });
  });
});
