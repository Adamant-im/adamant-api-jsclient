import {erc20TokenMetadata} from '../../metadata/erc20';
import {eth} from '../ethWallet';
import type {
  CoinBalance,
  CoinClientOptions,
  TransferList,
  TransferSecret,
} from './types';

/** An ERC-20 token. The client identifies it by `contract`, never by `symbol`. */
export interface Erc20Token {
  symbol: string;
  /** Contract address. */
  contract: string;
  decimals: number;
}

/**
 * ERC-20 tokens from `adamant-wallets` by symbol. Contract addresses are in
 * lower case, like every address that the client returns.
 */
export const erc20Tokens = Object.fromEntries(
  Object.values(erc20TokenMetadata).map(({symbol, contract, decimals}) => [
    symbol,
    {symbol, contract: contract.toLowerCase(), decimals},
  ]),
) as Record<keyof typeof erc20TokenMetadata, Erc20Token>;

/** Public JSON-RPC nodes that answer without a key. */
const PUBLIC_NODES = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth.api.pocket.network',
  'https://public-eth.nownodes.io',
  'https://gateway.tenderly.co/public/mainnet',
];

/**
 * Default endpoints of `EthClient` in order of preference: the ones from
 * `adamant-wallets`, then public ones as a fallback.
 */
export const ethEndpoints: {
  readonly nodes: readonly string[];
  readonly indexers: readonly string[];
} = {
  nodes: [...eth.metadata.nodes, ...PUBLIC_NODES],
  indexers: eth.metadata.indexers,
};

export interface EthClientOptions extends CoinClientOptions {
  /**
   * JSON-RPC URLs in order of preference, a URL with an access key included. The
   * list replaces the default one, `ethEndpoints.nodes`.
   */
  nodes?: readonly string[];
  /**
   * [eth-indexer](https://github.com/Adamant-im/ETH-transactions-storage) URLs
   * in order of preference. Only `getTransfers` for ETH needs them. The list
   * replaces the default one, `ethEndpoints.indexers`.
   */
  indexers?: readonly string[];
  /**
   * Chain id that nodes must have and transactions are signed for. Default: `1`,
   * the main network. Other chains are for tests and have no default endpoints.
   */
  chainId?: number;
}

export interface EthTokenTransfer {
  /** Contract address of the token in lower case. */
  contract: string;
  from: string;
  to: string;
  /** Smallest unit of the token. */
  amount: bigint;
}

export interface EthTransaction {
  txid: string;
  /** `failed` when the transaction is in a block, but was reverted. */
  status: 'pending' | 'confirmed' | 'failed';
  /** `0` while pending. A transaction in the newest block has `1`. */
  confirmations: number;
  /** `null` while pending. */
  blockHeight: number | null;
  /** Unix time of the block in seconds. `null` while pending. */
  blockTime: number | null;
  /** Lower case. */
  from: string;
  /** Lower case. `null` when the transaction creates a contract. */
  to: string | null;
  /** ETH that the transaction itself sends, in wei. `0n` when it failed. */
  amount: bigint;
  nonce: number;
  /** Paid fee in wei. `null` while pending. */
  fee: bigint | null;
  /** ERC-20 transfers from the `Transfer` events of the receipt. */
  tokenTransfers: EthTokenTransfer[];
}

/** EIP-1559 fee. All values except `gasLimit` are in wei. */
export interface EthFee {
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Highest possible fee: `gasLimit * maxFeePerGas`. */
  maxFee: bigint;
}

export interface EthFeeOptions {
  /** Omit for ETH. */
  token?: Erc20Token;
  /**
   * With `from` and `to` the gas limit is the one `prepareTransfer` would use.
   * Without them it is an upper bound for a common transfer.
   */
  from?: string;
  to?: string;
  /** Default: `1n`. */
  amount?: bigint;
}

