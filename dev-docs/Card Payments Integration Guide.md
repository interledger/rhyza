# Card Payments Integration Guide

Rhyza can now authorize EMV card payments over Open Payments: a Merchant API requests a card grant, the issuer ASE approves or declines it through a webhook and an Admin API callback, and the Merchant API pays with the resulting token. This guide covers what each side builds against. The work is on the `offline-payments-poc` branch and follows the draft spec in [open-payments-specifications#33](https://github.com/interledger/open-payments-specifications/pull/33).

## The flow at a glance

```mermaid
sequenceDiagram
    participant POS
    participant M as Merchant API
    participant MR as Merchant Rhyza
    participant IR as Issuer Rhyza
    participant IA as Issuer ASE
    POS->>M: Card data + amount
    M->>MR: Create incoming payment
    M->>IR: Grant request with cardAuthorization
    IR->>IA: card_authorization.requested
    IA->>IR: Approve or decline (Admin API)
    IR-->>M: Grant + result TLV
    M->>IR: Quote, then outgoing payment
    IR->>MR: Payment
    MR-->>M: payment_intent.completed
    M-->>POS: Transaction complete
```

Here both the merchant's and the issuer's ASEs run Rhyza. The issuer's Rhyza holds the Merchant API's grant request open until the issuer ASE decides. The merchant's Rhyza tells the Merchant API when the payment has arrived.

## Merchant API: requesting a card grant

The Merchant API sends an ordinary signed Open Payments grant request (`POST /`) to the cardholder's authorization server, with `cardAuthorization` on the outgoing-payment access. The request blocks until the issuer ASE decides, for up to 10 seconds, and needs no interaction or continuation.

```json
{
  "access_token": {
    "access": [
      {
        "type": "outgoing-payment",
        "actions": ["create", "read"],
        "identifier": "https://issuer.example/alice",
        "limits": {
          "receiver": "https://merchant.example/incoming-payments/45a0d0ee-...",
          "receiveAmount": { "value": "250", "assetCode": "USD", "assetScale": 2 }
        },
        "cardAuthorization": {
          "tlvData": "9F26089F27019F1002...",
          "requestId": "018f8d31-9a2b-7c4d-8e1f-3b5d7f9a1c2e",
          "pinBlock": "...",
          "pwk": { "key": "...", "kvc": "...", "iv": "..." }
        }
      },
      { "type": "quote", "actions": ["create"] }
    ]
  },
  "client": "https://merchant.example/.well-known/pay"
}
```

Rules Rhyza checks before asking the issuer:

- Exactly one outgoing-payment access carries `cardAuthorization`, with `tlvData` and `requestId`.
- `pinBlock` is optional (no-CVM taps omit it); when present, `pwk` is required.
- `limits.receiver` (the merchant's incoming payment) and `limits.receiveAmount` (the transaction amount) are required.
- The only other access allowed is one `quote` access with just the `create` action, for the same wallet address.
- No `interact` field.
- The HTTP message signature is valid, as for any grant request.

`requestId` is yours to generate. Rhyza doesn't deduplicate it: a replay creates a new grant and asks the issuer again, and the issuer ASE decides what a replay returns.

| Outcome | HTTP response | What the Merchant API gets |
| --- | --- | --- |
| Approved | 200 | `access_token` and `continue`; the card access carries `cardAuthorization` with the issuer's result `tlvData` and your `requestId` |
| Declined | 200 | The same shape, but `limits.receiveAmount.value` is `"0"` and the token and continue handle are already revoked; read the ARC in the result `tlvData` |
| Issuer didn't decide in time | 503 `request_denied` | No grant to use; replay with a new `requestId` |
| Rule above broken | 400 `invalid_request` | Returned immediately, no issuer decision |
| Bad signature | 401 `invalid_client` | Returned immediately, no issuer decision |

A decline is not an HTTP error. Treat a `receiveAmount` of 0 as declined, and take the reason from the result `tlvData`.

## Merchant API: paying and cancelling

After an approval, the Merchant API pays with the card access token in two standard Open Payments calls on the issuer's resource server. No card-specific endpoints are involved.

1. `POST /quotes` with `walletAddress` (the cardholder), `receiver` (the grant's `limits.receiver`) and `method: "ilp"`, and no amounts. The incoming payment's amount fixes the quote.
2. `POST /outgoing-payments` with `walletAddress` and the `quoteId`.
3. Optionally `GET` the outgoing payment with the same token to follow it to completion.

The grant's `receiver` and `receiveAmount` limits apply as for any grant, so every payment on it goes to the authorized receiver and the total can't pass the authorized amount. One payment per grant is expected but not enforced on its own.

The access token is valid for `ACCESS_TOKEN_EXPIRY_SECONDS` (10 minutes by default), counted from the approval, so the issuer's decision time doesn't use it up.

To cancel after an approval, for example when the POS aborts, revoke the grant through its continue handle: `DELETE` the `continue.uri` with `continue.access_token`. The issuer ASE gets a `grant.revoked` webhook for it.

## Merchant API: knowing the payment arrived

The merchant's ASE runs Rhyza, which sends the Merchant API a `payment_intent.completed` webhook when the incoming payment completes. That's when the Merchant API can complete the transaction at the POS.

- Turn it on in the merchant's Rhyza with `MERCHANT_CARD_PAYMENTS_ENABLED=true` and `MERCHANT_API_WEBHOOK_URL` on the notifications event handler. The service won't start with the flag on and no URL.
- The Merchant API then gets its own copy of `payment_intent.completed`, in the same shape the merchant's ASE gets at `WEBHOOK_URL`. Every other webhook still goes only to the ASE.
- Each copy is sent and retried on its own. The Merchant API's copy has a different webhook `id`, derived from the source event, so it stays the same across retries and can be used to deduplicate.
- Match the webhook to the transaction by the incoming payment: `data.id` is the payment intent id at the end of the incoming payment URL used as `limits.receiver`.

## Issuer ASE: deciding a card authorization

The issuer ASE gets a `card_authorization.requested` webhook at its `WEBHOOK_URL`. It must answer with one Admin API call before the timeout, 10 seconds by default from when the grant was requested. Rhyza never decides on its own.

```json
{
  "id": "<webhook id>",
  "type": "card_authorization.requested",
  "data": {
    "id": "<grant id>",
    "identifier": "https://issuer.example/alice",
    "client": "https://merchant.example/.well-known/pay",
    "limits": {
      "receiver": "https://merchant.example/incoming-payments/45a0d0ee-...",
      "receiveAmount": { "value": "250", "assetCode": "USD", "assetScale": 2 }
    },
    "cardAuthorization": {
      "tlvData": "9F26089F27019F1002...",
      "requestId": "018f8d31-...",
      "pinBlock": "...",
      "pwk": { "key": "...", "kvc": "...", "iv": "..." }
    }
  }
}
```

- The webhook is sent once, with no retries, since the POS is waiting. If delivery fails, the request ends as a timeout.
- `data.id` is the grant id. Keep it: the decision call, `grant.revoked` and the payment webhooks all refer to it.
- `pinBlock` and `pwk` are only present when a PIN was captured.

Then, with the grant id from the webhook:

| Call | Body | Effect |
| --- | --- | --- |
| `POST /grants/{id}/approve-card-authorization` | `{ "tlvData": "<result TLV>" }` | Grant issued; the Merchant API gets a usable token |
| `POST /grants/{id}/decline-card-authorization` | `{ "tlvData": "<result TLV>" }` | Grant revoked with a `receiveAmount` of 0; the Merchant API gets a normal response with your result `tlvData` |

The result `tlvData` carries the response code, authorization code and response cryptogram, and is passed to the Merchant API unchanged. Both calls return `200` with `{ "id": "<grant id>" }`, or:

- `400`: no `tlvData`, or the grant isn't a card authorization.
- `404`: grant not found.
- `409`: already decided, no longer pending, or past its deadline.

A decision is accepted once. After a timeout the grant stays `PENDING` with no access token, and a late decision gets `409`. A decline doesn't send `grant.revoked`.

## Issuer ASE: other webhooks

Three more webhooks let the issuer ASE follow a card authorization after its decision. All of them can be matched to the authorization by grant id, or by `requestId` for a failed request.

| Webhook | When | What to match on |
| --- | --- | --- |
| `card_authorization.failed` | A card grant request failed a precheck (bad signature or a broken rule); no grant was stored and no decision is asked for | `cardAuthorization.requestId`, plus `tlvData`, `identifier`, `client`, `errorName` and `message`; never `pinBlock` or `pwk` |
| `payment.created`, `payment.completed`, `payment.failed` | The card payment moves through its states | New optional `grantId`, set for any payment made under a grant |
| `grant.revoked` | The Merchant API revoked an approved grant through its continue handle | `data.id` is the grant id; the access also carries `cardAuthorization.requestId` |

Two changes affect every grant and payment, not only card ones:

- `grant.revoked` is now sent only when the Open Payments client revokes the grant. Revokes made through the Admin API do not produce one.
- `payment.failed` now has the same fields as the other payment webhooks, plus `failReason` when known.

`client` in `card_authorization.failed` is what the request claimed. It isn't verified when the signature was invalid.

## Configuration

All settings are environment variables on Rhyza's services. The defaults work for card payments as they are; only the Merchant API notification needs turning on.

| Variable | Service | Side | Default | What it does |
| --- | --- | --- | --- | --- |
| `CARD_AUTHORIZATION_TIMEOUT_MS` | auth-api-service | Issuer | 10000 | How long a card grant request waits for the issuer's decision |
| `ACCESS_TOKEN_EXPIRY_SECONDS` | auth-command-handler-service | Issuer | 600 (10 min) | Access token lifetime for all grants, card ones included |
| `WEBHOOK_URL` | notifications-event-handler-service | Both | `http://localhost:3000/webhooks` | Where the ASE receives all webhooks |
| `MERCHANT_CARD_PAYMENTS_ENABLED` | notifications-event-handler-service | Merchant | off | Also sends `payment_intent.completed` to the Merchant API |
| `MERCHANT_API_WEBHOOK_URL` | notifications-event-handler-service | Merchant | none | Where the Merchant API receives it; required when the flag is on |

`WEBHOOK_URL` moved from the notifications command handler service to the notifications event handler service. Existing deployments need to set it on the event handler.

## Trying it locally

The quickest way to try the flow is one Rhyza node, acting as both the merchant's and the issuer's Rhyza, run from the published `offline-payments-poc` images. Nothing is built locally, and your own ASE and Merchant API run on the host.

1. From a checkout of the `offline-payments-poc` branch, run `docker compose -f docker/docker-compose.offline-payments-poc.yaml up -d`.
2. Run your ASE on the host, at `WEBHOOK_URL` (default `http://host.docker.internal:3000/webhooks`).
3. Run your Merchant API on the host, at `MERCHANT_API_WEBHOOK_URL` (default `http://host.docker.internal:3100/webhooks`).
4. Through the Admin API: create an asset (`POST /assets`), the cardholder's and merchant's wallet addresses (`POST /wallet-addresses`), and the Merchant API's client wallet address with its public key (`POST /wallet-addresses/{id}/keys`).

| Port on the host | Service |
| --- | --- |
| 3001 | Admin API |
| 3002 | Open Payments resource server |
| 3003 | Open Payments authorization server |
| 3004 | IDP interaction service |

All webhooks go to one `WEBHOOK_URL`, so your ASE plays the issuer and the merchant's ASE at once. It must:

- Decide each `card_authorization.requested` with the approve or decline call.
- Approve each payment on `payment.created` with `POST /payment-intents/{intentId}/payments/{id}/approve`, or it won't go through.
- Answer `200` to every other webhook.

Good to know:

- Resource URLs (wallet addresses, incoming payments) use the in-network host `open-payments-resource-service:3002`, so the authorization server can fetch client keys. To call them from the host, add `127.0.0.1 open-payments-resource-service` to `/etc/hosts`.
- ILP isn't part of this flow, since payments stay on the one node. Only `ilp-api-service` runs, because the Admin API waits for it at startup.
- `RHYZA_IMAGE_TAG`, `CARD_AUTHORIZATION_TIMEOUT_MS` and `ACCESS_TOKEN_EXPIRY_SECONDS` can be overridden from the environment.

For a reference client, see the `Card payments` e2e tests in `packages/tests-e2e`. They play the Merchant API and the issuer ASE against a two-node stack built from source (`pnpm docker:build`, then `pnpm e2e`), covering an approval and payment, a decline, a timeout, a precheck failure and a POS cancellation.&#32;
