/**
 * Bitcoin: deterministic P2PKH key and address derivation from an ADAMANT
 * passphrase, address validation, and a client for balances, transfers, fee
 * rates, signing, offline as well, and broadcasting.
 *
 * @module
 */

export {btc} from './btcWallet';
export {BtcClient} from './client/btcClient';
export type {
  BtcClientOptions,
  BtcCoin,
  BtcNetwork,
  BtcSignOptions,
  BtcTransaction,
  BtcTransactionPart,
  BtcTransferOptions,
  PreparedBtcTransfer,
} from './client/btcClient';
export {CoinError} from './client/errors';
export type {CoinErrorCode, EndpointFailure} from './client/errors';
export type {
  CoinBalance,
  CoinClientOptions,
  CoinTransfer,
  TransferDirection,
  TransferList,
  TransferSecret,
  TransferStatus,
} from './client/types';
