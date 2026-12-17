# API Changelog 0.0.27 vs. 0.0.28

## Info

- the API version changed from `0.0.27` to `0.0.28`

# API Changelog 0.0.26 vs. 0.0.27


## API Changes

### POST /assets
-  added the optional property `code` to the response with the `409` status


### GET /grants
-  added the optional property `code` to the response with the `400` status


### GET /grants/{id}
-  added the optional property `code` to the response with the `404` status


### POST /grants/{id}/revoke
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### POST /liquidity/deposit
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `404` status


### GET /payment-intents
-  added the optional property `code` to the response with the `400` status


### POST /payment-intents
-  added the optional property `code` to the response with the `404` status


### GET /payment-intents/{id}
-  added the optional property `code` to the response with the `404` status


### POST /payment-intents/{id}/complete
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### GET /payment-intents/{intentId}/payments/{id}
-  added the optional property `code` to the response with the `404` status


### GET /payment-intents/{intentId}/quotes/{id}
-  added the optional property `code` to the response with the `404` status


### GET /payments
-  added the optional property `code` to the response with the `400` status


### POST /payments
-  added the optional property `code` to the response with the `404` status


### POST /peers
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `409` status
-  added the optional property `code` to the response with the `502` status
-  added the optional property `isActive` to the response with the `201` status
-  added the success response with the status `200`


### GET /peers/{id}
-  endpoint added


### POST /peers/{id}/activate
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### GET /peers/{id}/balances
-  added the optional property `code` to the response with the `404` status


### POST /peers/{id}/deactivate
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### PUT /peers/{id}/http
-  endpoint added


### GET /peers/{id}/late-fulfills
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `404` status


### POST /quotes
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `404` status


### POST /rates
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `500` status


### POST /wallet-addresses
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `409` status


### POST /wallet-addresses/{id}/activate
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### POST /wallet-addresses/{id}/deactivate
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### POST /wallet-addresses/{id}/keys
-  added the optional property `code` to the response with the `400` status
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status


### POST /wallet-addresses/{id}/keys/{keyId}/revoke
-  added the optional property `code` to the response with the `404` status
-  added the optional property `code` to the response with the `409` status




## Info
-  the API version changed from `0.0.26` to `0.0.27`


# API Changelog 0.0.25 vs. 0.0.26


## API Changes

### GET /peers/{id}/balances
-  endpoint added


### GET /peers/{id}/late-fulfills
-  endpoint added




## Info
-  the API version changed from `0.0.25` to `0.0.26`


# API Changelog 0.0.24 vs. 0.0.25


## API Changes

### POST /peers
-  added the new optional request property `ilpRoutePrefixes`




## Info
-  the API version changed from `0.0.24` to `0.0.25`


# API Changelog 0.0.23 vs. 0.0.24


## API Changes

### POST /peers
- :warning: the `ilpStaticAddress` request property's maxLength was set to `1023`
- :warning: added the pattern `^(g|private|example|peer|self|test[1-3]?|local)([.][a-zA-Z0-9_~-]+)+$` to the request property `ilpStaticAddress`
-  added the non-success response with the status `400`




## Info
-  the API version changed from `0.0.23` to `0.0.24`


# API Changelog 0.0.22 vs. 0.0.23


## API Changes

### GET /payment-intents
- :warning: added the new `EXPIRED` enum value to the `result/items/state` response property for the response status `200`


### GET /payment-intents/{id}
- :warning: added the new `EXPIRED` enum value to the `state` response property for the response status `200`


### GET /payment-intents/{intentId}/payments/{id}
- :warning: added the new `EXPIRED` enum value to the `state` response property for the response status `200`


### POST /payment-intents/{intentId}/payments/{id}/approve
- :warning: added the new `EXPIRED` enum value to the `state` response property for the response status `200`


### GET /payments
- :warning: added the new `EXPIRED` enum value to the `result/items/state` response property for the response status `200`




## Info
-  the API version changed from `0.0.22` to `0.0.23`


# API Changelog 0.0.21 vs. 0.0.22


## API Changes

### GET /grants
-  the `result/items/accesses/items/limits/debitAmount/value` response's property `format` was narrowed from `none` to `uint64` for status `200` (shared schema: `Amount`, also at `result/items/accesses/items/limits/receiveAmount/value`)


### GET /grants/{id}
-  the `accesses/items/limits/debitAmount/value` response's property `format` was narrowed from `none` to `uint64` for status `200` (shared schema: `Amount`, also at `accesses/items/limits/receiveAmount/value`)


### POST /liquidity/deposit
- :warning: the `amount` request property `type/format` changed from `integer` to `string/uint64`


### GET /payment-intents
-  the `result/items/incomingAmount/value` response's property `format` was narrowed from `none` to `uint64` for status `200` (shared schema: `Amount`, also at `result/items/receivedAmount/value`)


