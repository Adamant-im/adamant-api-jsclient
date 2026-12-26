import type {CoinTransfer, TransferList} from './types';

/** Transfer of one address from what it received and sent in a transaction. */
export const toTransfer = ({
  received,
  sent,
  ...transaction
}: Omit<CoinTransfer, 'direction' | 'amount'> & {
  received: bigint;
  sent: bigint;
}): CoinTransfer => {
  const {txid, confirmations, blockHeight, blockTime, status} = transaction;
  const change = received - sent;

  return {
    txid,
    direction: change > 0n ? 'incoming' : 'outgoing',
    amount: change > 0n ? change : -change,
    confirmations,
    blockHeight,
    blockTime,
    status,
  };
};

export const toTransferList = (
  transfers: CoinTransfer[],
  truncated: boolean,
): TransferList =>
  // Not enumerable, so the list still compares and prints as an array.
  Object.defineProperty(transfers, 'truncated', {
    value: truncated,
  }) as TransferList;
