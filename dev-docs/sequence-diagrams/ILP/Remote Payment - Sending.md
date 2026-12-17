# Remote Payment - Sending

```mermaid
sequenceDiagram
	autonumber

    participant AAPI as Admin API
    participant PBC as Payments BC
    participant PAL as PAL BC
    participant ILPBC as ILP BC
    participant Peer as Peer / ILP Network

    AAPI ->> PBC: Approve payment send
    PBC ->> PBC: Determine remote payment needed
    PBC ->> PBC: Mark payment as processing

    PBC ->> PBC: Publish remote payment send approved event

    %% PBC ->> AAPI: Return payment status

    PAL -->> PBC: Read remote payment send approved event
    PAL ->> PAL: Resolve peer & reserve funds

    alt Not Enough liquidity
    PAL ->> PAL: Publish peer liquidity insufficient funds event<br>LedgerOutgoingTransferInsufficientFundsErrorEvent
   PBC -->> PAL: Read LedgerOutgoingTransferInsufficientFundsErrorEvent
    end
    PAL ->> PAL: Publish peer liquidity transfer reserved event<br>LedgerOutgoingTransferReservedEvent
    PBC -->> PAL: Read LedgerOutgoingTransferReservedEvent
    PBC ->> PBC: Payment prepared event
    ILPBC ->> PBC: Read payment prepared event

    ILPBC ->> ILPBC: Keep the payment's send, with its deadline

    loop Until all of it is fulfilled, a final error, or the deadline
    ILPBC ->> ILPBC: Store each packet correlation & its expiry (30s, never past the deadline)
    ILPBC ->> Peer: Send prepare packets, up to 4 in flight
    Peer -->> ILPBC: Receive fulfill/reject packets
    Note over ILPBC: F08: smaller packets. Temporary error (T-code), timeout (R00) or late fulfill: back off (1s, doubling, up to 30s), then send that amount again. Any other error ends the payment. A packet the peer may have taken (its POST timed out) is held until its answer or expiry, never sent twice. A send timer wakes a send whose backoff ended, whose deadline passed, or whose packet is lost, longest due first.
    end
    ILPBC ->> ILPBC: Publish payment confirmed event, or failed event with the sentAmount reached

    PBC -->> ILPBC: Read remote payment confirmed/rejected event
    PBC ->> PBC: Mark payment as confirmed/rejected
    PBC ->> PBC: Publish remote payment confirmed/rejected event
    PAL -->> PBC: Read remote payment confirmed/rejected event
    PAL ->> PAL: Commit/reject liquidity transfer
    PAL ->> PAL: Publish LedgerOutgoingTransferRejectedEvent
    PBC -->> PAL: Read LedgerOutgoingTransferCommittedEvent/<br>LedgerOutgoingTransferRejectedEvent
    PBC ->> PBC: Mark payment complete/failed
    PBC -->> PBC: Publish payment completed/failed event
```

## Expiry

A remote payment gets an `expiresAt` when it is prepared: the send's deadline (`min(now + 10min, intent expiry)`, `REMOTE_PAYMENT_SEND_TIMEOUT_MS`) plus a 5s grace period. The deadline goes to ILP on the payment prepared event. ILP sends no packet that expires past it, and reports how the payment ended within the grace: a packet still unanswered 1s after its expiry counts as lost, and the send timer checks every second. The check below expires payments still `SENDING` after their `expiresAt`. Payments' expiry is final (RHY-296).

```mermaid
sequenceDiagram
	autonumber

    participant PEH as Payments event handler
    participant PBC as Payments BC
    participant PAL as PAL BC
    participant ILPBC as ILP BC

    loop Every second, on one instance
    PEH ->> PEH: Tick (fixed key, so one instance consumes it)
    PEH ->> PEH: Find SENDING payments past expiresAt
    PEH ->> PBC: ExpireRemotePaymentCmd (keyed by payment intent)
    end

    PBC ->> PBC: Handle ExpireRemotePaymentCmd<br>Mark remote sent payment as expired (if still SENDING)
    PBC ->> PBC: Publish PaymentExpiredEvent
    PAL -->> PBC: Read PaymentExpiredEvent
    PAL ->> PAL: Reject (void) liquidity transfer
    PAL ->> PAL: Publish LedgerOutgoingTransferRejectedEvent
    PBC -->> PAL: Read LedgerOutgoingTransferRejectedEvent
    PBC ->> PBC: Mark payment failed (reason: expired)
    ILPBC -->> PBC: Read PaymentExpiredEvent
    ILPBC ->> ILPBC: Expire the PENDING packet
```

- `EXPIRED` waits for PAL the way `REJECTED` does, then becomes `FAILED`.
- The grace period gives a fulfill that reached the connector before the packet deadline time to reach Payments before the check expires the payment.
- A late ILP failure for an expired payment is ignored. A payment that ILP sent part of is then left to reconciliation (RHY-296).
- A late fulfill for an expired payment is logged as an error that needs reconciliation. The grace period makes this rare but cannot rule it out, and nothing reconciles it automatically yet.
- PAL releasing the reservation (#365) and ILP expiring the packet (#366) are separate changes.

# Notes

- Should we mark the outgoing remote payment as completed/failed _after_ the PAL BC finalizes or voids the liquidity transfer? Or should we be optimisic? What is a "pending" transfer in the first place?
