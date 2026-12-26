import axios from 'axios';

import {btc, BtcClient, CoinError, type BtcClientOptions} from '../../btc';
import {CoinError as EthCoinError} from '../../eth';
import {
  createTestLogger,
  getClosedUrl,
  RpcError,
  type RpcMethods,
  startRpcServer,
  startServer,
  stopServers,
  type TestRequest,
  type TestResponse,
} from './testServer';
import vectors from './vectors.json';

const {address, previous, transfers} = vectors.btc;
const {privateKey} = vectors;
const ownScript = '76a914fc7250a211deddc70ee5a2738de5f07817351cef88ac';
const otherScript = `0014${'22'.repeat(20)}`;
const TIP = 200;
const block = {height: 195, hash: 'aa'.repeat(32), time: 1_700_000_000};
const pendingId = 'cc'.repeat(32);
const notInMempool = new RpcError(
  -5,
  'No such mempool transaction. Use -txindex or provide a block hash',
);
const notFound = new RpcError(-5, 'No such mempool or blockchain transaction.');

const output = (value: number, hex = ownScript) => ({
  value,
  scriptPubKey: {hex},
});

/** Unspent coins that the node knows, by transaction and output. */
const unspent: Record<string, unknown> = {
  [`${previous.txid}:0`]: {confirmations: 6, ...output(0.001)},
  [`${previous.txid}:1`]: {confirmations: 6, ...output(0.0005)},
  [`${pendingId}:0`]: {confirmations: 0, ...output(0.00007)},
  [`${'dd'.repeat(32)}:0`]: {confirmations: 6, ...output(1, otherScript)},
};

const confirmedTransaction = {
  txid: previous.txid,
  blockhash: block.hash,
  vin: [{txid: '44'.repeat(32), vout: 0, prevout: output(0.002, otherScript)}],
  vout: [output(0.001), output(0.0005), output(0.000006), output(0, '6a00')],
};

/** Bitcoin Core without an index of transactions, like most nodes. */
const nodeMethods: RpcMethods = {
  getblockchaininfo: () => ({chain: 'main', blocks: TIP}),
  estimatesmartfee: () => ({feerate: 0.00002, blocks: 3}),
  gettxout: (txid, vout) => unspent[`${txid}:${vout}`] ?? null,
  getrawtransaction: (txid, verbosity, blockHash) => {
    if (txid === previous.txid && blockHash === block.hash) {
      return verbosity ? confirmedTransaction : previous.raw;
    }
    throw notInMempool;
  },
  getblockheader: () => ({
    confirmations: 6,
    height: block.height,
    time: block.time,
  }),
};

const confirmed = {
  confirmed: true,
  block_height: block.height,
  block_hash: block.hash,
  block_time: block.time,
};

const indexerPaths: Record<string, unknown> = {
  '/blocks/tip/height': String(TIP),
  [`/tx/${previous.txid}/status`]: confirmed,
  [`/address/${address}/utxo`]: [
    {txid: previous.txid, vout: 0, status: confirmed, value: 100_000},
    {txid: previous.txid, vout: 1, status: confirmed, value: 50_000},
    {txid: pendingId, vout: 0, status: {confirmed: false}, value: 7000},
  ],
};

const startIndexer = (
  paths: Record<string, unknown> = {},
  requests: TestRequest[] = [],
) =>
  startServer((request): TestResponse => {
    requests.push(request);
    const all: Record<string, unknown> = {...indexerPaths, ...paths};

    return request.path in all
      ? {body: all[request.path]}
      : /^\/tx\/\w+\/status$/.test(request.path)
        ? {body: {confirmed: false}}
        : {status: 404, body: 'not found'};
  });

const createClient = async ({
  node = {},
  indexer = {},
  calls = [],
  requests = [],
  ...options
}: {
  node?: RpcMethods;
  indexer?: Record<string, unknown>;
  calls?: string[];
  requests?: TestRequest[];
} & BtcClientOptions = {}) =>
  new BtcClient({
    nodes: [await startRpcServer({...nodeMethods, ...node}, calls)],
    indexers: [await startIndexer(indexer, requests)],
    timeout: 500,
    logger: createTestLogger().logger,
    ...options,
  });

