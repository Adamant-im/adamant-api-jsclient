import * as bitcoin from 'bitcoinjs-lib';

import {hasOwnProperty} from '../../helpers/utils';
import {btc} from '../btcWallet';
import {broadcastTo} from './broadcast';
import {
  findBlockHash,
  getIndexerHeight,
  type IndexedCoin,
  listCoins,
  listTransactions,
} from './btcIndexer';
import {
  estimateFeeRate,
  findTransaction,
  getNodeHeight,
  getRawTransaction,
  getUnspentOutputs,
  readTransaction,
} from './btcNode';
import {
  addressToScript,
  createSigner,
  getTransactionId,
  planTransfer,
  readCoin,
  scriptToAddress,
  signTransfer,
  type SpendableCoin,
  type TransferPlan,
  type Utxo,
} from './btcTransaction';
import {type Endpoint, EndpointPool} from './endpoints';
import {CoinError} from './errors';
import {callRpc} from './jsonRpc';
import {
  assertFeeLimit,
  checkAmount,
  checkCount,
  checkMaxFee,
  readPrivateKey,
} from './parameters';
import {invalidResponse, mapInTurn} from './response';
import {toTransfer, toTransferList} from './transfers';
import type {
  CoinBalance,
  CoinClientOptions,
  TransferList,
  TransferSecret,
} from './types';

export type BtcNetwork = 'mainnet' | 'testnet' | 'regtest';

const NETWORKS: Record<
  BtcNetwork,
  {parameters: bitcoin.Network; chain: string}
> = {
  mainnet: {parameters: bitcoin.networks.bitcoin, chain: 'main'},
  testnet: {parameters: bitcoin.networks.testnet, chain: 'test'},
  regtest: {parameters: bitcoin.networks.regtest, chain: 'regtest'},
};

/** Blocks that an endpoint may be behind the others. */
const MAX_LAG = 2;
const DEFAULT_TARGET_BLOCKS = 3;
const DEFAULT_TRANSFER_LIMIT = 1000;
/** Every node relays it. Lower rates only reach a part of the network. */
const MIN_FEE_RATE = 1;
/** A higher rate is a mistake or a broken endpoint. */
const MAX_FEE_RATE = 5000;

const RE_TXID = /^[0-9a-f]{64}$/i;

