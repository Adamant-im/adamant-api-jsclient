import type {Outpoint} from './btcNode';
import type {Endpoint} from './endpoints';
import {
  httpError,
  invalidResponse,
  isSuccess,
  parseJson,
  toArray,
  toInteger,
  toRecord,
} from './response';

/**
 * Requests to an Esplora API. It answers what a Bitcoin node has no index for:
 * which coins and transactions an address has, and which block holds a
 * transaction.
 */

export interface IndexedCoin extends Outpoint {
  /** `undefined` while pending. */
  blockHash?: string;
}

const RE_HASH = /^[0-9a-f]{64}$/;

const readHash = (value: unknown, what: string) => {
  if (typeof value !== 'string' || !RE_HASH.test(value)) {
    throw invalidResponse(what);
  }

  return value;
};

/** Status of a transaction or an output. */
const readStatus = (value: unknown) => {
  const status = toRecord(value, 'status of a transaction');

  if (typeof status.confirmed !== 'boolean') {
    throw invalidResponse('status of a transaction');
  }

  return status.confirmed ? status : null;
};

const readOutput = (value: unknown) => {
  const output = toRecord(value, 'transaction output');

  if (
    typeof output.scriptpubkey !== 'string' ||
    !/^([0-9a-f]{2})*$/.test(output.scriptpubkey)
  ) {
    throw invalidResponse('output script');
  }

  return {
    script: output.scriptpubkey,
    amount: BigInt(toInteger(output.value, 'output amount')),
  };
};

const readTransaction = (value: unknown) => {
  const transaction = toRecord(value, 'transaction');
  const block = readStatus(transaction.status);

  return {
    txid: readHash(transaction.txid, 'transaction id'),
    blockHeight: block && toInteger(block.block_height, 'block height'),
    blockTime: block && toInteger(block.block_time, 'block time'),
    fee: BigInt(toInteger(transaction.fee, 'transaction fee')),
    inputs: toArray(transaction.vin, 'transaction inputs')
      .map(input => toRecord(input, 'transaction input'))
      .filter(input => input.is_coinbase !== true)
      .map(input => readOutput(input.prevout)),
    outputs: toArray(transaction.vout, 'transaction outputs').map(readOutput),
  };
};

export type IndexedTransaction = ReturnType<typeof readTransaction>;

const getText = async (endpoint: Endpoint, path: string, timeout?: number) => {
  const response = await endpoint.request({path, timeout});

  if (!isSuccess(response)) {
    throw httpError(endpoint, response);
  }

  return response.body;
};

const getJson = async (endpoint: Endpoint, path: string) =>
  parseJson(await getText(endpoint, path));

export const getIndexerHeight = async (
  endpoint: Endpoint,
  timeout?: number,
): Promise<number> => {
  const text = await getText(endpoint, '/blocks/tip/height', timeout);

  return toInteger(/^\d+$/.test(text.trim()) ? Number(text) : null, 'height');
};

/** Hash of the block that holds the transaction, or `null`. */
export const findBlockHash = async (
  endpoint: Endpoint,
  txid: string,
): Promise<string | null> => {
  const block = readStatus(await getJson(endpoint, `/tx/${txid}/status`));

  return block && readHash(block.block_hash, 'block hash');
};

/** Unspent coins of an address. Their amounts are for a node to say. */
export const listCoins = async (
  endpoint: Endpoint,
  address: string,
): Promise<IndexedCoin[]> =>
  toArray(
    await getJson(endpoint, `/address/${address}/utxo`),
    'unspent coins',
  ).map(value => {
    const coin = toRecord(value, 'unspent coin');
    const block = readStatus(coin.status);

    return {
      txid: readHash(coin.txid, 'transaction id'),
      vout: toInteger(coin.vout, 'output index'),
      blockHash: block ? readHash(block.block_hash, 'block hash') : undefined,
    };
  });

/**
 * Transactions of an address, newest first. Reads pages until the history is
 * complete or has `limit` entries.
 */
export const listTransactions = async (
  endpoint: Endpoint,
  address: string,
  limit: number,
): Promise<{transactions: IndexedTransaction[]; total: number}> => {
  const readCount = (stats: unknown) =>
    toInteger(
      toRecord(stats, 'address statistics').tx_count,
      'transaction count',
    );
  const [statistics, firstPage] = await Promise.all([
    getJson(endpoint, `/address/${address}`),
    getJson(endpoint, `/address/${address}/txs`),
  ]);
  const {chain_stats, mempool_stats} = toRecord(
    statistics,
    'address statistics',
  );
  const confirmedCount = readCount(chain_stats);
  const total = confirmedCount + readCount(mempool_stats);
  const transactions = new Map<string, IndexedTransaction>();
  const addPage = (page: unknown) => {
    const sizeBefore = transactions.size;

    for (const value of toArray(page, 'transactions')) {
      const transaction = readTransaction(value);
      transactions.set(transaction.txid, transaction);
    }

    return transactions.size > sizeBefore;
  };

  addPage(firstPage);
  for (;;) {
    const confirmed = [...transactions.values()].filter(
      ({blockHeight}) => blockHeight !== null,
    );
    const last = confirmed[confirmed.length - 1];

    if (
      !last ||
      confirmed.length >= confirmedCount ||
      transactions.size >= limit
    ) {
      break;
    }

    const page = await getJson(
      endpoint,
      `/address/${address}/txs/chain/${last.txid}`,
    );
    if (!addPage(page)) {
      break;
    }
  }

  return {transactions: [...transactions.values()], total};
};
