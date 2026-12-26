import {erc20TokenMetadata} from '../../metadata/erc20';
import {eth} from '../ethWallet';
import {broadcastTo} from './broadcast';
import {type Endpoint, EndpointError, EndpointPool} from './endpoints';
import {CoinError} from './errors';
import {
  encodeBalanceOf,
  encodeTransfer,
  getTransactionHash,
  normalizeAddress,
  privateKeyToAddress,
  signTransaction,
  toWord,
  TRANSFER_TOPIC,
} from './ethTransaction';
import {callRpc} from './jsonRpc';
import {
  assertFeeLimit,
  checkAmount,
  checkCount,
  checkMaxFee,
  readPrivateKey,
} from './parameters';
import {
  httpError,
  invalidResponse,
  isSuccess,
  mapInTurn,
  parseJson,
  toArray,
  toInteger,
  toRecord,
} from './response';
import {toTransfer, toTransferList} from './transfers';
import type {
  CoinBalance,
  CoinClientOptions,
  CoinTransfer,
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

export interface EthClientOptions extends CoinClientOptions {
  /**
   * JSON-RPC URLs in order of preference, a URL with an access key included.
   * Only `signTransfer` works without nodes.
   */
  nodes?: readonly string[];
  /**
   * [eth-indexer](https://github.com/Adamant-im/ETH-transactions-storage) URLs
   * in order of preference. Only `getTransfers` for ETH needs them.
   */
  indexers?: readonly string[];
  /**
   * Chain id that nodes must have and transactions are signed for. Default: `1`,
   * the main network. Other chains are for tests.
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

export type EthSignOptions = TransferSecret & {
  /** An address in mixed case has to have a valid EIP-55 checksum. */
  to: string;
  /** Smallest unit: wei, or the unit of the token. */
  amount: bigint;
  /** Omit for ETH. */
  token?: Erc20Token;
  /** Number of the transaction in the account, as `getNonce` returns it. */
  nonce: number;
  /** Gas limit and gas prices, as `estimateFee` returns them. */
  fee: Pick<EthFee, 'gasLimit' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>;
  /** Highest fee in wei. A transfer that may need more is not signed. */
  maxFee?: bigint;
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

const MAINNET_CHAIN_ID = 1;
/** Blocks that an endpoint may be behind the others. */
const MAX_LAG = 5;
/** Blocks that the indexer may be behind the nodes: 20 minutes. */
const MAX_INDEXER_LAG = 100;
const DEFAULT_CONFIRMATIONS = 12;
const DEFAULT_TRANSFER_LIMIT = 1000;

/** Blocks to search for token transfers without `fromBlock`: a week. */
const DEFAULT_LOG_BLOCKS = 50_000;
/** Blocks per `eth_getLogs` request. It shrinks when a node refuses it. */
const LOG_WINDOW = 10_000;
const MAX_LOG_WINDOWS = 400;
const RE_LOG_WINDOW_REFUSED =
  /range|too (many|large|big)|more than|exceed|limited to|response size/i;
/**
 * Rows per request to the indexer, for a lower `limit` as well: its database
 * searches the whole table for a few rows, and the request runs into a timeout.
 */
const INDEXER_PAGE = 1000;

/** Gas of an ETH transfer to an account without code. */
const TRANSFER_GAS = 21_000n;
/** Upper bound for common tokens. USDT and USDC need about 65,000. */
const TOKEN_TRANSFER_GAS = 100_000n;
const GWEI = 1_000_000_000n;
const MIN_PRIORITY_FEE = GWEI / 100n;
/** A higher gas price is a broken endpoint. */
const MAX_GAS_PRICE = 100_000n * GWEI;
const FEE_HISTORY_BLOCKS = 10;

const RE_HASH = /^0x[0-9a-f]{64}$/i;
const RE_ADDRESS = /^0x[0-9a-f]{40}$/i;
/** A typed transaction, or a legacy one, which is an RLP list. */
const RE_RAW_TRANSACTION = /^0x(0[1-4]|[c-f][0-9a-f])([0-9a-f]{2})+$/i;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const EXECUTION_REVERTED = 3;

const toQuantity = (value: number | bigint) => `0x${value.toString(16)}`;

const readQuantity = (value: unknown, what: string): bigint => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) {
    throw invalidResponse(what);
  }

  return BigInt(value);
};

