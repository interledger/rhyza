# Remote Outgoing Payment - Receiving

Funds are reserved, then the fulfill is sent, then the reservation is committed. The inbound payment moves `VALIDATED` → `ACCEPTED` → `FULFILLED` → `FINALIZED`, or to `FAILED` from any step before the fulfill.

```mermaid
sequenceDiagram
	autonumber


    participant Peer as Peer / ILP Network
    participant ILPBC as ILP BC
    participant PBC as Payments BC
    participant PAL as PAL BC
    participant NBC as Notifications BC
    participant AAPI as Admin API
    participant ASE as ASE

    Peer ->> ILPBC: Prepare packet
    ILPBC ->> ILPBC: Decode & determine peer
    ILPBC ->> ILPBC: Publish ILPPaymentReceivedEvent

    PBC -->> ILPBC: Read ILPPaymentReceivedEvent
    PBC ->> PBC: Fetch payment intent
    PBC ->> PBC: Validate & persist payment (VALIDATED)<br>with a new ledger transfer id

    opt Packet would pass the incomingAmount
    PBC ->> PBC: Publish InboundPaymentValidationFailedEvent
    ILPBC -->> PBC: Read InboundPaymentValidationFailedEvent
    ILPBC ->> Peer: Reject with F99, the stream's total and what it may still send
    Note over Peer, PBC: Nothing is added, and the flow ends here
    end

    PBC ->> PBC: Publish InboundPaymentValidatedEvent

    PAL -->> PBC: Read InboundPaymentValidatedEvent
    PAL ->> PAL: Reserve funds under the ledger transfer id

    opt Reserve failed
    PAL ->> PAL: Publish LedgerIncomingTransferInsufficientFundsErrorEvent/<br>LedgerIncomingTransferReserveFailedEvent
    PBC -->> PAL: Read reserve failure
    PBC ->> PBC: Mark payment as failed
    PBC ->> PBC: Publish InboundPaymentReserveFailedEvent
    ILPBC -->> PBC: Read InboundPaymentReserveFailedEvent
    ILPBC ->> Peer: Reject packet
    Note over Peer, PAL: The flow ends here
    end

    PAL ->> PAL: Publish LedgerIncomingTransferReservedEvent
    PBC -->> PAL: Read LedgerIncomingTransferReservedEvent
    Note over PBC, ASE: Accepted automatically for now. Design: mark pending acceptance,<br>notify the ASE via Notifications, ASE accepts through the Admin API.

    opt Intent no longer CREATED, completing or past its expiry, or packet expires within 1s
    PBC ->> PBC: Mark payment as failed
    PBC ->> PBC: Publish InboundPaymentAcceptFailedEvent
    par
    ILPBC -->> PBC: Read InboundPaymentAcceptFailedEvent
    ILPBC ->> Peer: Reject packet
    and
    PAL -->> PBC: Read InboundPaymentAcceptFailedEvent
    PAL ->> PAL: Void reservation
    end
    Note over Peer, PAL: The flow ends here
    end

    PBC ->> PBC: Mark payment as accepted (ACCEPTED)
    PBC ->> PBC: Publish InboundPaymentAcceptedEvent

    ILPBC -->> PBC: Read InboundPaymentAcceptedEvent
    ILPBC ->> ILPBC: Create fulfillment
    ILPBC ->> Peer: Return fulfillment

    alt Fulfilled payment
    ILPBC ->> ILPBC: Publish ILPPaymentFulfillmentSentEvent
    PBC -->> ILPBC: Read ILPPaymentFulfillmentSentEvent
    PBC ->> PBC: Mark payment as fulfilled (FULFILLED)
    PBC ->> PBC: Publish InboundPaymentFulfilledEvent
    PAL -->> PBC: Read InboundPaymentFulfilledEvent
    PAL ->> PAL: Commit reservation
    PAL ->> PAL: Publish LedgerIncomingTransferCommittedEvent
    PBC -->> PAL: Read LedgerIncomingTransferCommittedEvent
    PBC ->> PBC: Mark payment as finalized (FINALIZED)<br>& credit the payment intent
    PBC ->> PBC: Publish InboundPaymentFinalizedEvent
    NBC -->> PBC: Read InboundPaymentFinalizedEvent
    NBC ->> ASE: Notify of finalized inbound payment
    ASE ->> ASE: Credit user

    else Could not fulfill payment
    ILPBC ->> ILPBC: Publish ILPPaymentFulfillmentFailedEvent
    PBC -->> ILPBC: Read ILPPaymentFulfillmentFailedEvent
    PBC ->> PBC: Mark payment as failed
    PBC ->> PBC: Publish InboundPaymentFulfillFailedEvent
    par
    PAL -->> PBC: Read InboundPaymentFulfillFailedEvent
    PAL ->> PAL: Void reservation
    and
    ILPBC -->> PBC: Read InboundPaymentFulfillFailedEvent
    ILPBC ->> Peer: Reject packet
    and
    NBC -->> PBC: Read InboundPaymentFulfillFailedEvent
    NBC ->> ASE: Notify of failed inbound payment
    end
    end
```

- Payments creates the ledger transfer id at validation, so a payment that fails while its reservation is in flight can still be voided. For a transfer id it already holds, PAL reserves nothing and sends `LedgerIncomingTransferReservedEvent` again.
- PAL commands are keyed by asset code and payment events by payment intent, so PAL always handles the reserve before a void for the same payment. A reserve that lands after the payment failed is voided; the late accept is ignored.
- Payments stores a state before it sends the event. A command for a step that already happened changes nothing, and sends that state's event again in case it was lost. PAL refuses to commit or void a transfer twice, and ILP answers a packet once. ILP reports a fulfill command delivered twice as sent again, so the money of a fulfilled packet is never released. When sending the fulfill throws, ILP reports nothing and the command comes again, because the fulfill may have been sent.
- An incoming payment that expires, or is completed by its client or by a local payment, waits for the payments that are `ACCEPTED` or `FULFILLED` to be credited or to fail. Only then does it send its one final event, so the total the FSP gets includes them (RZB-11). It takes no new money while it waits. A client that asked to complete it is answered by the same event.
- The wait ends 30 seconds after the intent's expiry, or after it was completed or filled, because a payment whose commit failed stays `FULFILLED`. The total then leaves that payment out, and Payments logs an error. If it is credited later, `receivedAmount` grows but no second final event is sent, and Payments logs another error. The exception is an intent that expired with nothing received: the FSP was not notified of that, so `PaymentIntentExpiredEvent` is sent again with the first money credited.
- `ACCEPTED` counts as received in the stream's totals, because the fulfill that goes out next reports them.
- A payment that fails validation for another reason than `incomingAmount` gets no reject yet (RHY-215).
- If the commit fails after the fulfill went out, Payments logs an error for reconciliation and the payment stays `FULFILLED`. Nothing reconciles it automatically yet.
- Notifications reacting to inbound payment events is not implemented yet.
