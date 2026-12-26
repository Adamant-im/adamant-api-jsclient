/**
 * Bitcoin: deterministic P2PKH key and address derivation from an ADAMANT
 * passphrase, address validation, and a client for balances, transfers, fee
 * rates, signing and broadcasting.
 *
 * @module
 */

export {btc} from './btcWallet';
export {BtcClient, btcEndpoints} from './client/btcClient';
export type {
  BtcClientOptions,
  BtcNetwork,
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