const readNumber = (value: unknown, what: string) =>
  toInteger(Number(readQuantity(value, what)), what);

const readAddress = (value: unknown) => {
  if (typeof value !== 'string' || !RE_ADDRESS.test(value)) {
    throw invalidResponse('address');
  }

  return value.toLowerCase();
};

const readHash = (value: unknown) => {
  if (typeof value !== 'string' || !RE_HASH.test(value)) {
    throw invalidResponse('transaction hash');
  }

  return value.toLowerCase();
};

const getBlockNumber = async (endpoint: Endpoint, timeout?: number) =>
  readNumber(
    await callRpc(endpoint, 'eth_blockNumber', [], timeout),
    'block number',
  );

const getBlockTime = async (endpoint: Endpoint, height: number) =>
  readNumber(
    toRecord(
      await callRpc(endpoint, 'eth_getBlockByNumber', [
        toQuantity(height),
        false,
      ]),
      'block',
    ).timestamp,
    'block time',
  );

const getNextNonce = async (endpoint: Endpoint, address: string) =>
  readNumber(
    await callRpc(endpoint, 'eth_getTransactionCount', [address, 'pending']),
    'nonce',
  );

/** Balance in a block: `latest` or a height. */
const getBalanceAt = async (
  endpoint: Endpoint,
  address: string,
  contract: string | undefined,
  block: number | 'latest',
): Promise<bigint> => {
  const tag = block === 'latest' ? block : toQuantity(block);

  if (!contract) {
    return readQuantity(
      await callRpc(endpoint, 'eth_getBalance', [address, tag]),
      'balance',
    );
  }

  const result = await callRpc(endpoint, 'eth_call', [
    {to: contract, data: encodeBalanceOf(address)},
    tag,
  ]);

  // An address without a contract answers with `0x`, which is no balance.
  if (typeof result !== 'string' || !RE_HASH.test(result)) {
    throw invalidResponse('token balance');
  }

  return BigInt(result);
};

/** ERC-20 transfer in an event log, or `null` for any other event. */
const readTransferLog = (value: unknown) => {
  const log = toRecord(value, 'event log');
  const topics = toArray(log.topics, 'event topics');

  // ERC-721 has the same event with the token id as the fourth topic.
  if (
    topics[0] !== TRANSFER_TOPIC ||
    topics.length !== 3 ||
    typeof log.data !== 'string' ||
    !RE_HASH.test(log.data)
  ) {
    return null;
  }

  const [from, to] = topics
    .slice(1)
    .map(topic => readAddress(`0x${String(topic).slice(26)}`));

  return {
    log,
    transfer: {
      contract: readAddress(log.address),
      from,
      to,
      amount: BigInt(log.data),
    },
  };
};

interface TokenActivity {
  received: bigint;
  sent: bigint;
  blockHeight: number;
  blockTime?: number;
  index: number;
}

const getGasPrices = async (endpoint: Endpoint) => {
  const history = toRecord(
    await callRpc(endpoint, 'eth_feeHistory', [
      toQuantity(FEE_HISTORY_BLOCKS),
      'latest',
      [50],
    ]),
    'fee history',
  );
  const readPrice = (value: unknown) => {
    const price = readQuantity(value, 'gas price');

    if (price > MAX_GAS_PRICE) {
      throw invalidResponse('gas price');
    }

    return price;
  };
  // The last entry is the base fee of the next block.
  const baseFee = readPrice(
    toArray(history.baseFeePerGas, 'base fees').slice(-1)[0],
  );
  const rewards = toArray(history.reward, 'priority fees')
    .map(reward => readPrice(toArray(reward, 'priority fees')[0]))
    .sort((a, b) => (a < b ? -1 : 1));
  const median = rewards[Math.floor(rewards.length / 2)] ?? 0n;
  const maxPriorityFeePerGas =
    median > MIN_PRIORITY_FEE ? median : MIN_PRIORITY_FEE;

  return {
    maxPriorityFeePerGas,
    // Stays valid while the base fee doubles.
    maxFeePerGas: 2n * baseFee + maxPriorityFeePerGas,
  };
};