const expectAllToReject = (calls: Promise<unknown>[], error: object) =>
  Promise.all(calls.map(call => expect(call).rejects.toMatchObject(error)));

afterEach(async () => {
  jest.restoreAllMocks();
  await stopServers();
});

test('the library has no endpoints of its own', async () => {
  const request = jest.spyOn(axios, 'request');
  const client = new BtcClient();

  await expectAllToReject(
    [
      client.getHeight(),
      client.getFeeRate(),
      client.getBalance(address),
      client.getCoins(address),
      client.getTransfers(address),
      client.getTransaction(previous.txid),
      client.prepareTransfer({privateKey, to: address, amount: 1000n}),
      client.broadcast(transfers.max.raw),
    ],
    {code: 'NOT_CONFIGURED', message: 'No BTC node is configured'},
  );
  expect(request).not.toHaveBeenCalled();
});

test('an unknown network is refused', () => {
  expect(() => new BtcClient({network: 'main' as never})).toThrow(
    'Unknown Bitcoin network',
  );
});

test('both clients throw the same error class', async () => {
  const client = await createClient();

  await expect(client.getBalance('x')).rejects.toBeInstanceOf(CoinError);
  expect(CoinError).toBe(EthCoinError);
});

describe('nodes come first', () => {
  test('height, fee rate and broadcast ask no indexer', async () => {
    const requests: TestRequest[] = [];
    const {raw, txid} = transfers.max;
    const client = await createClient({
      requests,
      node: {sendrawtransaction: () => txid},
    });

    expect(await client.getHeight()).toBe(TIP);
    expect(await client.getFeeRate()).toBe(2);
    expect(await client.broadcast(raw)).toBe(txid);
    expect(requests).toEqual([]);
  });

  test('they fail without a node, even when an indexer works', async () => {
    const requests: TestRequest[] = [];
    const client = await createClient({requests, nodes: []});

    await expectAllToReject(
      [
        client.getHeight(),
        client.getFeeRate(),
        client.getBalance(address),
        client.broadcast(transfers.max.raw),
      ],
      {code: 'NOT_CONFIGURED'},
    );
    expect(requests.filter(({method}) => method === 'POST')).toEqual([]);
  });

  test('a node of another network is not used', async () => {
    const client = await createClient({
      node: {getblockchaininfo: () => ({chain: 'test', blocks: TIP})},
    });

    await expect(client.getHeight()).rejects.toThrow(
      'the node serves another network',
    );
  });
});

describe('getFeeRate', () => {
  test('is never below what every node relays', async () => {
    const targets: number[] = [];
    const client = await createClient({
      node: {
        estimatesmartfee: target => {
          targets.push(target);
          return {feerate: 0.00000176};
        },
      },
    });

    expect(await client.getFeeRate()).toBe(1);
    await client.getFeeRate({targetBlocks: 5000});
    expect(targets).toEqual([3, 1008]);
  });

  test.each([{errors: ['Insufficient data']}, {feerate: 1}, {feerate: 0}])(
    'refuses %j',
    async estimate => {
      const client = await createClient({
        node: {estimatesmartfee: () => estimate},
      });

      await expect(client.getFeeRate()).rejects.toThrow('fee rate');
    },
  );
});

