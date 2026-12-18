# Liquidity Specific API for PAL

## High level API

Semantics mimic high performance requests, not available via gRPC or the client, only via event driven integration layer

- Check balance and reserve transfer
- Confirm transfer
- Reject transfer
- Reserve transfer (ignores balance)

## Low level API

For admin and other non-high perf requests, available via gRPC or the client

- Create Ledger (ledger is per asset code/id)
- Create Account on Ledger (account configs TBD)
- Post Transfer between same ledger accounts
- ?Queries? maybe on the read side from the projections

## Liquidity use cases

### Low level API

| Command                | Description                                                | Resulting State Event               | Domain/Integration Event(s)  |
| ---------------------- | ---------------------------------------------------------- | ----------------------------------- | ---------------------------- |
| CreateLedgerCmd        | Create a new ledger for a given asset code                 | LedgerCreatedStateEvent             | (none)                       |
| CreateLedgerAccountCmd | Create a new account on a ledger                           | LedgerAccountCreatedStateEvent      | LedgerAccountCreatedEvent    |
| PostTransactionCmd     | Post a transaction between two accounts on the same ledger | LedgerTransactionRecordedStateEvent | LedgerTransactionPostedEvent |

### High level API

| Command                           | Description                                                                                        | Resulting State Event                                                              | Domain/Integration Event(s)                                         |
| --------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| CheckBalanceAndReserveTransferCmd | Check for available liquidity before reserving the transfer (payer clearing to suspense)           | LedgerTransactionRecordedStateEvent, or LedgerTransferRefusedStateEvent if refused | LedgerTransferReservedEvent, or TransferInsufficientFundsErrorEvent |
| ReserveTransferCmd                | Reserve transfer without checking for available liquidity                                          | LedgerTransactionRecordedStateEvent                                                | LedgerTransferReservedEvent                                         |
| CommitTransferCmd                 | Commit a reserved transfer (reverse suspention and transfer from payer clearing to payee clearing) | LedgerTransactionRecordedStateEvent x2                                             | TransferCommittedEvent                                              |
| RejectTransferCmd                 | Reject a reserved transfer (reverse suspention)                                                    | LedgerTransactionRecordedStateEvent                                                | TransferRejectedEvent                                               |

#### Repeated commands

Kafka can deliver a command again, so a transfer ID is used once. A repeat changes no balance, unless only the first half of a commit or reject was stored: then it stores the missing half.

- **Reserve, while the amount is held:** the reserved event is sent again. If the peer or the amount is different, it is refused instead.
- **Reserve, after a commit or a reject, or half of one:** nothing is sent.
- **Reserve, after a check-and-reserve was refused for low liquidity:** it is refused again, even if a deposit has made enough liquidity since. Its payment has failed, or fails now if the first refusal's event was lost (RHY-300). A refusal is stored as a `LedgerTransferRefusedStateEvent`, which moves no money.
- **Commit after a commit, or reject after a reject:** the success event is sent again.
- **Commit after a reject, or the other way round:** it fails, as nothing is held.

A ledger remembers its last 20,000 committed, rejected or refused transfers (`MAX_SETTLED_TRANSFERS`), also in its snapshots. A repeat from before those is handled as a new command, and makes the ledger forget the next one. So a replay of more transfers than that can move all of them again. The services that send and handle ledger commands take at most half that many messages at a time, so a restart stays within the limit. **Never set their consumer groups back further than that.**

That assumes one consumer per group:

- **`pal-ledger-command-handler-service`:** adding consumers doesn't weaken it. A ledger's commands are all in one partition, so one consumer handles them.
- **`pal-event-handler-service`:** each consumer can send its own last batches again. With more than one, lower its `batchSize` to match.
- **Other transfers count too.** If the ledger settles many transfers between a command and its repeat, they use up the same 20,000.

# Domain event VS Integration event logic

Today these Domain events are used as Integration events as well. We don't have the need to separate them at the moment. However, in the future, we may want to introduce a separate integration event stream for external BCs to consume, while keeping the domain events for internal purposes.

The trigger for this decision should be if we have the need map internal domain events to remove private data for the externally consumed events.
