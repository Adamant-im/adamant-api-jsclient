import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';

export interface TestRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
}

export interface TestResponse {
  status?: number;
  headers?: Record<string, string>;
  /** An object is sent as JSON. */
  body: unknown;
}

/** The response, or `null` to leave the request without one. */
export type TestHandler = (
  request: TestRequest,
) => TestResponse | null | Promise<TestResponse | null>;

const servers: Server[] = [];

/** HTTP server on a free local port. Returns its URL. */
export const startServer = async (handler: TestHandler): Promise<string> => {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }

    const url = new URL(request.url ?? '/', 'http://localhost');
    const answer = await handler({
      method: request.method ?? '',
      path: url.pathname,
      query: url.searchParams,
      body: Buffer.concat(chunks).toString(),
    });

    if (answer) {
      const {status = 200, headers, body} = answer;
      response.writeHead(status, headers);
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    }
  });

  servers.push(server);
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });

  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

export const stopServers = async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
};

/** Error that a JSON-RPC method of a test server answers with. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: string,
  ) {
    super(message);
  }
}

export type RpcMethods = Record<string, (...params: any[]) => unknown>;

export const answerRpc = async (
  methods: RpcMethods,
  {body}: TestRequest,
): Promise<TestResponse> => {
  const {id, method, params} = JSON.parse(body);

  try {
    if (!methods[method]) {
      throw new RpcError(-32601, 'Method not found');
    }

    return {
      body: {jsonrpc: '2.0', id, result: await methods[method](...params)},
    };
  } catch (error) {
    if (!(error instanceof RpcError)) {
      throw error;
    }
    const {code, message, data} = error;

    return {body: {jsonrpc: '2.0', id, error: {code, message, data}}};
  }
};

/** JSON-RPC server. `calls` gets the name of every method that is called. */
export const startRpcServer = (methods: RpcMethods, calls: string[] = []) =>
  startServer(request => {
    calls.push(JSON.parse(request.body).method);

    return answerRpc(methods, request);
  });

/** URL that refuses connections. */
export const getClosedUrl = async () => {
  const server = createServer();
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const {port} = server.address() as AddressInfo;
  await new Promise(resolve => {
    server.close(resolve);
  });

  return `http://127.0.0.1:${port}`;
};

/** Logger that keeps every message. */
export const createTestLogger = () => {
  const messages: string[] = [];
  const add = (message?: unknown) => {
    messages.push(String(message));
  };

  return {messages, logger: {error: add, warn: add, info: add, log: add}};
};