### POST /payment-intents
- :warning: the `incomingAmount` request property `type/format` changed from `number` to `string/uint64`


### GET /payment-intents/{id}
-  the `incomingAmount/value` response's property `format` was narrowed from `none` to `uint64` for status `200` (shared schema: `Amount`, also at `receivedAmount/value`)


### GET /payment-intents/{intentId}/payments/{id}
-  the `debitAmount/value` response's property `format` was narrowed from `none` to `uint64` for status `200` (shared schema: `Amount`,also at `receiveAmount/oneOf[#/components/schemas/Amount]/value`, `sentAmount/value`)


### GET /payment-intents/{intentId}/quotes/{id}
-  the `oneOf[#/components/schemas/CompletedQuote]/allOf[subschema #2]/debitAmount` response's property `format` was narrowed from `none` to `uint64` for status `200`
-  the `oneOf[#/components/schemas/CompletedQuote]/allOf[subschema #2]/receiveAmount` response's property `format` was narrowed from `none` to `uint64` for status `200`
-  the `oneOf[#/components/schemas/PendingQuote]/allOf[subschema #2]/debitAmount` response's property `format` was narrowed from `none`to `uint64` for status `200`
-  the `oneOf[#/components/schemas/PendingQuote]/allOf[subschema #2]/receiveAmount` response's property `format` was narrowed from `none` to `uint64` for status `200`
-  the `oneOf[#/components/schemas/PendingQuote]/allOf[subschema #2]/sourceAmount` response's property `format` was narrowed from `none` to `uint64` for status `200`


### GET /payments
-  the `result/items/debitAmount/value` response's property `format` was narrowed from `none` to `uint64` for status `200` (shared schema: `Amount`, also at `result/items/receiveAmount/oneOf[#/components/schemas/Amount]/value`, `result/items/sentAmount/value`)


### POST /payments
- :warning: the `oneOf[#/components/schemas/PaymentCreateFromPaymentIntentId]/allOf[#/components/schemas/PaymentCreateBase]/debitAmount` request property `type/format` changed from `number` to `string/uint64` (shared schema: `PaymentCreateBase`, also at `oneOf[#/components/schemas/PaymentCreateFromPaymentIntentUrl]/allOf[#/components/schemas/PaymentCreateBase]/debitAmount`)


### POST /quotes
- :warning: the `oneOf[#/components/schemas/QuoteCreateFromPaymentIntentId]/allOf[#/components/schemas/QuoteCreateBase]/debitAmount` request property `format` changed from `none` to `uint64` (shared schema: `QuoteCreateBase`, also at `oneOf[#/components/schemas/QuoteCreateFromPaymentIntentUrl]/allOf[#/components/schemas/QuoteCreateBase]/debitAmount`)
- :warning: the `oneOf[#/components/schemas/QuoteCreateFromPaymentIntentId]/allOf[#/components/schemas/QuoteCreateBase]/receiveAmount` request property `format` changed from `none` to `uint64` (shared schema: `QuoteCreateBase`, also at `oneOf[#/components/schemas/QuoteCreateFromPaymentIntentUrl]/allOf[#/components/schemas/QuoteCreateBase]/receiveAmount`)
-  the `allOf[subschema #2]/debitAmount` response's property `format` was narrowed from `none` to `uint64` for status `201`
-  the `allOf[subschema #2]/receiveAmount` response's property `format` was narrowed from `none` to `uint64` for status `201`


### POST /rates
- :warning: the `destinationAssetCode` request property's minLength was set to `1`
- :warning: the `sourceAssetCode` request property's minLength was set to `1`




## Info
-  the API version changed from `0.0.21` to `0.0.22`


# API Changelog 0.0.20 vs. 0.0.21


## API Changes

### GET /grants
- :warning: for the `query` request parameter `walletAddress`, the maxItems was set to `50`
-  for the `query` request parameter `walletAddress`, the `type` was widened from `string` to `array<string>`




## Info
-  a breaking change was detected but the major version did not increase, from `0.0.20` to `0.0.21`

# API Changelog 0.0.19 vs. 0.0.20


## API Changes

### GET /grant/{id}
- :warning: api path removed without deprecation


### POST /grant/{id}
- :warning: api path removed without deprecation


### GET /grants
-  endpoint added


### GET /grants/{id}
-  endpoint added


### POST /grants/{id}/revoke
-  endpoint added




## Info
-  a breaking change was detected but the major version did not increase, from `0.0.19` to `0.0.20`

# API Changelog 0.0.18 vs. 0.0.19


## API Changes

### GET /payment-intents/{intentId}/quotes/{id}
-  endpoint added


