import {inspect} from 'node:util';

import {Endpoint, EndpointPool, findMajority} from '../endpoints';
import type {CoinError} from '../errors';
import {callRpc} from '../jsonRpc';
import {toInteger} from '../response';
import {
  answerRpc,
  createTestLogger,
  getClosedUrl,
  RpcError,
  startRpcServer,
  startServer,
  stopServers,
  type TestResponse,
} from './testServer';

const getHeight = async (endpoint: Endpoint, timeout?: number) =>
  toInteger(await callRpc(endpoint, 'height', [], timeout), 'height');

const createPool = (urls: string[], options = {}) => {
  const {messages, logger} = createTestLogger();
  const pool = new EndpointPool({
    label: 'test node',
    urls,
    maxLag: 2,
    getHeight,
    timeout: 300,
    logger,
    ...options,
  });

  return {
    pool,
    messages,
    ask: () => pool.run(endpoint => callRpc(endpoint, 'value')),
  };
};

/** A server that is in sync, but answers `value` with `answer`. */
const startBroken = (answer: TestResponse | null, calls: string[] = []) =>
  startServer(request => {
    const {method} = JSON.parse(request.body);
    calls.push(method);

    return method === 'height'
      ? answerRpc({height: () => 100}, request)
      : answer;
  });

const startHealthy = (value: unknown, height = 100, calls: string[] = []) =>
  startRpcServer({height: () => height, value: () => value}, calls);

const getError = async (promise: Promise<unknown>): Promise<CoinError> =>
  promise.then(
    () => {
      throw new Error('The promise was expected to reject');
    },
    error => error,
  );

afterEach(async () => {
  jest.restoreAllMocks();
  await stopServers();
});

describe('options', () => {
  test('an invalid URL is refused without showing it', () => {
    for (const url of ['ftp://host/secret-key-1', 'secret-key-1', '']) {
      expect(() => createPool([url])).toThrow(
        expect.objectContaining({
          code: 'INVALID_PARAMETER',
          message: 'An endpoint has to be a complete http or https URL',
        }),
      );
    }
  });

  test('an invalid timeout and list are refused', () => {
    expect(() => createPool([], {timeout: 0})).toThrow('`timeout`');
    expect(() => createPool('http://host' as never)).toThrow('array');
  });

  test('a pool without endpoints says so', async () => {
    const {pool, ask} = createPool([]);
    const error = {
      code: 'NOT_CONFIGURED',
      message: 'No test node is configured',
    };

    await expect(ask()).rejects.toMatchObject(error);
    await expect(pool.find(async () => 1)).rejects.toMatchObject(error);
    await expect(pool.submit(async () => 1)).rejects.toMatchObject(error);
  });
});

test('findMajority returns the top of the largest group', () => {
  expect(findMajority([], 2)).toEqual({top: 0, size: 0});
  expect(findMajority([100, 101, 90], 2)).toEqual({top: 101, size: 2});
  // One endpoint that follows another chain does not win.
  expect(findMajority([100, 106_000, 101], 2)).toEqual({top: 101, size: 2});
  expect(findMajority([100, 200], 2)).toEqual({top: 200, size: 1});
});

