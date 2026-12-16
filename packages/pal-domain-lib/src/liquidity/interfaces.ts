import { LedgerSnapshotEvent, LedgerStateEvent } from './messages/events';
import {
  ILedgerAccountDto,
  ILedgerDto,
  ILedgerTransactionDto
} from 'pal-public-types-lib';

/*
repositories
*/
export interface ILedgerEventSourcingRepository {
  // for any events other than snapshot events
  //publishEvents(events: LedgerStateEvent[]): Promise<void>;

  // specific for snapshot events
  publishSnapshotEvent(events: LedgerSnapshotEvent[]): Promise<void>;

  fetchLastSnapshot(aggId: string): Promise<LedgerSnapshotEvent | null>;

  fetchStateEvents(
    aggId: string,
    partitionAndOffset?: { partition: number; offset: number }
  ): Promise<LedgerStateEvent[]>;
}

// What delivered packets have moved into and out of an account in total, at
// the ledger's scale.
export interface ILedgerAccountPacketTotals {
  accountId: string;
  packetsIn: string;
  packetsOut: string;
}

export interface ILedgerReadSideRepository {
  getAllLedgerIds(): Promise<string[]>;
  storeLedgers(ledgers: ILedgerDto[]): Promise<void>;
  fetchLedgers(ids: string[]): Promise<ILedgerDto[]>;

  storeLedgerAccounts(accounts: ILedgerAccountDto[]): Promise<void>;
  fetchLedgerAccounts(ids: string[]): Promise<ILedgerAccountDto[]>;

  storeLedgerTransactions(transactions: ILedgerTransactionDto[]): Promise<void>;

  // Takes clearing accounts. A delivered packet is the one transaction between
  // a peer's two clearing accounts: a reservation, and the entry that voids
  // it, go through the suspense account. Only transactions between accounts
  // in `clearingAccountIds` count, so both of a peer's have to be there.
  fetchPacketTotals(
    clearingAccountIds: string[]
  ): Promise<ILedgerAccountPacketTotals[]>;
}