### POST /quotes
- :warning: the response's body `type` changed from `object` to `any` for status `201`
- :warning: removed the required property `debitAmount` from the response with the `201` status
- :warning: removed the required property `exchangeRate` from the response with the `201` status
- :warning: removed the required property `expiresAt` from the response with the `201` status
- :warning: removed the required property `id` from the response with the `201` status
- :warning: removed the required property `paymentIntentId` from the response with the `201` status
- :warning: removed the required property `receiveAmount` from the response with the `201` status
- :warning: removed the required property `senderWalletAddress` from the response with the `201` status
- :warning: removed the required property `senderWalletAddressId` from the response with the `201` status
-  added `#/components/schemas/QuoteBase, subschema #2` to the response body `allOf` list for the response status `201`




## Components
-  removed the schema `Quote`

# API Changelog 0.0.17 vs. 0.0.18


## API Changes

### POST /peers
- :warning: added the new required request property `http/outgoing/callbackEndpoint`

## Info
-  a breaking change was detected but the major version did not increase, from `0.0.17` to `0.0.18`

# API Changelog 0.0.16 vs. 0.0.17


## API Changes

### POST /wallet-addresses
- :warning: added the new required request property `pathName`
- :warning: removed the request property `address`
-  added the non-success response with the status `400`

## Info
-  a breaking change was detected but the major version did not increase, from `0.0.16` to `0.0.17`

# API Changelog 0.0.15 vs. 0.0.16

## API Changes

### POST /peers/{id}/activate

- endpoint added

# API Changelog 0.0.14 vs. 0.0.15

## API Changes

### POST /grant/{id}
-  endpoint added

# API Changelog 0.0.13 vs. 0.0.14

## API Changes

### POST /peers/{id}/deactivate

- endpoint added

# API Changelog 0.0.12 vs. 0.0.13

## API Changes

### GET /grant/{id}

- endpoint added

# API Changelog 0.0.11 vs. 0.0.12

No changes to report, but the specs are different

# API Changelog 0.0.10 vs. 0.0.11

## API Changes

### GET /payment-intents/{intentId}/payments/{id}

- :warning: the response property `receiveAmount` became nullable for the status `200`

### GET /payments

- :warning: the response property `result/items/receiveAmount` became nullable for the status `200`

### POST /payments

- :warning: removed the request property `debitAmount`
- :warning: removed the request property `id`
- :warning: removed the request property `metadata`
- :warning: removed the request property `paymentIntentId`
- :warning: removed the request property `quoteId`
- :warning: removed the request property `walletAddress`
- added `#/components/schemas/PaymentCreateFromPaymentIntentId, #/components/schemas/PaymentCreateFromPaymentIntentUrl` to the request body `oneOf` list

### POST /quotes

- :warning: removed the request property `debitAmount`
- :warning: removed the request property `id`
- :warning: removed the request property `paymentIntentId`
- :warning: removed the request property `paymentIntentUrl`
- :warning: removed the request property `receiveAmount`
- :warning: removed the request property `walletAddress`
- added `#/components/schemas/QuoteCreateFromPaymentIntentId, #/components/schemas/QuoteCreateFromPaymentIntentUrl` to the request body `oneOf` list

## Components

- removed the schema `PaymentCreate`
- removed the schema `QuoteCreate`

## Info

- a breaking change was detected but the major version did not increase, from `0.0.10` to `0.0.11`

# API Changelog 0.0.9 vs. 0.0.10

## API Changes

### GET /assets

- endpoint added

# API Changelog 0.0.8 vs. 0.0.9

## API Changes

### POST /payment-intents

- :warning: the `metadata` request property `type` changed from `string` to `object`

### POST /payments

- added the new optional request property `metadata`

## Info

- a breaking change was detected but the major version did not increase, from `0.0.8` to `0.0.9`

# API Changelog 0.0.7 vs. 0.0.8

## API Changes

### POST /rates

- endpoint added

# API Changelog 0.0.6 vs. 0.0.7

## API Changes

### POST /wallet-addresses/{id}/activate

- endpoint added

# API Changelog 0.0.5 vs. 0.0.6

## API Changes

### POST /wallet-addresses/{id}/deactivate

- endpoint added

# API Changelog 0.0.4 vs. 0.0.5

## API Changes

### GET /grant/{id}

- endpoint added

# API Changelog 0.0.4 vs. 0.0.5

## API Changes

### GET /grant/{id}
-  endpoint added

# API Changelog 0.0.4 vs. 0.0.5

## API Changes
### POST /liquidity/deposit

- :warning: added the new required request property `amountScale`
- :warning: removed the success response with the status `202`
- added the success response with the status `200`

## Info

- a breaking change was detected but the major version did not increase, from `0.0.4` to `0.0.5`
-

# API Changelog 0.0.3 vs. 0.0.4

## API Changes

### POST /wallet-addresses/{id}/keys/{keyId}/revoke

- endpoint added

# API Changelog 0.0.2 vs. 0.0.3

