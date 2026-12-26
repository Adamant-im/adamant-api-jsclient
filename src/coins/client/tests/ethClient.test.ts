import axios from 'axios';

import {eth, EthClient, erc20Tokens} from '../../eth';
import {TRANSFER_TOPIC} from '../ethTransaction';
import {
  createTestLogger,
  RpcError,
  type RpcMethods,
  startRpcServer,
  startServer,
  stopServers,
  type TestRequest,
} from './testServer';
import vectors from './vectors.json';

const {privateKey} = vectors;
const {transfers} = vectors.eth;
const owner = vectors.eth.address.toLowerCase();
const other = `0x${'22'.repeat(20)}`;
const token = erc20Tokens.USDT;
const TIP = 1000;
const ETH = 10n ** 18n;
const hashOf = (index: number) => `0x${index.toString(16).padStart(64, '0')}`;
const toHex = (value: number | bigint) => `0x${value.toString(16)}`;
const toWord = (value: number | bigint | string) =>
  `0x${(typeof value === 'string' ? value.slice(2) : value.toString(16)).padStart(64, '0')}`;

const createLog = (
  from: string,
  to: string,
  amount: number | bigint,
  {block = TIP, index = 0, contract = token.contract} = {},
) => ({
  address: contract,
  topics: [TRANSFER_TOPIC, toWord(from), toWord(to)],
  data: toWord(amount),
  blockNumber: toHex(block),
  transactionHash: hashOf(block * 100 + index),
  transactionIndex: toHex(index),
});

const nodeMethods: RpcMethods = {
  eth_chainId: () => '0x1',
  eth_blockNumber: () => toHex(TIP),
  eth_getBalance: () => toHex(ETH),
  // `balanceOf`, or the simulation of a transfer.
  eth_call: ({data}) => (data.startsWith('0x70a08231') ? toWord(5000) : '0x'),
  eth_feeHistory: () => ({
    baseFeePerGas: ['0x1', toHex(1_000_000_000)],
    reward: [['0x1'], [toHex(10_000_000)], [toHex(20_000_000)]],
  }),
  eth_estimateGas: ({data}) => toHex(data ? 65_000 : 21_000),
  eth_getTransactionCount: () => '0x0',
  eth_getTransactionByHash: () => null,
  eth_getTransactionReceipt: () => null,
  eth_getBlockByNumber: height => ({timestamp: toHex(5000 + Number(height))}),
};

const createClient = async ({
  node = {},
  calls = [],
  ...options
}: {
  node?: RpcMethods;
  calls?: string[];
  nodes?: string[];
  indexers?: string[];
  chainId?: number;
  timeout?: number;
} = {}) =>
  new EthClient({
    nodes: [await startRpcServer({...nodeMethods, ...node}, calls)],
    indexers: [],
    timeout: 500,
    logger: createTestLogger().logger,
    ...options,
  });

const refuse = (code: number, message: string, data?: string) => (): never => {
  throw new RpcError(code, message, data);
};

const expectAllToReject = (calls: Promise<unknown>[], error: object) =>
  Promise.all(calls.map(call => expect(call).rejects.toMatchObject(error)));

afterEach(async () => {
  jest.restoreAllMocks();
  await stopServers();
});

test('the library has no endpoints of its own', async () => {
  const request = jest.spyOn(axios, 'request');
  const client = new EthClient();

  await expectAllToReject(
    [
      client.getHeight(),
      client.getNonce(owner),
      client.getBalance(owner),
      client.getTransfers(owner, {token}),
      client.getTransaction(transfers.eth.txid),
      client.estimateFee(),
      client.prepareTransfer({privateKey, to: other, amount: 1n}),
      client.broadcast(transfers.eth.raw),
    ],
    {code: 'NOT_CONFIGURED', message: 'No ETH node is configured'},
  );
  await expect(client.getTransfers(owner)).rejects.toMatchObject({
    code: 'NOT_CONFIGURED',
    message: 'No ETH indexer is configured',
  });
  expect(request).not.toHaveBeenCalled();
});