describe('failover', () => {
  test('the first endpoint in sync gets the requests', async () => {
    const calls: string[] = [];
    const {ask} = createPool([
      await startHealthy('first'),
      await startHealthy('second', 101, calls),
    ]);

    expect(await ask()).toBe('first');
    expect(await ask()).toBe('first');
    expect(calls).toEqual(['height']);
  });

  test.each<[string, TestResponse | null, string]>([
    ['a timeout', null, 'timeout'],
    ['HTTP 429', {status: 429, body: ''}, 'HTTP 429'],
    ['HTTP 502 with a page', {status: 502, body: '<html>x'}, 'HTTP 502'],
    [
      'a page instead of JSON',
      {body: '<html>'},
      'unexpected response: no result',
    ],
    [
      'JSON without a result',
      {body: {id: 1}},
      'unexpected response: no result',
    ],
    [
      'a JSON-RPC error',
      {body: {error: {code: -32000, message: 'header not found'}}},
      'RPC error -32000: header not found',
    ],
    ['an error as text', {body: {error: 'no key'}}, 'RPC error: no key'],
    [
      'a redirect',
      {status: 302, headers: {location: 'http://127.0.0.1:1/'}, body: ''},
      'HTTP 302',
    ],
  ])('%s moves on to the next endpoint', async (_, answer, reason) => {
    const broken = await startBroken(answer);
    const {ask, messages} = createPool([broken, await startHealthy('ok')]);

    expect(await ask()).toBe('ok');
    expect(messages).toEqual([
      expect.stringContaining(`test node ${new URL(broken).host}: ${reason}`),
    ]);
  });

  test('an endpoint that failed goes last for a while', async () => {
    const calls: string[] = [];
    const broken = await startBroken({status: 500, body: ''}, calls);
    const {ask} = createPool([broken, await startHealthy('ok')]);
    const now = Date.now();

    await ask();
    await ask();
    expect(calls).toEqual(['height', 'value']);

    jest.spyOn(Date, 'now').mockReturnValue(now + 40_000);
    await ask();
    expect(calls).toEqual(['height', 'value', 'value']);
  });

  test('a refusal does not send the endpoint to the end', async () => {
    const calls: string[] = [];
    const refusing = await startBroken(
      {body: {error: {code: 1, message: 'no'}}},
      calls,
    );
    const {ask} = createPool([refusing, await startHealthy('ok')]);

    await ask();
    await ask();
    expect(calls).toEqual(['height', 'value', 'value']);
  });

  test('a failure of all endpoints is an error that names them', async () => {
    const calls: string[] = [];
    const broken = await startBroken({status: 500, body: 'oops'}, calls);
    const closed = await getClosedUrl();
    const {ask, messages} = createPool([broken, closed]);
    const error = await getError(ask());

    expect(error).toMatchObject({
      name: 'CoinError',
      code: 'UNAVAILABLE',
      failures: [{host: new URL(broken).host, reason: 'HTTP 500: oops'}],
    });
    // One more round, because the failure may be over by then.
    expect(calls).toEqual(['height', 'value', 'height', 'value']);
    // The endpoint that is down is in the log once.
    expect(
      messages.filter(message => message.includes('ECONNREFUSED')),
    ).toHaveLength(1);
  });

  test('a short outage is not an error', async () => {
    let requests = 0;
    const {ask} = createPool([
      await startRpcServer({
        height: () => 100,
        value: () => {
          requests += 1;
          if (requests === 1) {
            throw new RpcError(-32603, 'internal error');
          }
          return 'ok';
        },
      }),
    ]);

    expect(await ask()).toBe('ok');
  });

  test('a refusal by all endpoints is not repeated', async () => {
    const calls: string[] = [];
    const {ask} = createPool([
      await startBroken({body: {error: {code: 1, message: 'no'}}}, calls),
    ]);

    await expect(ask()).rejects.toThrow('RPC error 1: no');
    expect(calls).toEqual(['height', 'value']);
  });

  test('an error of the caller ends the search', async () => {
    const calls: string[] = [];
    const {pool} = createPool([
      await startHealthy(1),
      await startHealthy(1, 100, calls),
    ]);
    const failure = new Error('not enough coins');

    await expect(pool.run(() => Promise.reject(failure))).rejects.toBe(failure);
    expect(calls).toEqual(['height']);
  });

  test('a programming error in the health check is not hidden', async () => {
    const failure = new TypeError('bug');
    const {ask} = createPool([await startHealthy(1)], {
      getHeight: () => Promise.reject(failure),
    });

    await expect(ask()).rejects.toBe(failure);
  });
});

