# Card Payment Support

This document specifies how Rhyza supports EMV card payments authorized over Open Payments, as defined in [open-payments-specifications\#33](https://github.com/interledger/open-payments-specifications/pull/33).

## Roles

Rhyza can run on either side of a card payment:

- **Merchant side**: the merchant's ASE runs Rhyza. The Merchant API is an ordinary Open Payments client: it creates an incoming payment on the merchant's Rhyza, and then requests a grant from the issuer's authorization server. The incoming payment is received like any other. The one addition is that the Merchant API must be told when the payment completes (see [Merchant notification](#merchant-notification)).  
- **Issuer side**: the cardholder's ASE runs Rhyza as its Open Payments authorization server and resource servers. Rhyza relays the authorization request to the issuer ASE, issues the grant, and executes the outgoing payment. This is the side the rest of this document covers.

Parties:

- **Merchant API**: the Open Payments client. It receives card details from the POS and talks to the issuer's authorization server and resource server over Open Payments.  
- **Issuer ASE**: the cardholder's ASE. It owns the card relationship and decides whether a card transaction is authorized (verifies the PIN, checks funds, applies risk rules).

On the issuer side, Rhyza never makes the authorization decision itself.

## Flow

```mermaid
sequenceDiagram
    participant POS
    participant M as Merchant API<br/>(Open Payments client)
    box Issuer ASE
    participant OPA as open-payments-auth-service
    participant Auth as Auth BC
    participant N as Notifications BC
    participant Admin as admin-api-service
    participant OPR as open-payments-resource-service
    participant ASE as Issuer ASE backend
    end

    POS->>M: Card details + amount
    M->>OPA: POST / (grant request: outgoing-payment access<br/>with cardAuthorization + quote access)
    OPA->>Auth: createGrantWithCardAuthorization (gRPC)
    Auth->>Auth: Validate HTTP message signature

    alt Invalid HTTP message signature
        Auth->>Auth: CardAuthorizationFailedEvent
        Auth-->>OPA: UnauthorizedRequestError
        OPA-->>M: 401 invalid_client
        M-->>POS: Authorization failed
        Auth-)N: Card authorization failed
        N->>ASE: Webhook card_authorization.failed
    else Valid signature
        Auth->>Auth: Grant PENDING
        Auth-)N: Card authorization requested
        N->>ASE: Webhook card_authorization.requested
        Note over Auth: RPC waits for the decision event or timeout

        alt Approved
            ASE->>Admin: POST /grants/:id/approve-card-authorization (+ tlvData)
            Admin->>Auth: Approve card authorization
            Auth->>Auth: CardAuthorizationGrantApprovedEvent
            Auth-->>OPA: Grant issued + cardAuthorization result
            OPA-->>M: access_token + continue + cardAuthorization result
            M-->>POS: Authorization approved
        else Declined
            ASE->>Admin: POST /grants/:id/decline-card-authorization (+ tlvData)
            Admin->>Auth: Decline card authorization
            Auth->>Auth: Set receiveAmount limit to 0, revoke grant<br/>(no grant.revoked webhook)
            Auth->>Auth: CardAuthorizationGrantDeclinedEvent
            Auth-->>OPA: Grant + cardAuthorization result
            OPA-->>M: access_token + continue + cardAuthorization result<br/>(limits.receiveAmount = 0)
            M-->>POS: Authorization declined (ARC)
        else Timeout
            Auth-->>OPA: Card authorization failed
            OPA-->>M: Grant error
            M-->>POS: Authorization failed
        end
    end

    alt Approved, transaction confirmed
        POS->>M: Confirm transaction
        M->>OPR: POST /quotes (card access token)<br/>receiver = limits.receiver, no amounts
        OPR-->>M: Quote
        M->>OPR: POST /outgoing-payments (card access token)<br/>quoteId
        OPR-->>M: Outgoing payment created
        M-->>POS: Payment completed
    else Approved, POS cancels
        POS->>M: Cancel transaction
        M->>OPA: DELETE /continue/:id
        OPA->>Auth: revokeGrant (gRPC)
        Auth-)N: GrantRevokedEvent (revoked by client)
        N->>ASE: Webhook grant.revoked
    end
```

## Grant request

A grant request is a card authorization when an `outgoing-payment` access carries `cardAuthorization`. It has no `interact` field: the grant completes in a single round trip, without redirect or continuation, since technically the "authorization" was already performed by the cardholder interacting with the POS.

`cardAuthorization` on the request:

- `tlvData` (required): EMV card data as TLV.  
- `requestId` (required): client-generated identifier.  
- `pinBlock` (optional): PIN block encrypted under the PIN Working Key. Absent for no-CVM contactless taps.  
- `pwk` (required if `pinBlock` is present): `key`, `kvc`, `iv`.

The access must carry `limits.receiver` (the merchant's incoming payment) and `limits.receiveAmount` (the transaction amount). A card grant request missing either is rejected.

A card grant request contains the `outgoing-payment` access that carries `cardAuthorization`, plus optionally a `quote` access with the `create` action for the same wallet address, so the Merchant API can create the quote the payment is made from (see [Payment execution](#payment-execution)). A card grant request with any other access is rejected.

These validations are prechecks, handled like a failed HTTP message signature (see [Prechecks](#prechecks)).

`requestId` idempotency is the issuer ASE's decision. Rhyza passes `requestId` through to the issuer ASE in the webhook and does not deduplicate replays itself: a replayed request creates a new grant and a new `card_authorization.requested` webhook. The issuer ASE decides whether a replay returns its earlier result, and how long it remembers `requestId`s.

## Issuer authorization

- Rhyza asks the issuer ASE through a new webhook, `card_authorization.requested`, sent through the existing notifications pipeline.  
- The webhook payload contains the grant id, the wallet address `identifier`, `limits` (`receiver`, `receiveAmount`), `client`, and `cardAuthorization` (`tlvData`, `pinBlock`, `pwk`, `requestId`).  
- The issuer ASE responds with a callback to one of two new admin API endpoints: `POST /grants/:id/approve-card-authorization` or `POST /grants/:id/decline-card-authorization`. Both carry the result `tlvData` (response code, authorization code, response cryptogram).  
- `open-payments-auth-service` calls a new `createGrantWithCardAuthorization` RPC on `auth-api-service`, separate from `createGrant`. The RPC waits for a `CardAuthorizationGrantApprovedEvent` or `CardAuthorizationGrantDeclinedEvent` on the grant, or until a configurable timeout passes (default 10 seconds). Because it waits on events, it doesn't matter which `admin-api-service` instance receives the callback.  
- The grant stays `PENDING` until the callback arrives.  
- The webhook is sent once, with no retries. The POS is waiting, and the client can replay the request. A failed delivery is not reported back to the Auth BC: the issuer ASE never calls back, so it ends as a timeout.  
- The grant stores a decision deadline (creation time plus the timeout). A callback after the deadline, or for a grant that is already approved or declined, is rejected. A timed-out grant stays `PENDING` with no access token.

## Prechecks

Prechecks run when the grant is created and **before** the issuer ASE is asked for a decision. They are the HTTP message signature validation, as with `createGrant` (`UnauthorizedRequestError`), and the grant request validations in [Grant request](#grant-request). If a precheck fails:

- The Auth BC emits `CardAuthorizationFailedEvent` instead of `GrantCreateFailedEvent`, and the RPC returns as soon as it is emitted. It does not wait for the card authorization timeout.  
- `open-payments-auth-service` returns the error to the Merchant API right away, the same as for any other grant request: `401 invalid_client` for a bad signature, `400 invalid_request` for a validation failure. No `cardAuthorization` result is included.  
- No grant is stored and no `card_authorization.requested` webhook is sent.  
- A `card_authorization.failed` webhook is published to the issuer ASE through the notifications pipeline, so it can see failed attempts (e.g. for fraud monitoring). The payload contains the failure reason, the wallet address `identifier`, `client`, `requestId`, and `tlvData`, so the issuer ASE can match the attempt to a card. Sending it does not hold up the response to the Merchant API.  
- `pinBlock` and `pwk` are not persisted anywhere, including on the failure event, and are not in the `card_authorization.failed` webhook.

Including `tlvData` means card data from an unauthenticated client reaches the issuer ASE and is persisted with the notification. This may be revisited with [PIN and card data handling](#pin-and-card-data-handling).

## Grant response

- Approved: the grant is issued as usual (`access_token` and `continue`). `access_token.access[].cardAuthorization` carries the issuer ASE's result `tlvData` and echoes the `requestId`.  
- Declined (e.g. insufficient balance): not an HTTP error. The response is a normal grant response (`access_token` and `continue`), the same as an approval. `access_token.access[].cardAuthorization` carries the issuer ASE's result `tlvData` (the ARC etc.) and echoes the `requestId`.  
  - The grant's `limits.receiveAmount` is set to 0, and the response shows that limit. A 0 limit means the card authorization was declined, and the access token can't be used to create an outgoing payment.  
  - The 0 limit is Rhyza's internal convention. At the spec level, the outcome comes from the ARC in `cardAuthorization.tlvData`.  
  - Rhyza revokes a declined grant as soon as it handles the decline, so the returned access token and `continue` handle are already invalid. The 0 limit is a second safeguard.  
- Timeout: the grant request fails with `503 request_denied`. The client can replay with a new `requestId`. The timeout is set with `CARD_AUTHORIZATION_TIMEOUT_MS` (default 10 seconds).

## POS cancellation

If the POS cancels after approval, the Merchant API revokes the grant through the `continue` handle. This is an Open Payments client revocation, so `grant.revoked` tells the issuer ASE.

No card-specific signal is needed. The issuer ASE matches the revocation to its card authorization by grant id, which it already got in the `card_authorization.requested` webhook and the approve/decline callback. `cardAuthorization.requestId` is stored on the grant's access, so it is also in the `grant.revoked` payload.

## Payment execution

The Merchant API creates the outgoing payment with the card access token. Limit checks work as for any other grant.

A card grant is meant for one outgoing payment, but this isn't enforced separately. The `receiveAmount` limit already caps the total across all payments on the grant at the authorized amount.

The expected flow is that the Merchant API creates a receiver-based quote (`receiver` only, no `debitAmount` or `receiveAmount`) for the grant's `limits.receiver` using the card grant's `quote` access, and then creates the outgoing payment from that quote (`quoteId`). No card-specific checks are needed: the existing `limits.receiver` and `limits.receiveAmount` checks already keep any payment on the grant to the authorized receiver and amount.

If the payment fails after it was authorized, the issuer ASE is told through the existing `payment.failed` webhook. The `payment.created`, `payment.completed` and `payment.failed` payloads get a new optional `grantId` field, the grant the payment was created under. The issuer ASE matches it to the card authorization by grant id, as it does for `grant.revoked`. `grantId` is set for any payment created under a grant, not only card payments.

How long the card grant is valid before the payment must be created (`expires_in`) is not card-specific. It is set once for all grants with `ACCESS_TOKEN_EXPIRY_SECONDS` (default 10 minutes), and card grants use the same value. For a card grant, the token is created at approval, so the issuer ASE's decision time doesn't count against it.

## Merchant notification

On the merchant side, the Merchant API has to know when the payment for a card transaction has arrived, so it can complete the transaction at the POS.

The simplest approach is two new environment variables on the merchant's Rhyza:

- `MERCHANT_CARD_PAYMENTS_ENABLED`: turns on notifying the Merchant API.
- `MERCHANT_API_WEBHOOK_URL`: where the Merchant API receives webhooks.

When enabled, the Notifications BC sends `payment_intent.completed` to both `WEBHOOK_URL` and `MERCHANT_API_WEBHOOK_URL`, as two notifications. Each stores its target URL and is sent and retried on its own. The Merchant API's notification id is derived from the source event id. Every other webhook still goes only to `WEBHOOK_URL`.

If something more flexible is needed later, this can be replaced by a mapping from webhook types to URLs, configured over the Admin API or the admin dashboard.

## PIN and card data handling

For now, the `card_authorization.requested` notification is stored as-is, with `tlvData`, `pinBlock` and `pwk` in its `data`, like any other notification.

Open:

- How sensitive are the `tlvData`, `pinBlock` and `pwk` fields, and should they stay out of stored notifications and event retention?
