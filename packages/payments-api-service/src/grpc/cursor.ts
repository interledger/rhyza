import { SortOrder } from 'common-types-lib';

/**
 * The query a cursor was issued for. Each field changes which position a
 * boundary id refers to, so a cursor is only meaningful against the same set.
 */
export type CursorContext = {
  sortOrder: SortOrder;
  walletAddressId?: string;
  paymentIntentId?: string;
  /** Wallet address, or the key's x value when the client is a directed-identity key. */
  client?: string;
};