describe('a rate limit of the last endpoint', () => {
  /** Answers `value`, but refuses the requests whose numbers are in `limited`. */
  const startLimited = async (
    limited: (request: number) => boolean,
    retryAfter: string | undefined = '0.02',
  ) => {
    const state = {requests: 0, active: 0, mostActive: 0};
    const url = await startServer(async request => {
      if (JSON.parse(request.body).method === 'height') {
        return answerRpc({height: () => 100}, request);
      }

      state.requests += 1;
      const isLimited = limited(state.requests);
      state.active += 1;
      state.mostActive = Math.max(state.mostActive, state.active);
      await new Promise(resolve => {
        setTimeout(resolve, 5);
      });
      state.active -= 1;

      return isLimited
        ? {
            status: 429,
            headers: retryAfter ? {'retry-after': retryAfter} : undefined,
            body: '',
          }
        : answerRpc({value: () => 'ok'}, request);
    });

    return {url, state};
  };

  test('the same request is sent again after a pause', async () => {
    const {url, state} = await startLimited(request => request <= 3);
    const {ask, messages} = createPool([url]);

    expect(await ask()).toBe('ok');
    expect(state.requests).toBe(4);
    expect(messages).toEqual([]);
  });

  test('the pause is a second without a header', async () => {
    const {url} = await startLimited(request => request === 1, '');
    const {ask} = createPool([url]);
    const startedAt = Date.now();

    expect(await ask()).toBe('ok');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(990);
  });

  test('requests go one at a time from then on', async () => {
    const {url, state} = await startLimited(request => request <= 5);
    const {pool} = createPool([url]);
    const work = async (endpoint: Endpoint) => {
      const first = await Promise.all(
        [1, 2, 3, 4, 5].map(() => callRpc(endpoint, 'value')),
      );
      return first.join();
    };

    expect(await pool.run(work)).toBe('ok,ok,ok,ok,ok');
    expect(state).toMatchObject({requests: 10, mostActive: 5});

    // All at once again, as the queue is empty.
    state.mostActive = 0;
    expect(await pool.run(work)).toBe('ok,ok,ok,ok,ok');
    expect(state).toMatchObject({requests: 15, mostActive: 5});
  });

  test('it gives up after ten pauses, for all waiting requests', async () => {
    const {url, state} = await startLimited(() => true, '0.001');
    const {pool} = createPool([url]);

    await expect(
      pool.run(endpoint =>
        Promise.all([callRpc(endpoint, 'value'), callRpc(endpoint, 'value')]),
      ),
    ).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      failures: [{reason: 'HTTP 429'}],
    });
    // Two at once, then ten attempts of the first one.
    expect(state.requests).toBe(12);
  });

  test('a long pause is not worth waiting for', async () => {
    const {url, state} = await startLimited(() => true, '3600');

    await expect(createPool([url]).ask()).rejects.toThrow('HTTP 429');
    expect(state.requests).toBe(1);
  });

  test('another failure is not repeated here', async () => {
    const calls: string[] = [];
    const url = await startBroken({status: 500, body: ''}, calls);

    await expect(
      createPool([url]).pool.find(endpoint => callRpc(endpoint, 'value')),
    ).rejects.toThrow('HTTP 500');
    expect(calls).toEqual(['height', 'value']);
  });

  test('nobody waits while there is another endpoint', async () => {
    const {url, state} = await startLimited(() => true);
    const {ask} = createPool([url, await startHealthy('second')]);

    expect(await ask()).toBe('second');
    expect(state.requests).toBe(1);
  });

  test('a request with an effect waits as well', async () => {
    const {url, state} = await startLimited(request => request === 1);
    const {pool} = createPool([url]);

    expect(await pool.submit(endpoint => callRpc(endpoint, 'value'))).toEqual({
      accepted: true,
      failures: [],
    });
    expect(state.requests).toBe(2);
  });
});

