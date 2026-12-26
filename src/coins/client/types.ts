import type {CustomLogger, LogLevelInput} from '../../helpers/logger';

/** Options that the Bitcoin and the Ethereum client share. */
export interface CoinClientOptions {
  /**
   * Time limit of a single request in milliseconds. Default: `10000`. When the
   * last usable endpoint answers with HTTP 429, the client waits up to 10 seconds
   * more before it sends the request again.
   */
  timeout?: number;
  /** Receives log lines. Default: `console`. */
  logger?: CustomLogger;
  /** Least important level to log, the same as in `AdamantApi`. Default: `log`. */
  logLevel?: LogLevelInput;
}

/** Balance of an address in the smallest unit of the coin or token. */
export interface CoinBalance {
  /** Coins that have the requested number of confirmations and are unspent. */
  confirmed: bigint;
  /** Coins that are on the way: received, but not yet confirmed enough. */
  pending: bigint;
}

export type TransferDirection = 'incoming' | 'outgoing';

export type TransferStatus = 'pending' | 'confirmed';

/**
 * What a transaction changed for one address. A transaction gives one transfer
 * at most, even when it pays the address several times.
 */
export interface CoinTransfer {
  txid: string;
  direction: TransferDirection;
  /**
   * Amount in the smallest unit, without the network fee. A transaction of an
   * address to itself is `outgoing` with the amount `0n`.
   */
  amount: bigint;
  /** `0` while pending. A transaction in the newest block has `1`. */
  confirmations: number;
  /** `null` while pending. */
  blockHeight: number | null;
  /** Unix time of the block in seconds. `null` while pending. */
  blockTime: number | null;
  status: TransferStatus;
}

/** Transfers of an address, newest first. */
export type TransferList = CoinTransfer[] & {
  /**
   * `true` when the list was cut: older transfers exist, or may exist, that it
   * does not contain. `slice`, `filter` and similar methods drop this property.
   */
  readonly truncated: boolean;
};

/** The secret that signs a transfer: a passphrase or a private key, not both. */
export type TransferSecret =
  | {
      /** ADAMANT passphrase. The key is derived like in `keys()`. */
      passphrase: string;
      privateKey?: undefined;
    }
  | {
      /** Private key in hex, as `keys()` returns it. */
      privateKey: string;
      passphrase?: undefined;
    };