describe('getBalance', () => {
  test('separates coins by their confirmations', async () => {
    const client = await createClient();

    expect(await client.getBalance(address)).toEqual({
      confirmed: 150_000n,
      pending: 7000n,
    });
    expect(await client.getBalance(address, {confirmations: 7})).toEqual({
      confirmed: 0n,
      pending: 157_000n,
    });
    expect(await client.getBalance(address, {confirmations: 0})).toEqual({
      confirmed: 157_000n,
      pending: 0n,
    });
  });

  test('the node has the last word on the coins of an indexer', async () => {
    const client = await createClient({
      indexer: {
        [`/address/${address}/utxo`]: [
          // A wrong amount.
          {txid: previous.txid, vout: 0, status: confirmed, value: 9e9},
          // Spent or invented.
          {txid: 'ee'.repeat(32), vout: 0, status: confirmed, value: 9e9},
          // Coins of another address.
          {txid: 'dd'.repeat(32), vout: 0, status: confirmed, value: 9e9},
        ],
      },
    });

    expect(await client.getBalance(address)).toEqual({
      confirmed: 100_000n,
      pending: 0n,
    });
  });

  test('an address without coins has a zero balance', async () => {
    const client = await createClient({
      indexer: {[`/address/${address}/utxo`]: []},
    });

    expect(await client.getBalance(address)).toEqual({
      confirmed: 0n,
      pending: 0n,
    });
  });

  test.each<[string, Record<string, unknown>]>([
    ['a page', {[`/address/${address}/utxo`]: '<html>'}],
    ['an object', {[`/address/${address}/utxo`]: {error: 'x'}}],
    ['a coin without a status', {[`/address/${address}/utxo`]: [{}]}],
    [
      'a wrong transaction id',
      {[`/address/${address}/utxo`]: [{txid: '../x', status: confirmed}]},
    ],
    ['an indexer that is behind', {'/blocks/tip/height': String(TIP - 3)}],
    ['an indexer on another chain', {'/blocks/tip/height': '6000'}],
  ])('%s is an error, not a zero balance', async (_, indexer) => {
    const client = await createClient({indexer});

    await expect(client.getBalance(address)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  test.each([
    ['an amount', {confirmations: 1, ...output(-1)}],
    ['a script', {confirmations: 1, value: 1, scriptPubKey: {hex: 'x'}}],
    ['confirmations', output(1)],
  ])('wrong %s from a node is an error', async (_, coin) => {
    const client = await createClient({node: {gettxout: () => coin}});

    await expect(client.getBalance(address)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  test('refuses wrong parameters', async () => {
    const client = await createClient();

    await expectAllToReject(
      [
        client.getBalance('1Q1pE5vPGEEMqRcVRMbtBK842Y6Pzo6nK8'),
        client.getBalance(address, {confirmations: -1}),
        client.getBalance(address, {confirmations: 1.5}),
      ],
      {code: 'INVALID_PARAMETER'},
    );
  });
});

describe('getTransfers', () => {
  const esploraOutput = (value: number, scriptpubkey = ownScript) => ({
    value,
    scriptpubkey,
  });
  const createHistory = (count: number) =>
    Array.from({length: count}, (_, index) => ({
      txid: (index + 1).toString(16).padStart(64, '0'),
      status: {
        ...confirmed,
        block_height: TIP - index,
        block_time: block.time - index,
      },
      fee: 300,
      vin: [{prevout: esploraOutput(9000, otherScript)}],
      vout: [esploraOutput(1000 + index), esploraOutput(5, otherScript)],
    }));
  const createPaths = (history: any[], confirmedCount = history.length) => {
    const paths: Record<string, unknown> = {
      [`/address/${address}`]: {
        chain_stats: {tx_count: confirmedCount},
        mempool_stats: {tx_count: history.length - confirmedCount},
      },
      [`/address/${address}/txs`]: history.slice(0, 25),
    };
    history.forEach(({txid}, index) => {
      paths[`/address/${address}/txs/chain/${txid}`] = history.slice(
        index + 1,
        index + 26,
      );
    });
    return paths;
  };

  test('reads every page', async () => {
    const client = await createClient({
      indexer: createPaths(createHistory(60)),
    });
    const list = await client.getTransfers(address);

    expect(list).toHaveLength(60);
    expect(list.truncated).toBe(false);
    expect(new Set(list.map(({txid}) => txid)).size).toBe(60);
    expect(list[1]).toEqual({
      txid: `${'0'.repeat(63)}2`,
      direction: 'incoming',
      amount: 1001n,
      confirmations: 2,
      blockHeight: TIP - 1,
      blockTime: block.time - 1,
      status: 'confirmed',
    });
  });

  test('says when the list is cut', async () => {
    const indexer = createPaths(createHistory(60));
    const client = await createClient({indexer});
    const list = await client.getTransfers(address, {limit: 30});

    expect(list).toHaveLength(30);
    expect(list.truncated).toBe(true);

    // The indexer has no more pages, although it counts more transactions.
    const cut = await createClient({
      indexer: {
        ...indexer,
        [`/address/${address}/txs/chain/${(25).toString(16).padStart(64, '0')}`]:
          [],
      },
    });
    expect((await cut.getTransfers(address)).truncated).toBe(true);
  });

  test('leaves the fee and the change out of an outgoing amount', async () => {
    const [transaction] = createHistory(1);
    const client = await createClient({
      indexer: createPaths(
        [
          {
            ...transaction,
            txid: '01'.repeat(32),
            status: {confirmed: false},
            vin: [{prevout: esploraOutput(10_000)}],
            vout: [esploraOutput(4000, otherScript), esploraOutput(5700)],
          },
          {
            ...transaction,
            txid: '02'.repeat(32),
            vin: [{prevout: esploraOutput(10_000)}],
            vout: [esploraOutput(9700)],
          },
          {
            ...transaction,
            txid: '03'.repeat(32),
            fee: 0,
            vin: [{is_coinbase: true, prevout: null}],
            vout: [esploraOutput(5000)],
          },
        ],
        2,
      ),
    });

    expect(await client.getTransfers(address)).toEqual([
      {
        txid: '01'.repeat(32),
        direction: 'outgoing',
        amount: 4000n,
        confirmations: 0,
        blockHeight: null,
        blockTime: null,
        status: 'pending',
      },
      expect.objectContaining({direction: 'outgoing', amount: 0n}),
      expect.objectContaining({direction: 'incoming', amount: 5000n}),
    ]);
  });

  test('an address without transactions has an empty list', async () => {
    const client = await createClient({indexer: createPaths([])});
    const list = await client.getTransfers(address);

    expect(list).toEqual([]);
    expect(list.truncated).toBe(false);
  });

  test('a broken answer is an error, not an empty list', async () => {
    const [transaction] = createHistory(1);
    const client = await createClient({
      indexer: createPaths([
        {...transaction, vout: [{value: 1.5, scriptpubkey: ownScript}]},
      ]),
    });

    await expect(client.getTransfers(address)).rejects.toThrow('output amount');
    await expect(
      client.getTransfers(address, {limit: 0}),
    ).rejects.toMatchObject({code: 'INVALID_PARAMETER'});

    const wrongScript = await createClient({
      indexer: createPaths([{...transaction, vout: [{value: 1}]}]),
    });
    await expect(wrongScript.getTransfers(address)).rejects.toThrow(
      'output script',
    );
  });
});

describe('getTransaction', () => {
  const expected = {
    txid: previous.txid,
    status: 'confirmed',
    confirmations: 6,
    blockHeight: block.height,
    blockTime: block.time,
    fee: 49_400n,
    inputs: [
      {address: 'bc1qyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z0xct3t', amount: 200_000n},
    ],
    outputs: [
      {address, amount: 100_000n},
      {address, amount: 50_000n},
      {address, amount: 600n},
      {address: null, amount: 0n},
    ],
  };

  test('without an index on the nodes, an indexer names the block', async () => {
    const requests: TestRequest[] = [];
    const client = await createClient({requests});
    const transaction = await client.getTransaction(
      previous.txid.toUpperCase(),
    );

    expect(transaction).toMatchObject({
      ...expected,
      inputs: [{amount: 200_000n}],
    });
    expect(transaction?.outputs).toEqual(expected.outputs);
    expect(requests.map(({path}) => path)).toEqual([
      '/blocks/tip/height',
      `/tx/${previous.txid}/status`,
    ]);
  });

  test('a node with an index needs no indexer', async () => {
    const client = await createClient({
      indexers: [],
      node: {
        getrawtransaction: txid => {
          if (txid !== previous.txid) {
            throw notFound;
          }
          return confirmedTransaction;
        },
      },
    });

    expect(await client.getTransaction(previous.txid)).toMatchObject({
      fee: 49_400n,
      status: 'confirmed',
    });
    expect(await client.getTransaction('ab'.repeat(32))).toBeNull();
  });

  test('a pending transaction gets its amounts from the node', async () => {
    const parent = {txid: pendingId, vin: [], vout: [output(0.00007)]};
    const client = await createClient({
      indexers: [],
      node: {
        gettxout: (txid, vout, includeMempool) =>
          includeMempool || txid === pendingId
            ? null
            : unspent[`${txid}:${vout}`],
        getrawtransaction: txid =>
          txid === pendingId
            ? parent
            : {
                txid,
                vin: [
                  {txid: previous.txid, vout: 1},
                  {txid: pendingId, vout: 0},
                ],
                vout: [output(0.00056, otherScript)],
              },
      },
    });

    expect(await client.getTransaction('ab'.repeat(32))).toEqual({
      txid: 'ab'.repeat(32),
      status: 'pending',
      confirmations: 0,
      blockHeight: null,
      blockTime: null,
      fee: 1000n,
      inputs: [
        {address, amount: 50_000n},
        {address, amount: 7000n},
      ],
      outputs: [expect.objectContaining({amount: 56_000n})],
    });
  });

  test('a coinbase transaction has no inputs and no fee', async () => {
    const client = await createClient({
      node: {
        getrawtransaction: txid => ({
          txid,
          blockhash: block.hash,
          vin: [{coinbase: '00'}],
          vout: [output(3.125)],
        }),
      },
    });

    expect(await client.getTransaction('ab'.repeat(32))).toMatchObject({
      inputs: [],
      fee: 0n,
      outputs: [{address, amount: 312_500_000n}],
    });
  });

  test('null only when the endpoints could know the transaction', async () => {
    expect(
      await (await createClient()).getTransaction('ab'.repeat(32)),
    ).toBeNull();

    // Without an index and an indexer nobody can tell.
    await expect(
      (await createClient({indexers: []})).getTransaction('ab'.repeat(32)),
    ).rejects.toThrow('No BTC indexer is configured');
  });

  test('an index that misses the newest block does not prove anything', async () => {
    // The first node has no index. The second one has, but is a block behind.
    const behind = await startRpcServer({
      ...nodeMethods,
      getblockchaininfo: () => ({chain: 'main', blocks: TIP - 1}),
      getrawtransaction: (_, __, blockHash) => {
        if (blockHash) {
          return confirmedTransaction;
        }
        throw notFound;
      },
    });
    const nodes = [await startRpcServer(nodeMethods), behind];
    const client = await createClient({nodes});

    expect(await client.getTransaction(previous.txid)).toMatchObject({
      status: 'confirmed',
    });
    expect(await client.getTransaction('ab'.repeat(32))).toBeNull();

    const late = await createClient({
      nodes,
      indexer: {'/blocks/tip/height': String(TIP - 1)},
    });
    await expect(late.getTransaction('ab'.repeat(32))).rejects.toThrow(
      'the index misses the newest block',
    );
  });

  test.each<[string, RpcMethods]>([
    [
      'another transaction',
      {getrawtransaction: () => ({...confirmedTransaction, txid: 'x'})},
    ],
    [
      'spends more than it has',
      {
        getrawtransaction: () => ({
          ...confirmedTransaction,
          vout: [output(0.003)],
        }),
      },
    ],
    [
      'not on the main chain',
      {
        getrawtransaction: () => confirmedTransaction,
        getblockheader: () => ({confirmations: -1}),
      },
    ],
    [
      'RPC error -8: wrong parameter',
      {
        getrawtransaction: () => {
          throw new RpcError(-8, 'wrong parameter');
        },
      },
    ],
  ])('an answer with "%s" is an error', async (message, node) => {
    const client = await createClient({node});

    await expect(client.getTransaction(previous.txid)).rejects.toThrow(message);
  });

  test('refuses what is no transaction id', async () => {
    const client = await createClient();

    await expect(client.getTransaction('ab')).rejects.toMatchObject({
      code: 'INVALID_PARAMETER',
    });
  });
});

describe('prepareTransfer', () => {
  const {to, raw, txid} = transfers.p2wpkh;
  const common = {privateKey, to, feeRate: 2};

  test('signs what an independent library signs, and sends nothing', async () => {
    const calls: string[] = [];
    const client = await createClient({calls});

    expect(await client.prepareTransfer({...common, amount: 40_000n})).toEqual({
      raw,
      txid,
      amount: 40_000n,
      fee: 446n,
    });
    expect(calls).not.toContain('sendrawtransaction');
  });

  test('takes the fee rate of the node by default', async () => {
    const client = await createClient();

    expect(
      await client.prepareTransfer({privateKey, to, amount: 40_000n}),
    ).toMatchObject({raw});
  });

  test('derives the key from a passphrase', async () => {
    const passphrase = 'fixture passphrase, not a wallet';
    const own = btc.keys(passphrase);
    const client = await createClient({
      indexer: {[`/address/${own.address}/utxo`]: []},
    });

    await expect(
      client.prepareTransfer({passphrase, to, amount: 1000n}),
    ).rejects.toMatchObject({code: 'INSUFFICIENT_FUNDS'});
  });

  test('spends pending coins only when it may', async () => {
    const client = await createClient({
      node: {
        getrawtransaction: (id, _, blockHash) => {
          if (id !== previous.txid || blockHash) {
            throw notInMempool;
          }
          return previous.raw;
        },
        gettxout: (_, vout) => ({
          confirmations: 0,
          ...output(vout ? 0.0005 : 0.001),
        }),
      },
      indexer: {
        [`/address/${address}/utxo`]: [
          {txid: previous.txid, vout: 0, status: {confirmed: false}},
        ],
      },
    });

    await expect(
      client.prepareTransfer({...common, amount: 'max'}),
    ).rejects.toMatchObject({code: 'INSUFFICIENT_FUNDS'});
    expect(
      await client.prepareTransfer({
        ...common,
        amount: 40_000n,
        confirmations: 0,
      }),
    ).toMatchObject({txid});
  });

  test('refuses a fee above `maxFee`', async () => {
    const client = await createClient();
    const amount = 40_000n;

    await expect(
      client.prepareTransfer({...common, amount, maxFee: 445n}),
    ).rejects.toMatchObject({
      code: 'FEE_LIMIT_EXCEEDED',
      message: 'The fee of 446 satoshi is above the limit of 445 satoshi',
    });
    expect(
      await client.prepareTransfer({...common, amount, maxFee: 446n}),
    ).toMatchObject({txid});
  });

  test('refuses an amount that the previous transaction does not have', async () => {
    // Without this check the difference would be lost as a fee.
    const client = await createClient({
      node: {gettxout: () => ({confirmations: 6, ...output(0.0009)})},
    });

    await expect(
      client.prepareTransfer({...common, amount: 40_000n}),
    ).rejects.toThrow('an unspent coin differs from its transaction');

    const noText = await createClient({
      node: {getrawtransaction: () => ({})},
    });
    await expect(
      noText.prepareTransfer({...common, amount: 40_000n}),
    ).rejects.toMatchObject({code: 'UNAVAILABLE'});
  });

  test('refuses wrong parameters, and never repeats a secret', async () => {
    const client = await createClient();
    const secret = 'my secret words';
    const valid = {...common, amount: 1000n};

    for (const options of [
      {...valid, amount: 0n},
      {...valid, amount: 1000},
      {...valid, maxFee: 5},
      {...valid, maxFee: -5n},
      {...valid, feeRate: 0},
      {...valid, feeRate: 1e6},
      {...valid, feeRate: NaN},
      {...valid, confirmations: -1},
      {...valid, to: 'x'},
      {...valid, privateKey: secret},
      {...valid, privateKey: '00'.repeat(32)},
      {...valid, passphrase: secret},
      {...valid, privateKey: undefined},
      {...valid, privateKey: undefined, passphrase: ' '},
    ]) {
      const error = await client
        .prepareTransfer(options as never)
        .catch(reason => reason);

      expect(error).toMatchObject({code: 'INVALID_PARAMETER'});
      expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(secret);
    }
  });
});

describe('getCoins', () => {
  test('returns the coins with the transactions that created them', async () => {
    const requests: TestRequest[] = [];
    const client = await createClient({requests});
    const common = {
      txid: previous.txid,
      confirmations: 6,
      rawTransaction: previous.raw,
    };

    // The coin that is still pending is not in the list.
    expect(await client.getCoins(address)).toEqual([
      {...common, vout: 0, amount: 100_000n},
      {...common, vout: 1, amount: 50_000n},
    ]);
    expect(await client.getCoins(address, {confirmations: 7})).toEqual([]);
    expect(requests.map(({path}) => path)).not.toContain(
      `/tx/${previous.txid}/hex`,
    );
  });

  test('refuses wrong parameters', async () => {
    const client = await createClient();

    await expectAllToReject(
      [client.getCoins('x'), client.getCoins(address, {confirmations: -1})],
      {code: 'INVALID_PARAMETER'},
    );
  });
});

describe('signTransfer', () => {
  const coins = [0, 1, 2].map(vout => ({vout, rawTransaction: previous.raw}));
  const {to, raw, txid, fee} = transfers.p2wpkh;
  const common = {privateKey, to, feeRate: 2, coins};

  test('signs what an independent library signs, without any request', () => {
    const request = jest.spyOn(axios, 'request');
    const client = new BtcClient();

    expect(client.signTransfer({...common, amount: 40_000n})).toEqual({
      raw,
      txid,
      amount: 40_000n,
      fee: BigInt(fee),
    });
    expect(
      client.signTransfer({...common, to: transfers.max.to, amount: 'max'}),
    ).toMatchObject({raw: transfers.max.raw, txid: transfers.max.txid});
    expect(request).not.toHaveBeenCalled();
  });

  test('signs the same as `prepareTransfer` with the coins of a client', async () => {
    const client = await createClient();
    const transfer = {privateKey, to, amount: 120_000n};

    expect(
      new BtcClient().signTransfer({
        ...transfer,
        coins: await client.getCoins(address),
        feeRate: await client.getFeeRate(),
      }),
    ).toEqual(await client.prepareTransfer(transfer));
  });

  test('derives the key from a passphrase', () => {
    const passphrase = 'fixture passphrase, not a wallet';

    expect(() =>
      new BtcClient().signTransfer({
        passphrase,
        to,
        amount: 1000n,
        feeRate: 2,
        coins,
      }),
    ).toThrow('a coin that does not belong to the sender');
  });

  test('a coin counts once, even when it is in the list twice', () => {
    expect(() =>
      new BtcClient().signTransfer({
        ...common,
        coins: [coins[0], coins[0]],
        amount: 120_000n,
      }),
    ).toThrow(expect.objectContaining({code: 'INSUFFICIENT_FUNDS'}));
  });

  test('refuses a fee above `maxFee`', () => {
    const transfer = {...common, amount: 40_000n};
    const client = new BtcClient();

    expect(() => client.signTransfer({...transfer, maxFee: 445n})).toThrow(
      'The fee of 446 satoshi is above the limit of 445 satoshi',
    );
    expect(client.signTransfer({...transfer, maxFee: 446n})).toMatchObject({
      txid,
    });
  });

  test('refuses wrong parameters', () => {
    const valid = {...common, amount: 1000n};

    for (const options of [
      {...valid, feeRate: undefined},
      {...valid, feeRate: 1e6},
      {...valid, coins: undefined},
      {...valid, coins: [{vout: 9, rawTransaction: previous.raw}]},
      {...valid, coins: [{vout: 0, rawTransaction: 'x'}]},
      {...valid, amount: 0n},
      {...valid, to: 'x'},
      // An address of the main network.
      {...valid, network: 'regtest'},
    ]) {
      const {network, ...transfer} = {network: 'mainnet', ...options};
      const client = new BtcClient({network: network as never});

      expect(() => client.signTransfer(transfer as never)).toThrow(
        expect.objectContaining({code: 'INVALID_PARAMETER'}),
      );
    }
  });
});

describe('broadcast', () => {
  const {raw, txid} = transfers.p2wpkh;
  const refuse = (code: number, message: string) => () => {
    throw new RpcError(code, message);
  };

  test.each([
    'txn-already-in-mempool',
    'txn-already-known',
    'Transaction already in block chain',
    'Transaction outputs already in utxo set',
  ])('"%s" is a success', async message => {
    const calls: string[] = [];
    const client = await createClient({
      calls,
      node: {sendrawtransaction: refuse(-27, message)},
    });

    expect(await client.broadcast(raw)).toBe(txid);
    expect(calls).not.toContain('getrawtransaction');
  });

  test('a refused transaction that is in a block is a success', async () => {
    const client = await createClient({
      node: {
        sendrawtransaction: refuse(-25, 'bad-txns-inputs-missingorspent'),
      },
    });

    // `previous` is in a block, and its inputs are spent.
    expect(await client.broadcast(previous.raw)).toBe(previous.txid);
  });

  test('a transaction that every node refuses is REJECTED', async () => {
    const client = await createClient({
      node: {
        sendrawtransaction: refuse(-25, 'bad-txns-inputs-missingorspent'),
      },
    });

    await expect(client.broadcast(raw)).rejects.toMatchObject({
      code: 'REJECTED',
      failures: [{reason: 'RPC error -25: bad-txns-inputs-missingorspent'}],
    });
  });

  test('the next node gets what the first one refuses', async () => {
    const first = await startRpcServer({
      ...nodeMethods,
      sendrawtransaction: refuse(-26, 'min relay fee not met'),
    });
    const second = await startRpcServer({
      ...nodeMethods,
      sendrawtransaction: () => txid,
    });
    const client = await createClient({nodes: [first, second]});

    expect(await client.broadcast(raw)).toBe(txid);
  });

  test('a lost answer is UNAVAILABLE, because the outcome is unknown', async () => {
    const client = await createClient({
      timeout: 200,
      node: {sendrawtransaction: () => new Promise(() => {})},
    });

    await expect(client.broadcast(raw)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: expect.stringContaining('broadcast it again'),
    });
  });

  test('nodes that are all down are UNAVAILABLE', async () => {
    const closed = await getClosedUrl();
    const client = await createClient({nodes: [closed]});

    await expect(client.broadcast(raw)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      failures: [{host: new URL(closed).host, reason: 'ECONNREFUSED'}],
    });
  });

  test('a refusal is not final while the index is behind', async () => {
    const client = await createClient({
      node: {sendrawtransaction: refuse(-25, 'missing inputs')},
      indexer: {'/blocks/tip/height': String(TIP - 1)},
    });

    await expect(client.broadcast(raw)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  test('a refusal that nobody can check is UNAVAILABLE', async () => {
    const client = await createClient({
      indexers: [],
      node: {sendrawtransaction: refuse(-25, 'missing inputs')},
    });

    await expect(client.broadcast(raw)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  test('another id in the answer is no success', async () => {
    const client = await createClient({
      node: {sendrawtransaction: () => 'ab'.repeat(32)},
    });

    await expect(client.broadcast(raw)).rejects.toThrow(
      'another transaction id',
    );
    await expect(client.broadcast('00')).rejects.toMatchObject({
      code: 'INVALID_PARAMETER',
    });
  });
});