interface EthCall {
  from: string;
  to: string;
  value?: string;
  data?: string;
}

/** Runs a call and turns a revert into an error that names the reason. */
const simulate = async (
  endpoint: Endpoint,
  method: 'eth_call' | 'eth_estimateGas',
  call: EthCall,
) => {
  try {
    return await callRpc(
      endpoint,
      method,
      method === 'eth_call' ? [call, 'latest'] : [call],
    );
  } catch (error) {
    if (
      error instanceof EndpointError &&
      (error.details.rpcCode === EXECUTION_REVERTED ||
        /\brevert/i.test(error.message))
    ) {
      throw new CoinError(
        'REVERTED',
        `The transfer would fail: ${error.message}`,
      );
    }
    if (
      error instanceof EndpointError &&
      /insufficient funds/i.test(error.message)
    ) {
      throw new CoinError(
        'INSUFFICIENT_FUNDS',
        `The sender cannot pay for the transfer: ${error.message}`,
      );
    }
    throw error;
  }
};

const estimateGasLimit = async (endpoint: Endpoint, call: EthCall) => {
  const gas = readQuantity(
    await simulate(endpoint, 'eth_estimateGas', call),
    'gas limit',
  );

  // The state may change before the transaction is in a block. A plain transfer
  // always needs the same gas.
  return gas === TRANSFER_GAS ? gas : (gas * 120n) / 100n;
};

const toCall = (
  from: string,
  to: string,
  amount: bigint,
  contract: string | undefined,
): EthCall =>
  contract
    ? {from, to: contract, data: encodeTransfer(to, amount)}
    : {from, to, value: toQuantity(amount)};

const readToken = (token: Erc20Token | undefined) =>
  token === undefined
    ? undefined
    : normalizeAddress(token?.contract, 'token.contract');

const readRecipient = (to: string, contract: string | undefined) => {
  const recipient = normalizeAddress(to, 'to');

  if (recipient === ZERO_ADDRESS || recipient === contract) {
    throw new CoinError(
      'INVALID_PARAMETER',
      '`to` is the zero address or the token contract: the coins would be lost',
    );
  }

  return recipient;
};

const readFee = (fee: EthTransferOptions['fee'] = {}) => {
  const {gasLimit, maxFeePerGas, maxPriorityFeePerGas} = fee;

  for (const value of [gasLimit, maxFeePerGas, maxPriorityFeePerGas]) {
    if (value !== undefined && (typeof value !== 'bigint' || value < 0n)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        '`fee` has to hold bigint values',
      );
    }
  }

  if (
    maxFeePerGas !== undefined &&
    maxPriorityFeePerGas !== undefined &&
    maxPriorityFeePerGas > maxFeePerGas
  ) {
    throw new CoinError(
      'INVALID_PARAMETER',
      '`maxPriorityFeePerGas` must not be above `maxFeePerGas`',
    );
  }

  return {gasLimit, maxFeePerGas, maxPriorityFeePerGas};
};

/**
 * Ethereum client with ERC-20 support: balance, transfers, fees, signing and
 * broadcasting. The library has no list of nodes or indexers: pass your own.
 * Without them only `signTransfer` works.
 *
 * All amounts are `bigint` in the smallest unit. Every method rejects with a
 * `CoinError` when no endpoint gives a usable answer: a failed request is never
 * a zero balance or an empty list.
 */
export class EthClient {
  readonly #chainId: number;
  readonly #nodes: EndpointPool;
  readonly #indexers: EndpointPool;