export type EthTransferOptions = TransferSecret & {
  /** An address in mixed case has to have a valid EIP-55 checksum. */
  to: string;
  /**
   * Smallest unit: wei, or the unit of the token. `max` sends the whole
   * balance, for ETH minus the highest possible fee.
   */
  amount: bigint | 'max';
  /** Omit for ETH. */
  token?: Erc20Token;
  /** Default: the next one of the account, pending transactions included. */
  nonce?: number;
  /** Highest fee in wei. A transfer that may need more is not signed. */
  maxFee?: bigint;
  /** Overrides the estimated gas limit and gas prices, one by one. */
  fee?: Partial<
    Pick<EthFee, 'gasLimit' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>
  >;
};

export interface PreparedEthTransfer {
  /** Save it together with `raw` before `broadcast(raw)`. */
  txid: string;
  /** Signed transaction in hex. */
  raw: string;
  nonce: number;
  /** What the recipient gets, in the smallest unit. */
  amount: bigint;
  /** Highest possible fee in wei. The paid fee is usually lower. */
  maxFee: bigint;
}

/**
 * Ethereum client with ERC-20 support: balance, transfers, fees, signing and
 * broadcasting.
 *
 * All amounts are `bigint` in the smallest unit. Every method rejects with a
 * `CoinError` when no endpoint gives a usable answer: a failed request is never
 * a zero balance or an empty list.
 */
export class EthClient {
  constructor(options: EthClientOptions = {}) {
    void options;
  }

  /** Height of the newest block. */
  async getHeight(): Promise<number> {
    throw new Error('Not implemented');
  }

  /**
   * Balance of an address, coins from contract calls included.
   *
   * `confirmed` is the balance in the block `latest - confirmations`, but never
   * more than the address still has now. `pending` is what came after it.
   *
   * @param options.token Omit for ETH.
   * @param options.confirmations Default: `12`. Most nodes keep the state of the
   *   last 128 blocks only, and answer with an error beyond them.
   */
  async getBalance(
    address: string,
    options: {token?: Erc20Token; confirmations?: number} = {},
  ): Promise<CoinBalance> {
    void [address, options];
    throw new Error('Not implemented');
  }

  /**
   * Successful transfers of an address that are in a block, newest first.
   *
   * With `token` they come from `Transfer` events, so transfers that a contract
   * made are included. Without `fromBlock` the last 50,000 blocks are searched
   * and `truncated` is `true`.
   *
   * Without `token` they are plain ETH transactions from the indexer. ETH that a
   * contract sent is not listed there, but `getBalance` counts it.
   *
   * @param options.token Omit for ETH.
   * @param options.fromBlock Oldest block to search.
   * @param options.limit Highest number of transfers. Default: `1000`.
   */
  async getTransfers(
    address: string,
    options: {token?: Erc20Token; fromBlock?: number; limit?: number} = {},
  ): Promise<TransferList> {
    void [address, options];
    throw new Error('Not implemented');
  }

  /** A transaction by its hash, or `null` when no endpoint knows it. */
  async getTransaction(hash: string): Promise<EthTransaction | null> {
    void hash;
    throw new Error('Not implemented');
  }

  /** Current fee of a transfer of ETH or a token. */
  async estimateFee(options: EthFeeOptions = {}): Promise<EthFee> {
    void options;
    throw new Error('Not implemented');
  }

  /**
   * Signs an EIP-1559 transfer without sending it. Save `txid`, `raw` and
   * `nonce`, then call `broadcast(raw)`: after a crash the same `raw` can be
   * broadcast again and pays only once.
   */
  async prepareTransfer(
    options: EthTransferOptions,
  ): Promise<PreparedEthTransfer> {
    void options;
    throw new Error('Not implemented');
  }

  /**
   * Sends a signed transaction and returns its hash. A transaction that the
   * network already knows is a success, so a repeated call is safe.
   */
  async broadcast(raw: string): Promise<string> {
    void raw;
    throw new Error('Not implemented');
  }
}
