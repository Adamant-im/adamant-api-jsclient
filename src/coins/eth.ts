/**
 * Ethereum: deterministic key and address derivation from an ADAMANT
 * passphrase, address validation, and a client for balances, transfers, fees,
 * signing, offline as well, and broadcasting of ETH and ERC-20 tokens.
 *
 * @module
 */

export {eth} from './ethWallet';
export {EthClient, erc20Tokens} from './client/ethClient';
export type {
  Erc20Token,
  EthClientOptions,
  EthFee,
  EthFeeOptions,
  EthSignOptions,
  EthTokenTransfer,
  EthTransaction,
  EthTransferOptions,
  PreparedEthTransfer,
} from './client/ethClient';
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