  constructor(options: EthClientOptions = {}) {
    const {
      chainId = MAINNET_CHAIN_ID,
      nodes = [],
      indexers = [],
      ...common
    } = options;
    checkCount('chainId', chainId, 1);

    const checkedNodes = new WeakSet<Endpoint>();

    this.#chainId = chainId;
    this.#nodes = new EndpointPool({
      ...common,
      label: 'ETH node',
      urls: nodes,
      maxLag: MAX_LAG,
      getHeight: async (endpoint, timeout) => {
        if (!checkedNodes.has(endpoint)) {
          const id = await callRpc(endpoint, 'eth_chainId', [], timeout);

          if (readNumber(id, 'chain id') !== chainId) {
            throw invalidResponse('the node serves another chain');
          }
          checkedNodes.add(endpoint);
        }

        return getBlockNumber(endpoint, timeout);
      },
    });
    this.#indexers = new EndpointPool({
      ...common,
      label: 'ETH indexer',
      urls: indexers,
      maxLag: MAX_INDEXER_LAG,
      getHeight: async (endpoint, timeout) =>
        this.#getIndexedHeight(endpoint, timeout),
    });
  }

  /** Height of the newest block. */
  async getHeight(): Promise<number> {
    return this.#nodes.run(endpoint => getBlockNumber(endpoint));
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
    const {token, confirmations = DEFAULT_CONFIRMATIONS} = options;
    const owner = normalizeAddress(address, 'address');
    const contract = readToken(token);
    checkCount('confirmations', confirmations, 0);

    return this.#nodes.run(async endpoint => {
      const latest = await getBlockNumber(endpoint);
      const [current, earlier] = await Promise.all(
        [latest, Math.max(latest - confirmations, 0)].map(height =>
          getBalanceAt(endpoint, owner, contract, height),
        ),
      );
      const confirmed = earlier < current ? earlier : current;

      return {confirmed, pending: current - confirmed};
    });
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
    const {token, fromBlock, limit = DEFAULT_TRANSFER_LIMIT} = options;
    const owner = normalizeAddress(address, 'address');
    const contract = readToken(token);
    checkCount('limit', limit, 1);
    if (fromBlock !== undefined) {
      checkCount('fromBlock', fromBlock, 0);
    }

    return contract
      ? this.#nodes.run(endpoint =>
          this.#getTokenTransfers(endpoint, owner, contract, limit, fromBlock),
        )
      : this.#getEthTransfers(owner, limit, fromBlock);
  }

  /** A transaction by its hash, or `null` when no endpoint knows it. */
  async getTransaction(hash: string): Promise<EthTransaction | null> {
    if (typeof hash !== 'string' || !RE_HASH.test(hash)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        '`hash` has to be 0x and 64 hex characters',
      );
    }

    return this.#nodes.find(endpoint =>
      this.#readTransaction(endpoint, hash.toLowerCase()),
    );
  }

  /**
   * Nonce of the next transaction of an address, pending ones included. A
   * transfer that was signed but not sent is unknown to the nodes.
   */
  async getNonce(address: string): Promise<number> {
    const owner = normalizeAddress(address, 'address');

    return this.#nodes.run(endpoint => getNextNonce(endpoint, owner));
  }

  /** Current fee of a transfer of ETH or a token. */
  async estimateFee(options: EthFeeOptions = {}): Promise<EthFee> {
    const {token, from, to, amount = 1n} = options;
    const contract = readToken(token);
    checkAmount(amount);
    if ((from === undefined) !== (to === undefined)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        '`from` and `to` are only useful together',
      );
    }

    const call =
      from !== undefined && to !== undefined
        ? toCall(
            normalizeAddress(from, 'from'),
            readRecipient(to, contract),
            amount,
            contract,
          )
        : undefined;

    return this.#nodes.run(async endpoint => {
      const [prices, gasLimit] = await Promise.all([
        getGasPrices(endpoint),
        call
          ? estimateGasLimit(endpoint, call)
          : contract
            ? TOKEN_TRANSFER_GAS
            : TRANSFER_GAS,
      ]);

      return {gasLimit, ...prices, maxFee: gasLimit * prices.maxFeePerGas};
    });
  }

  /**
   * Signs an EIP-1559 transfer without sending it. Save `txid`, `raw` and
   * `nonce`, then call `broadcast(raw)`: after a crash the same `raw` can be
   * broadcast again and pays only once.
   */
  async prepareTransfer(
    options: EthTransferOptions,
  ): Promise<PreparedEthTransfer> {
    const {
      amount: requested,
      nonce: requestedNonce,
      maxFee: feeLimit,
    } = options;
    const {from, to, contract, sign} = this.#readTransfer(options);
    const custom = readFee(options.fee);
    if (requested !== 'max') {
      checkAmount(requested);
    }
    if (requestedNonce !== undefined) {
      checkCount('nonce', requestedNonce, 0);
    }

    return this.#nodes.run(async endpoint => {
      const [nonce, prices, ethBalance, tokenBalance] = await Promise.all([
        requestedNonce ?? getNextNonce(endpoint, from),
        getGasPrices(endpoint),
        getBalanceAt(endpoint, from, undefined, 'latest'),
        contract ? getBalanceAt(endpoint, from, contract, 'latest') : 0n,
      ]);

      const assertCovers = (
        balance: bigint,
        needed: bigint,
        unit: string,
        purpose: string,
      ) => {
        if (balance < needed) {
          throw new CoinError(
            'INSUFFICIENT_FUNDS',
            `The balance of ${balance} ${unit} does not cover ${purpose} of ${needed} ${unit}`,
          );
        }
      };

      const isMax = requested === 'max';
      const wanted = isMax ? 1n : requested;
      let amount = isMax ? tokenBalance : requested;

      if (contract) {
        assertCovers(tokenBalance, wanted, 'token units', 'the amount');
        await this.#simulateTokenTransfer(
          endpoint,
          toCall(from, to, amount, contract),
        );
      } else {
        assertCovers(ethBalance, wanted, 'wei', 'the amount');
      }

      const gasLimit =
        custom.gasLimit ??
        (await estimateGasLimit(
          endpoint,
          toCall(from, to, contract ? amount : wanted, contract),
        ));
      const maxFeePerGas = custom.maxFeePerGas ?? prices.maxFeePerGas;
      const priorityFee =
        custom.maxPriorityFeePerGas ?? prices.maxPriorityFeePerGas;
      const maxFee = gasLimit * maxFeePerGas;

      assertFeeLimit(maxFee, feeLimit, 'wei');

      if (contract) {
        assertCovers(ethBalance, maxFee, 'wei', 'the fee');
      } else {
        assertCovers(ethBalance, wanted + maxFee, 'wei', 'the amount and fee');
        amount = isMax ? ethBalance - maxFee : amount;
      }

      return sign({
        nonce,
        amount,
        gasLimit,
        maxFeePerGas,
        maxPriorityFeePerGas:
          priorityFee < maxFeePerGas ? priorityFee : maxFeePerGas,
      });
    });
  }

  /**
   * Signs an EIP-1559 transfer offline: it asks no node, so the client needs
   * none. Get `nonce` and `fee` from `getNonce` and `estimateFee`, on another
   * machine if you like, and send the result with `broadcast`.
   *
   * Unlike `prepareTransfer` it cannot check the balance, nor whether the token
   * contract accepts the transfer. A transfer that fails in a block costs its
   * fee.
   */
  signTransfer(options: EthSignOptions): PreparedEthTransfer {
    const {amount, nonce, maxFee: feeLimit} = options;
    const {sign} = this.#readTransfer(options);
    const {gasLimit, maxFeePerGas, maxPriorityFeePerGas} = readFee(options.fee);
    checkAmount(amount);
    checkCount('nonce', nonce, 0);
    if (
      gasLimit === undefined ||
      maxFeePerGas === undefined ||
      maxPriorityFeePerGas === undefined
    ) {
      throw new CoinError(
        'INVALID_PARAMETER',
        '`fee` needs `gasLimit`, `maxFeePerGas` and `maxPriorityFeePerGas`',
      );
    }
    assertFeeLimit(gasLimit * maxFeePerGas, feeLimit, 'wei');

    return sign({nonce, amount, gasLimit, maxFeePerGas, maxPriorityFeePerGas});
  }

  /**
   * Sends a signed transaction and returns its hash. A transaction that the
   * network already knows is a success, so a repeated call is safe.
   */
  async broadcast(raw: string): Promise<string> {
    if (typeof raw !== 'string' || !RE_RAW_TRANSACTION.test(raw)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        '`raw` is not an Ethereum transaction in hex',
      );
    }

    const txid = getTransactionHash(Buffer.from(raw.slice(2), 'hex'));

    return broadcastTo({
      txid,
      pool: this.#nodes,
      send: endpoint => callRpc(endpoint, 'eth_sendRawTransaction', [raw]),
      isKnown: async () => (await this.getTransaction(txid)) !== null,
    });
  }

  /** Checks what `prepareTransfer` and `signTransfer` have in common. */
  #readTransfer(
    options: TransferSecret &
      Pick<EthTransferOptions, 'to' | 'token' | 'maxFee'>,
  ) {
    const privateKey = readPrivateKey(
      options,
      passphrase => eth.keys(passphrase).privateKey,
    );
    const contract = readToken(options.token);
    const to = readRecipient(options.to, contract);
    checkMaxFee(options.maxFee);

    return {
      from: privateKeyToAddress(privateKey),
      to,
      contract,
      sign: ({
        amount,
        ...details
      }: {
        nonce: number;
        amount: bigint;
        gasLimit: bigint;
        maxFeePerGas: bigint;
        maxPriorityFeePerGas: bigint;
      }): PreparedEthTransfer => ({
        ...signTransaction(
          {
            ...details,
            chainId: this.#chainId,
            to: contract ?? to,
            value: contract ? 0n : amount,
            data: contract ? encodeTransfer(to, amount) : '0x',
          },
          privateKey,
        ),
        nonce: details.nonce,
        amount,
        maxFee: details.gasLimit * details.maxFeePerGas,
      }),
    };
  }

  /** Tokens such as USDT return nothing, others return `false` for a failure. */
  async #simulateTokenTransfer(endpoint: Endpoint, call: EthCall) {
    const result = await simulate(endpoint, 'eth_call', call);

    if (typeof result !== 'string' || !/^0x([0-9a-f]{64})*$/i.test(result)) {
      throw invalidResponse('result of a token transfer');
    }

    if (result !== '0x' && BigInt(result.slice(0, 66)) === 0n) {
      throw new CoinError(
        'REVERTED',
        'The transfer would fail: the token contract returns false',
      );
    }
  }

  async #readTransaction(
    endpoint: Endpoint,
    hash: string,
  ): Promise<EthTransaction | null> {
    const [latest, found, receiptFound] = await Promise.all([
      getBlockNumber(endpoint),
      callRpc(endpoint, 'eth_getTransactionByHash', [hash]),
      callRpc(endpoint, 'eth_getTransactionReceipt', [hash]),
    ]);

    if (found === null) {
      return null;
    }

    const transaction = toRecord(found, 'transaction');
    if (readHash(transaction.hash) !== hash) {
      throw invalidResponse('another transaction');
    }

    const common = {
      txid: hash,
      from: readAddress(transaction.from),
      to: transaction.to ? readAddress(transaction.to) : null,
      nonce: readNumber(transaction.nonce, 'nonce'),
    };
    const value = readQuantity(transaction.value, 'amount');

    if (receiptFound === null) {
      if (transaction.blockNumber) {
        throw invalidResponse('no receipt of a transaction in a block');
      }

      return {
        ...common,
        status: 'pending',
        confirmations: 0,
        blockHeight: null,
        blockTime: null,
        amount: value,
        fee: null,
        tokenTransfers: [],
      };
    }

    const receipt = toRecord(receiptFound, 'receipt');
    const isSuccessful = readQuantity(receipt.status, 'status') === 1n;
    const blockHeight = readNumber(receipt.blockNumber, 'block number');

    return {
      ...common,
      status: isSuccessful ? 'confirmed' : 'failed',
      confirmations: Math.max(latest - blockHeight, 0) + 1,
      blockHeight,
      blockTime: await getBlockTime(endpoint, blockHeight),
      amount: isSuccessful ? value : 0n,
      fee:
        readQuantity(receipt.gasUsed, 'used gas') *
        readQuantity(receipt.effectiveGasPrice, 'gas price'),
      tokenTransfers: toArray(receipt.logs, 'event logs').flatMap(
        log => readTransferLog(log)?.transfer ?? [],
      ),
    };
  }

  async #getTokenTransfers(
    endpoint: Endpoint,
    owner: string,
    contract: string,
    limit: number,
    fromBlock?: number,
  ): Promise<TransferList> {
    const latest = await getBlockNumber(endpoint);
    const oldest = fromBlock ?? Math.max(latest - DEFAULT_LOG_BLOCKS + 1, 0);
    const activity = new Map<string, TokenActivity>();
    const topic = `0x${toWord(owner)}`;
    let window = LOG_WINDOW;
    let to = latest;

    const addLogs = (logs: unknown) => {
      for (const value of toArray(logs, 'event logs')) {
        const entry = readTransferLog(value);

        if (!entry || entry.transfer.contract !== contract) {
          throw invalidResponse('another event');
        }

        const {log, transfer} = entry;
        const txid = readHash(log.transactionHash);
        const known = activity.get(txid) ?? {
          received: 0n,
          sent: 0n,
          blockHeight: readNumber(log.blockNumber, 'block number'),
          blockTime: log.blockTimestamp
            ? readNumber(log.blockTimestamp, 'block time')
            : undefined,
          index: readNumber(log.transactionIndex, 'transaction index'),
        };

        activity.set(txid, known);
        if (transfer.from !== owner && transfer.to !== owner) {
          throw invalidResponse('a transfer of another address');
        }

        // A transfer to itself is in the answers to both requests, and changes
        // nothing.
        if (transfer.from !== transfer.to) {
          known[transfer.to === owner ? 'received' : 'sent'] += transfer.amount;
        }
      }
    };

    for (
      let requests = 0;
      to >= oldest && activity.size <= limit && requests < MAX_LOG_WINDOWS;
      requests += 1
    ) {
      const from = Math.max(to - window + 1, oldest);
      const getLogs = (topics: (string | null)[]) =>
        callRpc(endpoint, 'eth_getLogs', [
          {
            address: contract,
            topics: [TRANSFER_TOPIC, ...topics],
            fromBlock: toQuantity(from),
            toBlock: toQuantity(to),
          },
        ]);

      try {
        const logs = await Promise.all([
          getLogs([null, topic]),
          getLogs([topic]),
        ]);
        logs.forEach(addLogs);
        to = from - 1;
      } catch (error) {
        const size = to - from + 1;

        if (
          !(error instanceof EndpointError) ||
          error.kind !== 'refused' ||
          !RE_LOG_WINDOW_REFUSED.test(error.message) ||
          size === 1
        ) {
          throw error;
        }
        window = Math.ceil(size / 2);
      }
    }

    const entries = [...activity]
      .sort(
        ([, a], [, b]) => b.blockHeight - a.blockHeight || b.index - a.index,
      )
      .slice(0, limit);
    const times = new Map(
      await mapInTurn(
        [
          ...new Map(
            entries.map(([, {blockHeight, blockTime}]) => [
              blockHeight,
              blockTime,
            ]),
          ),
        ],
        async ([height, time]): Promise<[number, number]> => [
          height,
          time ?? (await getBlockTime(endpoint, height)),
        ],
      ),
    );
    const isSearched = to < oldest && (fromBlock !== undefined || oldest === 0);

    return toTransferList(
      entries.map(([txid, {received, sent, blockHeight}]) =>
        toTransfer({
          txid,
          received,
          sent,
          confirmations: Math.max(latest - blockHeight, 0) + 1,
          blockHeight,
          blockTime: times.get(blockHeight) as number,
          status: 'confirmed',
        }),
      ),
      !isSearched || activity.size > limit,
    );
  }

  async #getEthTransfers(
    owner: string,
    limit: number,
    fromBlock: number | undefined,
  ): Promise<TransferList> {
    const {hashes, height, isCut} = await this.#indexers.run(async endpoint => {
      const indexed = await this.#getIndexedHeight(endpoint);
      const rows = (
        await Promise.all(
          ['txfrom', 'txto'].map(column =>
            this.#getIndexedTransfers(
              endpoint,
              column,
              owner,
              limit,
              fromBlock,
            ),
          ),
        )
      )
        .flat()
        .sort((a, b) => b.block - a.block);
      // A transaction to itself is in both answers.
      const unique = [...new Set(rows.map(({txhash}) => txhash))];

      return {
        hashes: unique.slice(0, limit),
        height: indexed,
        isCut: unique.length > limit,
      };
    });

    const latest = await this.getHeight();
    if (latest - height > MAX_INDEXER_LAG) {
      throw new CoinError(
        'UNAVAILABLE',
        `The ETH indexers are ${latest - height} blocks behind the nodes`,
      );
    }

    // The indexer also lists failed transactions, so nodes have the last word.
    const transactions = await mapInTurn(hashes, hash =>
      this.getTransaction(hash),
    );
    const transfers = transactions.flatMap((transaction): CoinTransfer[] => {
      if (transaction?.status !== 'confirmed') {
        return [];
      }

      const {from, to, amount, status, ...block} = transaction;

      return [
        toTransfer({
          ...block,
          status,
          received: to === owner ? amount : 0n,
          sent: from === owner ? amount : 0n,
        }),
      ];
    });

    return toTransferList(transfers, isCut);
  }

  async #getIndexedHeight(endpoint: Endpoint, timeout?: number) {
    const response = await endpoint.request({path: '/max_block', timeout});

    if (!isSuccess(response)) {
      throw httpError(endpoint, response);
    }

    const [row] = toArray(parseJson(response.body), 'indexed height');

    return toInteger(toRecord(row, 'indexed height').max, 'indexed height');
  }

  /** ETH transactions, newest first. More than `limit` when there are more. */
  async #getIndexedTransfers(
    endpoint: Endpoint,
    column: string,
    owner: string,
    limit: number,
    fromBlock: number | undefined,
  ) {
    const rows: {txhash: string; block: number; time: number}[] = [];

    while (rows.length <= limit) {
      const last = rows[rows.length - 1];
      const response = await endpoint.request({
        path: '/ethtxs',
        query: {
          select: 'time,block,txhash',
          [column]: `eq.${owner}`,
          contract_to: 'eq.',
          order: 'time.desc,txhash.desc',
          limit: String(INDEXER_PAGE),
          ...(fromBlock !== undefined && {block: `gte.${fromBlock}`}),
          ...(last && {
            or: `(time.lt.${last.time},and(time.eq.${last.time},txhash.lt.${last.txhash}))`,
          }),
        },
      });

      if (!isSuccess(response)) {
        throw httpError(endpoint, response);
      }

      const page = toArray(parseJson(response.body), 'transactions').map(
        value => {
          const row = toRecord(value, 'transaction');

          return {
            txhash: readHash(row.txhash),
            block: toInteger(row.block, 'block number'),
            time: toInteger(row.time, 'block time'),
          };
        },
      );

      // A short page may be a limit of the server, only an empty one is the end.
      if (!page.length) {
        break;
      }
      rows.push(...page);
    }

    return rows;
  }
}
