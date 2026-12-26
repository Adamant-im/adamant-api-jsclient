import {type Endpoint, EndpointError} from './endpoints';
import {callRpc} from './jsonRpc';
import {
  invalidResponse,
  mapInTurn,
  toArray,
  toInteger,
  toRecord,
} from './response';

/** An output of a transaction that is on the chain or in the mempool. */
export interface Outpoint {
  txid: string;
  vout: number;
}

export interface NodeOutput {
  /** Hex. */
  script: string;
  /** Satoshi. */
  amount: bigint;
}

export interface NodeTransaction {
  status: 'pending' | 'confirmed';
  confirmations: number;
  blockHeight: number | null;
  blockTime: number | null;
  fee: bigint;
  inputs: NodeOutput[];
  outputs: NodeOutput[];
}

const MAX_BITCOINS = 21_000_000;
/** Highest target that `estimatesmartfee` accepts. */
const MAX_TARGET_BLOCKS = 1008;
/** Requests at a time to one node. */
const CONCURRENCY = 8;

/** RPC error `Invalid address or key`: the node does not have the item. */
const NOT_FOUND = -5;

/**
 * Bitcoin Core returns amounts as decimal BTC. A double holds every amount up
 * to 21 million BTC closely enough for the rounding to be exact.
 */
const toSatoshi = (value: unknown, what: string): bigint => {
  if (typeof value !== 'number' || !(value >= 0 && value <= MAX_BITCOINS)) {
    throw invalidResponse(what);
  }

  return BigInt(Math.round(value * 1e8));
};

const readOutput = (value: unknown): NodeOutput => {
  const output = toRecord(value, 'transaction output');
  const {hex} = toRecord(output.scriptPubKey, 'output script');

  if (typeof hex !== 'string' || !/^([0-9a-f]{2})*$/.test(hex)) {
    throw invalidResponse('output script');
  }

  return {script: hex, amount: toSatoshi(output.value, 'output amount')};
};

/** Height of a node of the network `chain`. Rejects any other node. */
export const getNodeHeight = async (
  endpoint: Endpoint,
  chain: string,
  timeout?: number,
): Promise<number> => {
  const info = toRecord(
    await callRpc(endpoint, 'getblockchaininfo', [], timeout),
    'chain information',
  );

  if (info.chain !== chain) {
    throw invalidResponse('the node serves another network');
  }

  return toInteger(info.blocks, 'height');
};

/** Satoshi per virtual byte, or `undefined` when the node has no estimate. */
export const estimateFeeRate = async (
  endpoint: Endpoint,
  targetBlocks: number,
): Promise<number | undefined> => {
  const {feerate} = toRecord(
    await callRpc(endpoint, 'estimatesmartfee', [
      Math.min(targetBlocks, MAX_TARGET_BLOCKS),
    ]),
    'fee rate',
  );

  // BTC per 1000 virtual bytes, rounded to 0.001 satoshi per byte.
  return typeof feerate === 'number'
    ? Math.round(feerate * 1e8) / 1000
    : undefined;
};

/**
 * An unspent output, or `null` when it is spent or unknown.
 *
 * @param includeMempool Whether pending transactions create and spend outputs.
 */
const getUnspentOutput = async (
  endpoint: Endpoint,
  {txid, vout}: Outpoint,
  includeMempool: boolean,
) => {
  const result = await callRpc(endpoint, 'gettxout', [
    txid,
    vout,
    includeMempool,
  ]);

  if (result === null) {
    return null;
  }

  return {
    ...readOutput(result),
    confirmations: toInteger(
      toRecord(result, 'unspent coin').confirmations,
      'confirmations',
    ),
  };
};

/**
 * Those of `outpoints` that are unspent. Coins that a pending transaction
 * creates have no confirmations, and coins that one spends are left out.
 */