## API Changes

### POST /wallet-addresses

- added the required property `id` to the response with the `201` status

### POST /wallet-addresses/{id}/keys

- endpoint added

# API Changelog 0.0.1 vs. 0.0.2

## API Changes

### GET /payment-intents

- endpoint added

### GET /payment-intents/{id}

- added the required property `createdAt` to the response with the `200` status

### GET /payment-intents/{intentId}/payments/{id}

- :warning: the `debitAmount` response's property `type` changed from `string` to `object` for status `200`
- :warning: the `receiveAmount` response's property `type` changed from `string` to `object` for status `200`
- :warning: the `sentAmount` response's property `type` changed from `string` to `object` for status `200`
- :warning: removed the required property `assetCode` from the response with the `200` status
- :warning: removed the required property `assetScale` from the response with the `200` status
- added the optional property `failReason` to the response with the `200` status
- added the required property `createdAt` to the response with the `200` status
- added the required property `debitAmount/assetCode` to the response with the `200` status
- added the required property `debitAmount/assetScale` to the response with the `200` status
- added the required property `debitAmount/value` to the response with the `200` status
- added the required property `paymentIntentId` to the response with the `200` status
- added the required property `receiveAmount/assetCode` to the response with the `200` status
- added the required property `receiveAmount/assetScale` to the response with the `200` status
- added the required property `receiveAmount/value` to the response with the `200` status
- added the required property `sentAmount/assetCode` to the response with the `200` status
- added the required property `sentAmount/assetScale` to the response with the `200` status
- added the required property `sentAmount/value` to the response with the `200` status

### GET /payments

- endpoint added

## Info

- a breaking change was detected but the major version did not increase, from `0.0.1` to `0.0.2`

# API Changelog 0.0.0 vs. 0.0.1

## API Changes

### POST /assets

- api operation id `Assets_createAsset` removed and replaced with `createAsset`

### POST /payment-intents

- api operation id `PaymentIntents_createPaymentIntent` removed and replaced with `createPaymentIntent`

### GET /payment-intents/{id}

- :warning: added the new `COMPLETED` enum value to the `state` response property for the response status `200`
- :warning: added the new `CREATED` enum value to the `state` response property for the response status `200`
- api operation id `PaymentIntents_getPaymentIntent` removed and replaced with `getPaymentIntent`

### POST /payment-intents/{id}/complete

- api operation id `PaymentIntents_completePaymentIntent` removed and replaced with `completePaymentIntent`

### GET /payment-intents/{intentId}/payments/{id}

- :warning: added the new `CANCELLED` enum value to the `state` response property for the response status `200`
- :warning: added the new `COMPLETED` enum value to the `state` response property for the response status `200`
- :warning: added the new `CONFIRMED` enum value to the `state` response property for the response status `200`
- :warning: added the new `CREATED` enum value to the `state` response property for the response status `200`
- :warning: added the new `FAILED` enum value to the `state` response property for the response status `200`
- :warning: added the new `PROCESSING` enum value to the `state` response property for the response status `200`
- :warning: added the new `REJECTED` enum value to the `state` response property for the response status `200`
- :warning: added the new `SENDING` enum value to the `state` response property for the response status `200`
- api operation id `Payments_getPayment` removed and replaced with `getPayment`

### POST /payment-intents/{intentId}/payments/{id}/approve

- :warning: added the new `CANCELLED` enum value to the `state` response property for the response status `200`
- :warning: added the new `CONFIRMED` enum value to the `state` response property for the response status `200`
- :warning: added the new `CREATED` enum value to the `state` response property for the response status `200`
- :warning: added the new `PROCESSING` enum value to the `state` response property for the response status `200`
- :warning: added the new `REJECTED` enum value to the `state` response property for the response status `200`
- :warning: added the new `SENDING` enum value to the `state` response property for the response status `200`
- api operation id `Payments_approvePayment` removed and replaced with `approvePayment`

### POST /payment-intents/{intentId}/payments/{id}/cancel

- :warning: request body became required
- api operation id `Payments_cancelPayment` removed and replaced with `cancelPayment`

### POST /payments

- api operation id `Payments_createPayment` removed and replaced with `createPayment`

### POST /peers

- api operation id `Peers_createPeer` removed and replaced with `createPeer`

### POST /quotes

- api operation id `Quotes_createQuote` removed and replaced with `createQuote`

### POST /wallet-addresses

- api operation id `WalletAddresses_createWalletAddress` removed and replaced with `createWalletAddress`

## Info

- a breaking change was detected but the major version did not increase, from `0.0.0` to `0.0.1`

# API Changelog 0.0.1 vs. 0.1.0

## API Changes

### POST /liquidity/deposit

- :warning: added the new required request property `amountScale`
- :warning: removed the success response with the status `202`
- added the success response with the status `200`
