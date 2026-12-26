import {btc} from '../btcWallet';
import type {
  CoinBalance,
  CoinClientOptions,
  TransferList,
  TransferSecret,
} from './types';

/** Public Esplora APIs that answer without a key. */
const PUBLIC_INDEXERS = [
  'https://blockstream.info/api',
  'https://mempool.space/api',
  'https://mempool.emzy.de/api',
  'https://btcscan.org/api',
];

/**
 * Default endpoints of `BtcClient` in order of preference: the ones from
 * `adamant-wallets`, then public ones as a fallback.
 */
export const btcEndpoints: {
  readonly indexers: readonly string[];
  readonly nodes: readonly string[];
} = {
  indexers: [...btc.metadata.indexers, ...PUBLIC_INDEXERS],
  nodes: btc.metadata.nodes,
};

export type BtcNetwork = 'mainnet' | 'testnet' | 'regtest';

export interface BtcClientOptions extends CoinClientOptions {
  /**
   * Esplora API base URLs in order of preference, such as
   * `https://blockstream.info/api`. The list replaces the default one,
   * `btcEndpoints.indexers`.
   */
  indexers?: readonly string[];
  /**
   * bitcoind JSON-RPC URLs in order of preference. They back up the indexers for
   * the height, fee rates and broadcasting. The list replaces the default one,
   * `btcEndpoints.nodes`. Pass `[]` to use indexers only.
   */
  nodes?: readonly string[];
  /**
   * Default: `mainnet`. The other networks are for tests and have no default
   * endpoints. `btc.keys()` always returns the mainnet address.
   */
  network?: BtcNetwork;
}

export interface BtcTransactionPart {
  /** `null` for a script without an address, such as `OP_RETURN`. */
  address: string | null;
  /** Satoshi. */
  amount: bigint;
}

export interface BtcTransaction {
  txid: string;
  status: 'pending' | 'confirmed';
  /** `0` while pending. A transaction in the newest block has `1`. */
  confirmations: number;
  /** `null` while pending. */
  blockHeight: number | null;
  /** Unix time of the block in seconds. `null` while pending. */
  blockTime: number | null;
  /** Satoshi. */
  fee: bigint;
  /** Empty for a coinbase transaction. */
  inputs: BtcTransactionPart[];
  outputs: BtcTransactionPart[];
}

export type BtcTransferOptions = TransferSecret & {
  /** P2PKH, P2SH, P2WPKH, P2WSH or P2TR address. */
  to: string;
  /** Satoshi, or `max` to send all confirmed coins minus the fee. */
  amount: bigint | 'max';
  /** Satoshi per virtual byte. Default: `getFeeRate()`. */
  feeRate?: number;
  /** Highest fee in satoshi. A transfer that needs more is not signed. */
  maxFee?: bigint;
  /** Confirmations a coin needs to be spent. Default: `1`. */
  confirmations?: number;
};

export interface PreparedBtcTransfer {
  /** Save it together with `raw` before `broadcast(raw)`. */
  txid: string;
  /** Signed transaction in hex. */
  raw: string;
  /** What the recipient gets, in satoshi. */
  amount: bigint;
  /** Satoshi. */
  fee: bigint;
}

/**
 * Bitcoin client: balance, transfers, fee rates, signing and broadcasting.
 *
 * All amounts are `bigint` in satoshi. Every method rejects with a `CoinError`
 * when no endpoint gives a usable answer: a failed request is never an empty
 * balance or an empty list.
 */
export class BtcClient {
  constructor(options: BtcClientOptions = {}) {
    void options;
  }

  /** Height of the newest block. */
  async getHeight(): Promise<number> {
    throw new Error('Not implemented');
  }

  /**
   * Unspent coins of an address. Coins with `confirmations` or more are
   * `confirmed`, the others `pending`. Coins that a pending transaction already
   * spends are in neither of them.
   *
   * @param options.confirmations Default: `1`.
   */
  async getBalance(
    address: string,
    options: {confirmations?: number} = {},
  ): Promise<CoinBalance> {
    void [address, options];
    throw new Error('Not implemented');
  }

  /**
   * Incoming and outgoing transfers of an address, newest first, pending ones
   * included. The history is complete unless `truncated` is `true`.
   *
   * @param options.limit Highest number of transfers. Default: `1000`.
   */
  async getTransfers(
    address: string,
    options: {limit?: number} = {},
  ): Promise<TransferList> {
    void [address, options];
    throw new Error('Not implemented');
  }

  /** A transaction by its id, or `null` when no endpoint knows it. */
  async getTransaction(txid: string): Promise<BtcTransaction | null> {
    void txid;
    throw new Error('Not implemented');
  }

  /**
   * Fee rate in satoshi per virtual byte for a confirmation within
   * `targetBlocks`. Never below `1`, which every node relays.
   *
   * @param options.targetBlocks Default: `3`.
   */
  async getFeeRate(options: {targetBlocks?: number} = {}): Promise<number> {
    void options;
    throw new Error('Not implemented');
  }

  /**
   * Signs a transfer without sending it. Save `txid` and `raw`, then call
   * `broadcast(raw)`: after a crash the same `raw` can be broadcast again and
   * pays only once.
   */
  async prepareTransfer(
    options: BtcTransferOptions,
  ): Promise<PreparedBtcTransfer> {
    void options;
    throw new Error('Not implemented');
  }

  /**
   * Sends a signed transaction and returns its id. A transaction that the
   * network already knows is a success, so a repeated call is safe.
   */
  async broadcast(raw: string): Promise<string> {
    void raw;
    throw new Error('Not implemented');
  }
}