export interface BtcClientOptions extends CoinClientOptions {
  /**
   * Bitcoin Core JSON-RPC URLs in order of preference. Everything that a node
   * can answer comes from them: the height, fee rates, coins, transactions and
   * broadcasting. Only `signTransfer` works without nodes.
   */
  nodes?: readonly string[];
  /**
   * Esplora API base URLs in order of preference, such as
   * `https://blockstream.info/api`. They only fill the gaps of the nodes: which
   * coins and transactions an address has, and which block holds a transaction.
   */
  indexers?: readonly string[];
  /**
   * Default: `mainnet`. The other networks are for tests. `btc.keys()` always
   * returns the mainnet address.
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

/** An unspent coin (UTXO) with everything that is needed to spend it offline. */
export interface BtcCoin {
  txid: string;
  /** Number of the output in the transaction. */
  vout: number;
  /** Satoshi. */
  amount: bigint;
  confirmations: number;
  /** Complete transaction `txid` in hex. It proves the amount of the coin. */
  rawTransaction: string;
}

export type BtcSignOptions = TransferSecret & {
  /** P2PKH, P2SH, P2WPKH, P2WSH or P2TR address. */
  to: string;
  /** Satoshi, or `max` to send all `coins` minus the fee. */
  amount: bigint | 'max';
  /**
   * Coins to choose from, as `getCoins` returns them. The id and the amount of a
   * coin are read from `rawTransaction`.
   */
  coins: readonly Pick<BtcCoin, 'vout' | 'rawTransaction'>[];
  /** Satoshi per virtual byte. */
  feeRate: number;
  /** Highest fee in satoshi. A transfer that needs more is not signed. */
  maxFee?: bigint;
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

const checkFeeRate = (feeRate: number) => {
  if (!(feeRate > 0 && feeRate < MAX_FEE_RATE)) {
    throw new CoinError(
      'INVALID_PARAMETER',
      `\`feeRate\` has to be above 0 and below ${MAX_FEE_RATE}`,
    );
  }
};

/**
 * Bitcoin client: balance, transfers, fee rates, signing and broadcasting.
 *
 * It asks Bitcoin nodes first. Indexers only tell what to ask for: a node has
 * no list of the coins and transactions of an address. The library has no list
 * of nodes or indexers: pass your own. Without them only `signTransfer` works.
 *
 * All amounts are `bigint` in satoshi. Every method rejects with a `CoinError`
 * when no endpoint gives a usable answer: a failed request is never an empty
 * balance or an empty list.
 */
export class BtcClient {
  readonly #network: bitcoin.Network;
  readonly #nodes: EndpointPool;
  readonly #indexers: EndpointPool;
  /** Name of the network in the answers of Bitcoin Core. */
  readonly #chain: string;

  constructor(options: BtcClientOptions = {}) {
    const {network = 'mainnet', nodes = [], indexers = [], ...common} = options;

    if (!hasOwnProperty(NETWORKS, network)) {
      throw new CoinError('INVALID_PARAMETER', 'Unknown Bitcoin network');
    }

    const {parameters, chain} = NETWORKS[network];

    this.#network = parameters;
    this.#chain = chain;
    this.#nodes = new EndpointPool({
      ...common,
      label: 'BTC node',
      urls: nodes,
      maxLag: MAX_LAG,
      getHeight: (endpoint, timeout) => getNodeHeight(endpoint, chain, timeout),
    });
    this.#indexers = new EndpointPool({
      ...common,
      label: 'BTC indexer',
      urls: indexers,
      maxLag: MAX_LAG,
      getHeight: getIndexerHeight,
    });
  }

  /** Height of the newest block. */
  async getHeight(): Promise<number> {
    return this.#nodes.run(endpoint => getNodeHeight(endpoint, this.#chain));
  }

  /**
   * Unspent coins of an address. Coins with `confirmations` or more are
   * `confirmed`, the others `pending`. Coins that a pending transaction already
   * spends are in neither of them.
   *
   * An indexer lists the coins. The amount and the confirmations of each one
   * come from a node, and a coin that the node does not know does not count.
   *
   * @param options.confirmations Default: `1`.
   */
  async getBalance(
    address: string,
    options: {confirmations?: number} = {},
  ): Promise<CoinBalance> {
    const {confirmations = 1} = options;
    checkCount('confirmations', confirmations, 0);

    const coins = await this.#getCoins(address, 0);
    const sumWhere = (isConfirmed: boolean) =>
      coins
        .filter(coin => coin.confirmations >= confirmations === isConfirmed)
        .reduce((total, {value}) => total + value, 0n);

    return {confirmed: sumWhere(true), pending: sumWhere(false)};
  }

  /**
   * Unspent coins of an address for `signTransfer`, each with the transaction
   * that created it. An address that received many payments has many coins.
   *
   * @param options.confirmations Confirmations a coin needs. Default: `1`.
   */
  async getCoins(
    address: string,
    options: {confirmations?: number} = {},
  ): Promise<BtcCoin[]> {
    const {confirmations = 1} = options;
    checkCount('confirmations', confirmations, 0);

    const coins = await this.#getCoins(address, confirmations);
    const complete = await this.#addPreviousTransactions(
      coins,
      addressToScript(address, this.#network),
    );

    return complete.map(({txid, vout, value, previous}, index) => ({
      txid,
      vout,
      amount: value,
      confirmations: coins[index].confirmations,
      rawTransaction: Buffer.from(previous).toString('hex'),
    }));
  }

  /**
   * Incoming and outgoing transfers of an address, newest first, pending ones
   * included. The history is complete unless `truncated` is `true`.
   *
   * The list comes from an indexer. `getBalance` and `getTransaction` tell what
   * the nodes say.
   *
   * @param options.limit Highest number of transfers. Default: `1000`.
   */
  async getTransfers(
    address: string,
    options: {limit?: number} = {},
  ): Promise<TransferList> {
    const {limit = DEFAULT_TRANSFER_LIMIT} = options;
    checkCount('limit', limit, 1);
    const script = this.#toScript(address);

    const height = await this.getHeight();
    const {transactions, total} = await this.#askIndexers(height, endpoint =>
      listTransactions(endpoint, address, limit),
    );
    const transfers = transactions
      .slice(0, limit)
      .map(({txid, blockHeight, blockTime, inputs, outputs, fee}) => {
        const sumOwn = (parts: typeof inputs) =>
          parts
            .filter(part => part.script === script)
            .reduce((sum, {amount}) => sum + amount, 0n);
        const isSender = inputs.every(input => input.script === script);

        return toTransfer({
          txid,
          status: blockHeight === null ? 'pending' : 'confirmed',
          // The block may be newer than the height that was read before it.
          confirmations:
            blockHeight === null ? 0 : Math.max(height - blockHeight, 0) + 1,
          blockHeight,
          blockTime,
          received: sumOwn(outputs),
          // The fee is not a part of the amount.
          sent: sumOwn(inputs) - (inputs.length && isSender ? fee : 0n),
        });
      });

    return toTransferList(transfers, transfers.length < total);
  }

  /**
   * A transaction by its id, or `null` when no node knows it.
   *
   * All of it comes from a node. When none of the nodes has a complete index of
   * transactions, an indexer tells which block to look in.
   */
  async getTransaction(txid: string): Promise<BtcTransaction | null> {
    if (typeof txid !== 'string' || !RE_TXID.test(txid)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        '`txid` has to be 64 hex characters',
      );
    }

    const id = txid.toLowerCase();
    /** Blocks that an index of transactions covers without this one. */
    let searchedHeight = -1;
    const [height, found] = await Promise.all([
      this.getHeight(),
      this.#nodes.find(async endpoint => {
        const result = await findTransaction(endpoint, id);

        if (result === null) {
          searchedHeight = Math.max(
            searchedHeight,
            await getNodeHeight(endpoint, this.#chain),
          );
        }

        return result === 'not-indexed' ? null : result;
      }),
    ]);
    let transaction = found;

    // An index that misses the newest blocks does not prove that a transaction
    // is unknown. `broadcast` would report a paid transfer as refused.
    if (!transaction && searchedHeight < height) {
      const blockHash = await this.#indexers.find(async endpoint => {
        const hash = await findBlockHash(endpoint, id);

        if (!hash && (await getIndexerHeight(endpoint)) < height) {
          throw invalidResponse('the index misses the newest block');
        }

        return hash;
      });

      if (blockHash) {
        transaction = await this.#nodes.run(endpoint =>
          readTransaction(endpoint, id, blockHash),
        );
      }
    }

    if (!transaction) {
      return null;
    }

    const toPart = ({script, amount}: (typeof transaction.inputs)[number]) => ({
      address: scriptToAddress(Buffer.from(script, 'hex'), this.#network),
      amount,
    });

    return {
      txid: id,
      ...transaction,
      inputs: transaction.inputs.map(toPart),
      outputs: transaction.outputs.map(toPart),
    };
  }

  /**
   * Fee rate in satoshi per virtual byte for a confirmation within
   * `targetBlocks`. Never below `1`, which every node relays.
   *
   * @param options.targetBlocks Default: `3`.
   */
  async getFeeRate(options: {targetBlocks?: number} = {}): Promise<number> {
    const {targetBlocks = DEFAULT_TARGET_BLOCKS} = options;
    checkCount('targetBlocks', targetBlocks, 1);

    return this.#nodes.run(async endpoint => {
      const rate = await estimateFeeRate(endpoint, targetBlocks);

      if (rate === undefined || !(rate > 0 && rate < MAX_FEE_RATE)) {
        throw invalidResponse('fee rate');
      }

      return Math.max(rate, MIN_FEE_RATE);
    });
  }

  /**
   * Signs a transfer without sending it. Save `txid` and `raw`, then call
   * `broadcast(raw)`: after a crash the same `raw` can be broadcast again and
   * pays only once.
   */
  async prepareTransfer(
    options: BtcTransferOptions,
  ): Promise<PreparedBtcTransfer> {
    const {feeRate, confirmations = 1} = options;
    const transfer = this.#readTransfer(options);
    checkCount('confirmations', confirmations, 0);
    if (feeRate !== undefined) {
      checkFeeRate(feeRate);
    }

    const rate = feeRate ?? (await this.getFeeRate());
    const {address, script} = transfer.signer;
    const plan = transfer.plan(
      await this.#getCoins(address, confirmations),
      rate,
    );

    return transfer.sign({
      ...plan,
      inputs: await this.#addPreviousTransactions(plan.inputs, script),
    });
  }

  /**
   * Signs a transfer offline: it asks no endpoint, so the client needs none.
   * Get `coins` and `feeRate` from `getCoins` and `getFeeRate`, on another
   * machine if you like, and send the result with `broadcast`.
   *
   * A coin that was spent since then makes the transaction invalid. The network
   * refuses it, and nothing is lost.
   */
  signTransfer(options: BtcSignOptions): PreparedBtcTransfer {
    const {coins, feeRate} = options;
    const transfer = this.#readTransfer(options);
    checkFeeRate(feeRate);
    if (!Array.isArray(coins)) {
      throw new CoinError('INVALID_PARAMETER', '`coins` has to be an array');
    }

    const spendable = new Map<string, SpendableCoin>();
    for (const {vout, rawTransaction} of coins) {
      const coin = readCoin(rawTransaction, vout, transfer.signer.script);

      if (!coin) {
        throw new CoinError(
          'INVALID_PARAMETER',
          '`coins` has a coin that does not belong to the sender',
        );
      }
      // The same coin twice would count twice.
      spendable.set(`${coin.txid}:${vout}`, coin);
    }

    return transfer.sign(transfer.plan([...spendable.values()], feeRate));
  }

  /**
   * Sends a signed transaction to a node and returns its id. A transaction that
   * the network already knows is a success, so a repeated call is safe.
   */
  async broadcast(raw: string): Promise<string> {
    const txid = getTransactionId(raw);

    return broadcastTo({
      txid,
      pool: this.#nodes,
      send: endpoint => callRpc(endpoint, 'sendrawtransaction', [raw]),
      isKnown: async () => (await this.getTransaction(txid)) !== null,
    });
  }

  /** Checks what `prepareTransfer` and `signTransfer` have in common. */
  #readTransfer(
    options: TransferSecret &
      Pick<BtcTransferOptions, 'to' | 'amount' | 'maxFee'>,
  ) {
    const {to, amount, maxFee} = options;
    const network = this.#network;
    const privateKey = readPrivateKey(
      options,
      passphrase => btc.keys(passphrase).privateKey,
    );
    const signer = createSigner(privateKey, network);
    const recipientScript = addressToScript(to, network);

    if (amount !== 'max') {
      checkAmount(amount);
    }
    checkMaxFee(maxFee);

    return {
      signer,
      plan: <T extends Utxo>(utxos: readonly T[], feeRate: number) => {
        const plan = planTransfer({
          utxos,
          amount,
          feeRate,
          recipientScript,
          changeScript: signer.script,
        });
        assertFeeLimit(plan.fee, maxFee, 'satoshi');

        return plan;
      },
      sign: (plan: TransferPlan<SpendableCoin>): PreparedBtcTransfer => ({
        ...signTransfer({plan, signer, recipientScript, network}),
        amount: plan.amount,
        fee: plan.fee,
      }),
    };
  }

  #toScript(address: string) {
    return Buffer.from(addressToScript(address, this.#network)).toString('hex');
  }

  /** Asks an indexer that sees the same chain as the nodes. */
  async #askIndexers<T>(
    height: number,
    operation: (endpoint: Endpoint) => Promise<T>,
  ): Promise<T> {
    return this.#indexers.run(async endpoint => {
      const indexerHeight = await getIndexerHeight(endpoint);

      if (Math.abs(height - indexerHeight) > MAX_LAG) {
        throw invalidResponse(
          `height ${indexerHeight}, but the nodes are at ${height}`,
        );
      }

      return operation(endpoint);
    });
  }

  /** The coins that an indexer lists and a node confirms. */
  async #getCoins(address: string, confirmations: number) {
    const script = this.#toScript(address);
    const listed = await this.#askIndexers(await this.getHeight(), endpoint =>
      listCoins(endpoint, address),
    );
    const coins = await this.#nodes.run(endpoint =>
      getUnspentOutputs(endpoint, listed),
    );

    return coins
      .filter(
        coin => coin.script === script && coin.confirmations >= confirmations,
      )
      .map(({amount, ...coin}) => ({...coin, value: amount}));
  }

  /** Adds the transactions that created the coins, checked by their ids. */
  async #addPreviousTransactions(
    coins: readonly (Utxo & IndexedCoin)[],
    script: Uint8Array,
  ): Promise<SpendableCoin[]> {
    return this.#nodes.run(async endpoint => {
      const requests = new Map<string, Promise<string>>();

      return mapInTurn(coins, async ({txid, vout, value, blockHash}) => {
        const request =
          requests.get(txid) ?? getRawTransaction(endpoint, txid, blockHash);
        requests.set(txid, request);
        const coin = readCoin(await request, vout, script);

        if (coin?.txid !== txid || coin.value !== value) {
          throw invalidResponse('an unspent coin differs from its transaction');
        }

        return coin;
      });
    });
  }
}
