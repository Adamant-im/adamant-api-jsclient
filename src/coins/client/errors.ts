/**
 * Reason of a {@link CoinError}:
 *
 * - `INVALID_PARAMETER`: an argument is wrong. Nothing was sent.
 * - `NOT_CONFIGURED`: the client was created without the nodes or the indexers
 *   that the method needs. Nothing was sent.
 * - `INSUFFICIENT_FUNDS`: the coins do not cover the amount and the fee.
 * - `DUST`: the amount is too small for the network to relay it.
 * - `FEE_LIMIT_EXCEEDED`: the fee is above `maxFee`. Nothing was signed.
 * - `TRANSACTION_TOO_LARGE`: the transfer needs too many inputs for one
 *   transaction.
 * - `REVERTED`: the token contract or the recipient refuses the transfer. Nothing
 *   was signed.
 * - `REJECTED`: every endpoint that received the transaction refused it, and
 *   none of them knows it.
 * - `UNAVAILABLE`: no endpoint gave a usable answer. After `broadcast` the
 *   outcome is unknown: broadcast the same `raw` again.
 */
export type CoinErrorCode =
  | 'INVALID_PARAMETER'
  | 'NOT_CONFIGURED'
  | 'INSUFFICIENT_FUNDS'
  | 'DUST'
  | 'FEE_LIMIT_EXCEEDED'
  | 'TRANSACTION_TOO_LARGE'
  | 'REVERTED'
  | 'REJECTED'
  | 'UNAVAILABLE';

/** Why one endpoint gave no usable answer. */
export interface EndpointFailure {
  /** Host of the endpoint. The rest of the URL may hold an access key. */
  host: string;
  reason: string;
}

/**
 * Every expected failure of a coin client. The message and the properties never
 * contain a passphrase, a private key, or more of an endpoint than its host.
 */
export class CoinError extends Error {
  readonly name = 'CoinError';
  readonly code: CoinErrorCode;
  /** Set for `UNAVAILABLE` and `REJECTED`. */
  readonly failures: readonly EndpointFailure[];

  constructor(
    code: CoinErrorCode,
    message: string,
    failures: readonly EndpointFailure[] = [],
  ) {
    super(message);
    this.code = code;
    this.failures = failures;
  }
}