export const getUnspentOutputs = async <T extends Outpoint>(
  endpoint: Endpoint,
  outpoints: readonly T[],
): Promise<(T & NodeOutput & {confirmations: number})[]> => {
  const outputs = await mapInTurn(
    outpoints,
    async outpoint => {
      const output = await getUnspentOutput(endpoint, outpoint, true);

      return output && {...outpoint, ...output};
    },
    CONCURRENCY,
  );

  return outputs.filter(output => output !== null);
};

/** A transaction in hex. A node without an index needs the hash of its block. */
export const getRawTransaction = async (
  endpoint: Endpoint,
  txid: string,
  blockHash?: string,
): Promise<string> => {
  const raw = await callRpc(endpoint, 'getrawtransaction', [
    txid,
    false,
    ...(blockHash ? [blockHash] : []),
  ]);

  if (typeof raw !== 'string') {
    throw invalidResponse('transaction');
  }

  return raw;
};

/** The output that a pending transaction spends. */
const getSpentOutput = async (endpoint: Endpoint, outpoint: Outpoint) => {
  const output = await getUnspentOutput(endpoint, outpoint, false);

  if (output) {
    return output;
  }

  const parent = toRecord(
    await callRpc(endpoint, 'getrawtransaction', [outpoint.txid, 1]),
    'previous transaction',
  );

  return readOutput(toArray(parent.vout, 'transaction outputs')[outpoint.vout]);
};

const sum = (outputs: readonly NodeOutput[]) =>
  outputs.reduce((total, {amount}) => total + amount, 0n);

/**
 * A transaction. A node without an index of transactions only finds a pending
 * one, unless `blockHash` tells where to look.
 */
export const readTransaction = async (
  endpoint: Endpoint,
  txid: string,
  blockHash?: string,
): Promise<NodeTransaction> => {
  const transaction = toRecord(
    await callRpc(endpoint, 'getrawtransaction', [
      txid,
      2,
      ...(blockHash ? [blockHash] : []),
    ]),
    'transaction',
  );

  if (transaction.txid !== txid) {
    throw invalidResponse('another transaction');
  }

  const outputs = toArray(transaction.vout, 'transaction outputs').map(
    readOutput,
  );
  const sources = toArray(transaction.vin, 'transaction inputs')
    .map(input => toRecord(input, 'transaction input'))
    .filter(input => input.coinbase === undefined);
  const inputs = await mapInTurn(
    sources,
    async ({prevout, txid: source, vout}) =>
      prevout
        ? readOutput(prevout)
        : getSpentOutput(endpoint, {
            txid: String(source),
            vout: toInteger(vout, 'output index'),
          }),
    CONCURRENCY,
  );
  const parts = {
    // A coinbase transaction has no inputs and pays no fee.
    fee: inputs.length ? sum(inputs) - sum(outputs) : 0n,
    inputs,
    outputs,
  };

  if (parts.fee < 0n) {
    throw invalidResponse('a transaction spends more than it has');
  }

  if (transaction.blockhash === undefined) {
    return {
      status: 'pending',
      confirmations: 0,
      blockHeight: null,
      blockTime: null,
      ...parts,
    };
  }

  const header = toRecord(
    await callRpc(endpoint, 'getblockheader', [transaction.blockhash]),
    'block header',
  );

  if (header.confirmations === -1) {
    throw invalidResponse('the block is not on the main chain');
  }

  return {
    status: 'confirmed',
    confirmations: toInteger(header.confirmations, 'confirmations'),
    blockHeight: toInteger(header.height, 'block height'),
    blockTime: toInteger(header.time, 'block time'),
    ...parts,
  };
};

/**
 * A transaction, or
 * - `null` when it is neither on the chain nor in the mempool of the node
 * - `not-indexed` when the node only knows that it is not in its mempool
 */
export const findTransaction = async (
  endpoint: Endpoint,
  txid: string,
): Promise<NodeTransaction | null | 'not-indexed'> => {
  try {
    return await readTransaction(endpoint, txid);
  } catch (error) {
    if (error instanceof EndpointError && error.details.rpcCode === NOT_FOUND) {
      return /mempool or blockchain/i.test(error.message)
        ? null
        : 'not-indexed';
    }
    throw error;
  }
};