describe('height comparison', () => {
  test('an endpoint that is behind gets no requests', async () => {
    const calls: string[] = [];
    const behind = await startHealthy('old', 97, calls);
    const {ask, messages} = createPool([
      behind,
      await startHealthy('new', 100),
    ]);

    expect(await ask()).toBe('new');
    expect(calls).toEqual(['height']);
    expect(messages[0]).toContain('height 97 is out of sync with 100');
  });

  test('a lag within the limit is fine', async () => {
    const {ask} = createPool([
      await startHealthy('close', 98),
      await startHealthy('new', 100),
    ]);

    expect(await ask()).toBe('close');
  });

  test('a lone endpoint that is far ahead gets no requests', async () => {
    const {ask} = createPool([
      await startHealthy('other chain', 5000),
      await startHealthy('a', 100),
      await startHealthy('b', 101),
    ]);

    expect(await ask()).toBe('a');
  });

  test('an old endpoint stays out when the others go down', async () => {
    let isDown = false;
    const height = () => {
      if (isDown) {
        throw new RpcError(-32603, 'down');
      }
      return 100;
    };
    const {ask} = createPool([
      await startRpcServer({height, value: () => 'a'}),
      await startRpcServer({height, value: () => 'b'}),
      await startHealthy('old', 50),
    ]);

    expect(await ask()).toBe('a');

    isDown = true;
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await expect(ask()).rejects.toThrow('height 50 is out of sync with 100');
  });

  test('heights are read again after a minute', async () => {
    const calls: string[] = [];
    const {ask} = createPool([await startHealthy(1, 100, calls)]);
    const now = Date.now();

    await Promise.all([ask(), ask()]);
    expect(calls.filter(call => call === 'height')).toHaveLength(1);

    jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    await ask();
    expect(calls.filter(call => call === 'height')).toHaveLength(2);
  });
});

describe('find', () => {
  const find = (pool: EndpointPool) =>
    pool.find(endpoint => callRpc(endpoint, 'value'));

  test('asks until an endpoint knows the answer', async () => {
    const {pool} = createPool([
      await startHealthy(null),
      await startBroken({status: 500, body: ''}),
      await startHealthy('found'),
    ]);

    expect(await find(pool)).toBe('found');
  });

  test('null needs at least one endpoint that answers', async () => {
    const broken = await startBroken({status: 500, body: ''});

    expect(
      await find(createPool([broken, await startHealthy(null)]).pool),
    ).toBeNull();
    await expect(find(createPool([broken]).pool)).rejects.toThrow('HTTP 500');
  });
});

describe('access keys', () => {
  const key = 'k3y-0123456789abcdef';
  const inspectAll = (value: unknown) =>
    [
      inspect(value, {depth: 20, showHidden: true, getters: true}),
      JSON.stringify(value),
      String(value),
      (value as Error).stack,
    ].join('\n');

  test.each([
    ['the path', (url: string) => `${url}/v3/${key}`],
    ['the query', (url: string) => `${url}/?apikey=${key}`],
    ['the password', (url: string) => url.replace('//', `//user:${key}@`)],
  ])('a key in %s is in no error, log or property', async (_, addKey) => {
    // The server repeats the key, as some do in their messages.
    const echo = await startBroken({
      status: 403,
      body: {error: {code: 1, message: `${key} is not allowed at ${key}`}},
    });
    const page = await startBroken({status: 404, body: `no /v3/${key}`});
    const {ask, pool, messages} = createPool(
      [echo, page, await startBroken(null), await getClosedUrl()].map(addKey),
    );
    const error = await getError(ask());

    expect(error.failures).toHaveLength(3);
    expect(error.failures[0]).toEqual({
      host: new URL(echo).host,
      reason: 'RPC error 1: *** is not allowed at ***',
    });
    expect(inspectAll(error)).not.toContain(key);
    expect(inspectAll(pool)).not.toContain(key);
    expect(messages.length).toBeGreaterThan(3);
    expect(messages.join('\n')).not.toContain(key);
  });

  test('the request itself has the key', async () => {
    const seen: string[] = [];
    const url = await startServer(({path, query}) => {
      seen.push(`${path}?${query}`);
      return {body: 'ok'};
    });

    await new Endpoint(`${url}/v3/${key}/?token=${key}`, 1000).request({
      path: '/tx',
      query: {limit: '5'},
    });
    expect(seen).toEqual([`/v3/${key}/tx?token=${key}&limit=5`]);
  });
});

test('an error message from an endpoint is one short line', () => {
  const endpoint = new Endpoint('http://host/api', 1000);

  expect(endpoint.describe('a\n  b\thttps://other/api?x=1 c')).toBe(
    'a b <url> c',
  );
  expect(endpoint.describe('x'.repeat(5000))).toHaveLength(200);
});