test('the bundled tokens have their contract and decimals', () => {
  expect(erc20Tokens.USDT).toMatchObject({
    contract: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    decimals: 6,
  });
  expect(erc20Tokens.USDC).toMatchObject({
    contract: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    decimals: 6,
  });
  expect(erc20Tokens.DAI).toMatchObject({
    contract: '0x6b175474e89094c44da98b954eedeac495271d0f',
    decimals: 18,
  });
});

describe('the chain', () => {
  test('a node of another chain is not used', async () => {
    const client = await createClient({node: {eth_chainId: () => '0x89'}});

    await expect(client.getHeight()).rejects.toThrow(
      'the node serves another chain',
    );
  });

  test('a wrong chain id is refused', () => {
    expect(() => new EthClient({chainId: 0})).toThrow('`chainId`');
  });

  test('getHeight returns the newest block', async () => {
    expect(await (await createClient()).getHeight()).toBe(TIP);
  });
});

describe('getBalance', () => {
  const balances =
    (latest: bigint, earlier: bigint) =>
    (_: unknown, block: string): string =>
      toHex(Number(block) === TIP ? latest : earlier);

  test('counts what is old enough as confirmed', async () => {
    const blocks: number[] = [];
    const client = await createClient({
      node: {
        eth_getBalance: (_, block) => {
          blocks.push(Number(block));
          return balances(5n, 3n)(_, block);
        },
      },
    });

    expect(await client.getBalance(owner)).toEqual({
      confirmed: 3n,
      pending: 2n,
    });
    expect(blocks.sort((a, b) => a - b)).toEqual([TIP - 12, TIP]);
    await client.getBalance(owner, {confirmations: 5000});
    expect(Math.min(...blocks)).toBe(0);
  });

  test('confirmed is never more than the address has now', async () => {
    const client = await createClient({
      node: {eth_getBalance: balances(1n, 9n)},
    });

    expect(await client.getBalance(owner)).toEqual({
      confirmed: 1n,
      pending: 0n,
    });
  });

  test('reads a token from its contract', async () => {
    const requests: unknown[] = [];
    const client = await createClient({
      node: {
        eth_call: (call, block) => {
          requests.push([call, block]);
          return toWord(5000);
        },
      },
    });

    expect(await client.getBalance(owner, {token})).toEqual({
      confirmed: 5000n,
      pending: 0n,
    });
    expect(requests).toContainEqual([
      {
        to: token.contract,
        data: `0x70a08231${'0'.repeat(24)}${owner.slice(2)}`,
      },
      toHex(TIP),
    ]);
  });

  test.each<[string, RpcMethods]>([
    ['no contract at the address', {eth_call: () => '0x'}],
    ['a number instead of hex', {eth_call: () => 5}],
    ['an error', {eth_call: refuse(-32000, 'missing trie node')}],
  ])('%s is an error, not a zero balance', async (_, node) => {
    const client = await createClient({node});

    await expect(client.getBalance(owner, {token})).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  test('refuses wrong parameters', async () => {
    const client = await createClient();

    await expectAllToReject(
      [
        client.getBalance('0x1'),
        client.getBalance('0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2a'),
        client.getBalance(owner, {confirmations: -1}),
        client.getBalance(owner, {token: {} as never}),
        client.getBalance(owner, {token: null as never}),
      ],
      {code: 'INVALID_PARAMETER'},
    );
  });
});

describe('getTransfers of a token', () => {
  const logsOf =
    (logs: ReturnType<typeof createLog>[]) =>
    ({topics, fromBlock, toBlock}: any) =>
      logs.filter(
        ({topics: own, blockNumber}) =>
          Number(blockNumber) >= Number(fromBlock) &&
          Number(blockNumber) <= Number(toBlock) &&
          topics.every(
            (topic: string | null, index: number) =>
              topic === null || topic === own[index],
          ),
      );

  test('adds up the transfers of a transaction, newest first', async () => {
    const client = await createClient({
      node: {
        eth_getLogs: logsOf([
          createLog(other, owner, 100, {block: 990}),
          createLog(owner, other, 30, {block: 995, index: 1}),
          createLog(other, owner, 7, {block: 995, index: 2}),
          createLog(other, owner, 5, {block: 995, index: 2}),
          createLog(owner, owner, 9, {block: 996}),
        ]),
      },
    });
    const list = await client.getTransfers(owner, {token, fromBlock: 0});

    expect(list.truncated).toBe(false);
    expect(
      list.map(({direction, amount, confirmations}) => [
        direction,
        amount,
        confirmations,
      ]),
    ).toEqual([
      ['outgoing', 0n, 5],
      ['incoming', 12n, 6],
      ['outgoing', 30n, 6],
      ['incoming', 100n, 11],
    ]);
    expect(list[3]).toEqual({
      txid: hashOf(99_000),
      direction: 'incoming',
      amount: 100n,
      confirmations: 11,
      blockHeight: 990,
      blockTime: 5990,
      status: 'confirmed',
    });
  });

  test('says when the search does not cover everything', async () => {
    const tip = 200_000;
    const logs = [
      createLog(other, owner, 1, {block: tip - 60_000}),
      createLog(other, owner, 2, {block: tip - 10}),
      createLog(other, owner, 3, {block: tip}),
    ];
    const client = await createClient({
      node: {
        eth_blockNumber: () => toHex(tip),
        eth_getLogs: logsOf(logs),
      },
    });
    const recent = await client.getTransfers(owner, {token});
    const all = await client.getTransfers(owner, {token, fromBlock: 0});
    const cut = await client.getTransfers(owner, {
      token,
      fromBlock: 0,
      limit: 1,
    });

    expect([recent.length, recent.truncated]).toEqual([2, true]);
    expect([all.length, all.truncated]).toEqual([3, false]);
    expect([cut.length, cut.truncated]).toEqual([1, true]);
    expect(cut[0].amount).toBe(3n);
  });

  test('asks for fewer blocks when the node wants that', async () => {
    const tip = 30_000;
    const find = logsOf([createLog(other, owner, 1, {block: 5})]);
    const client = await createClient({
      node: {
        eth_blockNumber: () => toHex(tip),
        eth_getLogs: filter =>
          Number(filter.toBlock) - Number(filter.fromBlock) >= 3000
            ? refuse(-32005, 'block range is too large')()
            : find(filter),
      },
    });
    const list = await client.getTransfers(owner, {token, fromBlock: 0});

    expect(list).toHaveLength(1);
    expect(list.truncated).toBe(false);
  });

  test.each<[string, unknown]>([
    ['a transfer of another address', [createLog(other, other, 1)]],
    [
      'another event',
      [createLog(other, owner, 1, {contract: `0x${'33'.repeat(20)}`})],
    ],
    ['another event', [{...createLog(other, owner, 1), topics: ['0x1']}]],
    ['event logs', 'x'],
    [
      'transaction hash',
      [{...createLog(other, owner, 1), transactionHash: null}],
    ],
  ])('an answer with "%s" is an error', async (message, logs) => {
    const client = await createClient({node: {eth_getLogs: () => logs}});

    await expect(
      client.getTransfers(owner, {token, fromBlock: 0}),
    ).rejects.toThrow(message);
  });

  test('refuses wrong parameters', async () => {
    const client = await createClient();

    for (const options of [{limit: 0}, {token, fromBlock: -1}]) {
      await expect(client.getTransfers(owner, options)).rejects.toMatchObject({
        code: 'INVALID_PARAMETER',
      });
    }
  });
});

describe('getTransfers of ETH', () => {
  interface Row {
    index: number;
    from: string;
    to: string;
    status?: number;
  }

  /** An indexer that lists `rows`, and a node that knows their transactions. */
  const createHistory = async (
    rows: Row[],
    {height = TIP, node = {}}: {height?: number; node?: RpcMethods} = {},
  ) => {
    const requests: TestRequest[] = [];
    const indexer = await startServer(request => {
      requests.push(request);
      const {path, query} = request;

      if (path === '/max_block') {
        return {body: [{max: height}]};
      }

      const last = /time\.lt\.(\d+)/.exec(query.get('or') ?? '');
      const page = rows
        .filter(
          ({from, to, index}) =>
            [`eq.${from}`, null].includes(query.get('txfrom')) &&
            [`eq.${to}`, null].includes(query.get('txto')) &&
            (!last || index < Number(last[1])),
        )
        .sort((a, b) => b.index - a.index)
        // The server has a lower limit than the client asks for.
        .slice(0, Math.min(Number(query.get('limit')), 2));

      return {
        body: page.map(({index}) => ({
          txhash: hashOf(index),
          block: index,
          time: index,
        })),
      };
    });
    const find = (hash: string) =>
      rows.find(({index}) => hashOf(index) === hash);
    const client = await createClient({
      indexers: [indexer],
      node: {
        eth_getTransactionByHash: hash => {
          const row = find(hash);

          return (
            row && {
              hash,
              from: row.from,
              to: row.to,
              nonce: '0x0',
              value: toHex(row.index),
              blockNumber: toHex(row.index),
            }
          );
        },
        eth_getTransactionReceipt: hash => {
          const row = find(hash);

          return (
            row && {
              status: toHex(row.status ?? 1),
              blockNumber: toHex(row.index),
              gasUsed: '0x5208',
              effectiveGasPrice: '0x1',
              logs: [],
            }
          );
        },
        ...node,
      },
    });

    return {client, requests};
  };

  test('the indexer names the transactions, the node has the data', async () => {
    const {client, requests} = await createHistory([
      {index: 990, from: other, to: owner},
      {index: 991, from: owner, to: other},
      {index: 992, from: other, to: owner, status: 0},
      {index: 993, from: owner, to: owner},
      {index: 994, from: other, to: owner},
      {index: 995, from: other, to: owner},
    ]);
    const list = await client.getTransfers(owner);

    expect(list.truncated).toBe(false);
    expect(
      list.map(({blockHeight, direction, amount}) => [
        blockHeight,
        direction,
        amount,
      ]),
    ).toEqual([
      [995, 'incoming', 995n],
      [994, 'incoming', 994n],
      [993, 'outgoing', 0n],
      // 992 failed.
      [991, 'outgoing', 991n],
      [990, 'incoming', 990n],
    ]);
    expect(list[0]).toEqual({
      txid: hashOf(995),
      direction: 'incoming',
      amount: 995n,
      confirmations: 6,
      blockHeight: 995,
      blockTime: 5995,
      status: 'confirmed',
    });
    expect(requests.every(({method}) => method === 'GET')).toBe(true);
  });

  test('`limit` cuts the list, `fromBlock` reaches the indexer', async () => {
    const {client, requests} = await createHistory(
      [1, 2, 3, 4, 5].map(index => ({index, from: other, to: owner})),
    );
    const list = await client.getTransfers(owner, {limit: 3, fromBlock: 1});

    expect(list).toHaveLength(3);
    expect(list.truncated).toBe(true);
    expect(requests[requests.length - 1].query.get('block')).toBe('gte.1');
    // The indexer runs into a timeout when it is asked for a few rows.
    expect(
      requests
        .filter(({path}) => path === '/ethtxs')
        .every(({query}) => query.get('limit') === '1000'),
    ).toBe(true);
  });

  test('an indexer that is behind the nodes is an error', async () => {
    const {client} = await createHistory([], {height: TIP - 101});

    await expect(client.getTransfers(owner)).rejects.toThrow(
      'The ETH indexers are 101 blocks behind the nodes',
    );
  });

  test('a broken indexer is an error, not an empty list', async () => {
    for (const body of ['<html>', {message: 'x'}, [{txhash: 'x'}]]) {
      const client = await createClient({
        indexers: [
          await startServer(({path}) => ({
            body: path === '/max_block' ? [{max: TIP}] : body,
          })),
        ],
      });

      await expect(client.getTransfers(owner)).rejects.toMatchObject({
        code: 'UNAVAILABLE',
      });
    }

    const failing = await createClient({
      indexers: [
        await startServer(({path}) =>
          path === '/max_block'
            ? {body: [{max: TIP}]}
            : {status: 500, body: 'x'},
        ),
        await startServer(() => ({status: 404, body: ''})),
      ],
    });
    await expect(failing.getTransfers(owner)).rejects.toThrow('HTTP 500: x');
  });
});

describe('getTransaction', () => {
  const hash = hashOf(7);
  const transaction = {
    hash,
    from: vectors.eth.address,
    to: token.contract,
    nonce: '0x5',
    value: '0x9',
  };
  const receipt = {
    status: '0x1',
    blockNumber: toHex(990),
    gasUsed: '0x5208',
    effectiveGasPrice: '0x2',
    logs: [
      createLog(owner, other, 12),
      // An approval and an ERC-721 transfer.
      {address: token.contract, topics: ['0x1', '0x2', '0x3'], data: '0x'},
      {
        address: token.contract,
        topics: [TRANSFER_TOPIC, '0x1', '0x2', '0x3'],
        data: '0x',
      },
    ],
  };
  const find = async (node: RpcMethods) =>
    (await createClient({node})).getTransaction(
      hash.toUpperCase().replace('0X', '0x'),
    );

  test('confirmed, with its token transfers', async () => {
    expect(
      await find({
        eth_getTransactionByHash: () => ({...transaction, blockNumber: '0x1'}),
        eth_getTransactionReceipt: () => receipt,
      }),
    ).toEqual({
      txid: hash,
      status: 'confirmed',
      confirmations: 11,
      blockHeight: 990,
      blockTime: 5990,
      from: owner,
      to: token.contract,
      amount: 9n,
      nonce: 5,
      fee: 42_000n,
      tokenTransfers: [
        {contract: token.contract, from: owner, to: other, amount: 12n},
      ],
    });
  });

  test('failed, without an amount', async () => {
    expect(
      await find({
        eth_getTransactionByHash: () => ({...transaction, to: null}),
        eth_getTransactionReceipt: () => ({
          ...receipt,
          status: '0x0',
          logs: [],
        }),
      }),
    ).toMatchObject({status: 'failed', amount: 0n, to: null, fee: 42_000n});
  });

  test('pending', async () => {
    expect(
      await find({eth_getTransactionByHash: () => transaction}),
    ).toMatchObject({
      status: 'pending',
      confirmations: 0,
      blockHeight: null,
      blockTime: null,
      amount: 9n,
      fee: null,
    });
  });

  test('null when no node knows it', async () => {
    expect(await find({})).toBeNull();
  });

  test('an answer that contradicts itself is an error', async () => {
    await expect(
      find({
        eth_getTransactionByHash: () => ({...transaction, hash: hashOf(8)}),
      }),
    ).rejects.toThrow('another transaction');
    await expect(
      find({
        eth_getTransactionByHash: () => ({...transaction, blockNumber: '0x1'}),
      }),
    ).rejects.toThrow('no receipt of a transaction in a block');
    await expect(
      (await createClient()).getTransaction('0x1'),
    ).rejects.toMatchObject({code: 'INVALID_PARAMETER'});
  });
});

describe('estimateFee', () => {
  test('takes the gas limit of a common transfer', async () => {
    const client = await createClient();
    const maxFeePerGas = 2_010_000_000n;

    expect(await client.estimateFee()).toEqual({
      gasLimit: 21_000n,
      maxFeePerGas,
      maxPriorityFeePerGas: 10_000_000n,
      maxFee: 21_000n * maxFeePerGas,
    });
    expect(await client.estimateFee({token})).toMatchObject({
      gasLimit: 100_000n,
    });
  });

  test('takes the gas of the transfer itself when it is known', async () => {
    const client = await createClient();

    expect(
      await client.estimateFee({token, from: owner, to: other, amount: 5n}),
    ).toMatchObject({gasLimit: 78_000n});
    expect(await client.estimateFee({from: owner, to: other})).toMatchObject({
      gasLimit: 21_000n,
    });
    await expect(client.estimateFee({from: owner})).rejects.toMatchObject({
      code: 'INVALID_PARAMETER',
    });
  });

  test('the priority fee is never zero', async () => {
    const client = await createClient({
      node: {
        eth_feeHistory: () => ({baseFeePerGas: ['0x5'], reward: []}),
      },
    });

    expect(await client.estimateFee()).toMatchObject({
      maxPriorityFeePerGas: 10_000_000n,
    });
  });

  test('refuses a price that cannot be right', async () => {
    const client = await createClient({
      node: {
        eth_feeHistory: () => ({baseFeePerGas: [toHex(ETH)], reward: []}),
      },
    });

    await expect(client.estimateFee()).rejects.toThrow('gas price');
  });
});

test('getNonce counts pending transactions', async () => {
  const client = await createClient({
    node: {
      eth_getTransactionCount: (address, block) =>
        address === owner && block === 'pending' ? '0xc8' : '0x0',
    },
  });

  expect(await client.getNonce(vectors.eth.address)).toBe(200);
  await expect(client.getNonce('0x1')).rejects.toMatchObject({
    code: 'INVALID_PARAMETER',
  });
});

describe('signTransfer', () => {
  const fee = {
    gasLimit: 78_000n,
    maxFeePerGas: 30_000_000_000n,
    maxPriorityFeePerGas: 0n,
  };
  const common = {privateKey, to: other, fee, nonce: 200};

  test('signs what an independent library signs, without any request', () => {
    const request = jest.spyOn(axios, 'request');
    const ethFee = {
      gasLimit: 21_000n,
      maxFeePerGas: 2_010_000_000n,
      maxPriorityFeePerGas: 10_000_000n,
    };

    expect(
      new EthClient().signTransfer({
        ...common,
        amount: ETH,
        nonce: 0,
        fee: ethFee,
      }),
    ).toEqual({
      ...transfers.eth,
      nonce: 0,
      amount: ETH,
      maxFee: 21_000n * 2_010_000_000n,
    });
    expect(
      new EthClient().signTransfer({...common, token, amount: 1_234_567n}),
    ).toMatchObject({...transfers.token, nonce: 200, amount: 1_234_567n});
    expect(
      new EthClient({chainId: 31337}).signTransfer({
        ...common,
        amount: 127n,
        nonce: 2 ** 33,
        fee: {
          gasLimit: 21_000n,
          maxFeePerGas: 1n,
          maxPriorityFeePerGas: 1n,
        },
      }),
    ).toMatchObject(transfers.testChain);
    expect(request).not.toHaveBeenCalled();
  });

  test('signs the same as `prepareTransfer` with the data of a client', async () => {
    const client = await createClient();
    const transfer = {privateKey, to: other, amount: ETH / 2n};

    expect(
      new EthClient().signTransfer({
        ...transfer,
        nonce: await client.getNonce(owner),
        fee: await client.estimateFee({from: owner, ...transfer}),
      }),
    ).toEqual(await client.prepareTransfer(transfer));
  });

  test('refuses a fee above `maxFee`', () => {
    const transfer = {...common, amount: 1n};
    const maxFee = 78_000n * 30_000_000_000n;
    const client = new EthClient();

    expect(() =>
      client.signTransfer({...transfer, maxFee: maxFee - 1n}),
    ).toThrow(expect.objectContaining({code: 'FEE_LIMIT_EXCEEDED'}));
    expect(client.signTransfer({...transfer, maxFee})).toMatchObject({maxFee});
  });

  test('refuses wrong parameters', () => {
    const valid = {...common, amount: 1n};

    for (const options of [
      {...valid, amount: 0n},
      // Only a node knows the balance.
      {...valid, amount: 'max'},
      {...valid, nonce: undefined},
      {...valid, nonce: -1},
      {...valid, fee: undefined},
      {...valid, fee: {...fee, gasLimit: undefined}},
      {...valid, fee: {...fee, maxFeePerGas: undefined}},
      {...valid, fee: {...fee, maxPriorityFeePerGas: undefined}},
      {...valid, fee: {...fee, maxPriorityFeePerGas: 30_000_000_001n}},
      {...valid, to: '0x1'},
      {...valid, to: token.contract, token},
      {...valid, privateKey: undefined},
    ]) {
      expect(() => new EthClient().signTransfer(options as never)).toThrow(
        expect.objectContaining({code: 'INVALID_PARAMETER'}),
      );
    }
  });
});

describe('prepareTransfer', () => {
  const ethTransfer = {privateKey, to: other, amount: ETH / 2n};

  test('signs what an independent library signs, and sends nothing', async () => {
    const calls: string[] = [];
    const client = await createClient({
      calls,
      node: {eth_getBalance: () => toHex(2n * ETH)},
    });

    expect(await client.prepareTransfer({...ethTransfer, amount: ETH})).toEqual(
      {
        ...transfers.eth,
        nonce: 0,
        amount: ETH,
        maxFee: 21_000n * 2_010_000_000n,
      },
    );
    expect(calls).not.toContain('eth_sendRawTransaction');
  });

  test('signs a token transfer', async () => {
    const client = await createClient({
      node: {
        eth_call: ({data}) => (data.length === 74 ? toWord(2_000_000) : '0x'),
      },
    });

    expect(
      await client.prepareTransfer({
        privateKey,
        to: other,
        amount: 1_234_567n,
        token,
        nonce: 200,
        fee: {maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 0n},
      }),
    ).toEqual({
      ...transfers.token,
      nonce: 200,
      amount: 1_234_567n,
      maxFee: 78_000n * 30_000_000_000n,
    });
  });

  test('`max` leaves the highest fee, or all of a token', async () => {
    const client = await createClient();
    const fee = 21_000n * 2_010_000_000n;

    expect(
      await client.prepareTransfer({...ethTransfer, amount: 'max'}),
    ).toMatchObject({amount: ETH - fee, maxFee: fee});
    expect(
      await client.prepareTransfer({...ethTransfer, token, amount: 'max'}),
    ).toMatchObject({amount: 5000n});
  });

  test('takes the next nonce, pending transactions included', async () => {
    const client = await createClient({
      node: {
        eth_getTransactionCount: (_, block) =>
          block === 'pending' ? '0x7' : '0x5',
      },
    });

    expect((await client.prepareTransfer(ethTransfer)).nonce).toBe(7);
    expect(
      (await client.prepareTransfer({...ethTransfer, nonce: 6})).nonce,
    ).toBe(6);
  });

  test('refuses what the balance does not cover', async () => {
    const client = await createClient();
    const poor = await createClient({node: {eth_getBalance: () => '0x5'}});

    await expectAllToReject(
      [
        client.prepareTransfer({...ethTransfer, amount: 2n * ETH}),
        // The fee is on top.
        client.prepareTransfer({...ethTransfer, amount: ETH}),
        client.prepareTransfer({...ethTransfer, token, amount: 5001n}),
        poor.prepareTransfer({...ethTransfer, token, amount: 5n}),
        poor.prepareTransfer({...ethTransfer, amount: 'max'}),
      ],
      {code: 'INSUFFICIENT_FUNDS'},
    );
  });

  test('refuses a fee above `maxFee`', async () => {
    const client = await createClient();
    const maxFee = 21_000n * 2_010_000_000n;

    await expect(
      client.prepareTransfer({...ethTransfer, maxFee: maxFee - 1n}),
    ).rejects.toMatchObject({code: 'FEE_LIMIT_EXCEEDED'});
    expect(
      await client.prepareTransfer({...ethTransfer, maxFee}),
    ).toMatchObject({maxFee});
  });

  test.each<[string, string, RpcMethods]>([
    [
      'REVERTED',
      'a revert',
      {eth_estimateGas: refuse(3, 'execution reverted: blocked', '0x08')},
    ],
    [
      'REVERTED',
      '`false` from a token',
      {
        eth_call: ({data}) =>
          data.startsWith('0x70a08231') ? toWord(5000) : toWord(0),
      },
    ],
    [
      'INSUFFICIENT_FUNDS',
      'a node that misses funds',
      {eth_estimateGas: refuse(-32000, 'insufficient funds for transfer')},
    ],
    [
      'UNAVAILABLE',
      'an unknown result of a token',
      {
        eth_call: ({data}) =>
          data.startsWith('0x70a08231') ? toWord(5000) : '0x1',
      },
    ],
    [
      'UNAVAILABLE',
      'any other error',
      {eth_estimateGas: refuse(-32000, 'busy', 'try later')},
    ],
  ])('%s for %s', async (code, _, node) => {
    const client = await createClient({node});

    await expect(
      client.prepareTransfer({...ethTransfer, token, amount: 5n}),
    ).rejects.toMatchObject({code});
  });

  test('accepts a token that returns `true`', async () => {
    const client = await createClient({
      node: {
        eth_call: ({data}) =>
          data.startsWith('0x70a08231') ? toWord(5000) : toWord(1),
      },
    });

    expect(
      await client.prepareTransfer({...ethTransfer, token, amount: 5n}),
    ).toMatchObject({amount: 5n});
  });

  test('refuses wrong parameters, and never repeats a secret', async () => {
    const client = await createClient();
    const secret = 'my secret words';

    for (const options of [
      {...ethTransfer, amount: 0n},
      {...ethTransfer, amount: 5},
      {...ethTransfer, to: '0x1'},
      // Coins that go there are lost.
      {...ethTransfer, to: `0x${'0'.repeat(40)}`},
      {...ethTransfer, to: token.contract, token},
      {...ethTransfer, nonce: -1},
      {...ethTransfer, maxFee: 1},
      {...ethTransfer, fee: {gasLimit: 5}},
      {
        ...ethTransfer,
        fee: {maxFeePerGas: 1n, maxPriorityFeePerGas: 2n},
      },
      {...ethTransfer, privateKey: secret},
      {...ethTransfer, passphrase: secret},
    ]) {
      const error = await client
        .prepareTransfer(options as never)
        .catch(reason => reason);

      expect(error).toMatchObject({code: 'INVALID_PARAMETER'});
      expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(secret);
    }
  });

  test('a passphrase gives the address of `eth.keys()`', async () => {
    const senders: string[] = [];
    const passphrase = 'fixture passphrase, not a wallet';
    const client = await createClient({
      node: {
        eth_getTransactionCount: sender => {
          senders.push(sender);
          return '0x0';
        },
      },
    });

    await client.prepareTransfer({passphrase, to: other, amount: 1n});
    expect(senders).toEqual([eth.keys(passphrase).address.toLowerCase()]);
  });
});

describe('broadcast', () => {
  const {raw, txid} = transfers.eth;

  test('returns the hash', async () => {
    const client = await createClient({
      node: {eth_sendRawTransaction: () => txid},
    });

    expect(await client.broadcast(raw)).toBe(txid);
  });

  test.each([
    'already known',
    'ALREADY_EXISTS: already known',
    'known transaction',
  ])('"%s" is a success', async message => {
    const client = await createClient({
      node: {eth_sendRawTransaction: refuse(-32000, message)},
    });

    expect(await client.broadcast(raw)).toBe(txid);
  });

  test('a used nonce is a success for the transaction that used it', async () => {
    const node = {eth_sendRawTransaction: refuse(-32000, 'nonce too low')};
    const client = await createClient({node});
    const knowing = await createClient({
      node: {
        ...node,
        eth_getTransactionByHash: hash => ({
          hash,
          from: owner,
          to: other,
          nonce: '0x0',
          value: '0x1',
        }),
      },
    });

    expect(await knowing.broadcast(raw)).toBe(txid);
    await expect(client.broadcast(raw)).rejects.toMatchObject({
      code: 'REJECTED',
      failures: [{reason: 'RPC error -32000: nonce too low'}],
    });
  });

  test('refuses what is no transaction', async () => {
    const client = await createClient();

    for (const value of ['', '0x', '0x7f00', 'zz', undefined]) {
      await expect(client.broadcast(value as never)).rejects.toMatchObject({
        code: 'INVALID_PARAMETER',
      });
    }
  });
});
