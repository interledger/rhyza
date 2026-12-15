export interface ILedgerDto {
  id: string;
  version: string;
  assetScale: number;
}

// must align with ILedgerAccount in domain

export interface ILedgerAccountDto {
  id: string;
  type:
    | 'ASSET_LIQUIDITY_ACCOUNT'
    | 'PEER_LIQUIDITY_ACCOUNT'
    | 'PEER_CLEARING_ACCOUNT'
    | 'ASE_LIQUIDITY_ACCOUNT'
    | 'ASE_CLEARING_ACCOUNT'
    | 'SUSPENSE_ACCOUNT';
  name: string;
  assetCode: string;
  assetDisplayScale: number;
  debitedAmount: string;
  creditedAmount: string;
  // for a peer account this is the peer id
  peerId?: string;
}

// Amounts are exact, at amountScale (the ledger's own scale)
export interface ILedgerAccountTotalsDto {
  accountId: string;
  type: ILedgerAccountDto['type'];
  assetCode: string;
  amountScale: number;
  // credited less debited, pending reservations included
  balance: string;
  // delivered packets only
  packetsIn: string;
  packetsOut: string;
}

// must align with ILedgerTransaction in domain
export interface ILedgerTransactionDto {
  id: string;
  originatingCommandName: string;
  debitedAccountId: string;
  creditedAccountId: string;
  amount: string;
  amountScale: number;
  timestamp: number;
  externalId?: string; // external liquidity id
  isReservation: boolean;
  voidsReservation: boolean;
  peerId: string;
  transferId?: string; //transferId for non-liquidity transaction
}
