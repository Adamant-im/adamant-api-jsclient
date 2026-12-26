import {type Endpoint, EndpointError} from './endpoints';
import {httpError, invalidResponse, isRecord, isSuccess} from './response';

/** The provider did not run the method: a limit, a missing key or no support. */
const RE_NOT_PROCESSED =
  /rate.?limit|too many requests|quota|capacity|cu limit|unauthorized|api.?key|not (available|whitelisted|supported|allowed)|(method|endpoint).*(not found|not exist)/i;

const INTERNAL_ERROR = -32603;
const METHOD_NOT_FOUND = -32601;

let lastId = 0;

const toRpcError = (endpoint: Endpoint, error: unknown, status: number) => {
  const {code, message, data} = isRecord(error)
    ? error
    : {code: undefined, message: error, data: undefined};
  const rpcCode = typeof code === 'number' ? code : undefined;
  // Some providers put the actual reason into `data`. Hex is revert data.
  const details =
    typeof data === 'string' && !data.startsWith('0x') ? `: ${data}` : '';
  const reason = endpoint.describe(
    typeof message === 'string' ? message + details : 'error without a message',
  );

  const isNotProcessed =
    rpcCode === METHOD_NOT_FOUND ||
    status === 401 ||
    status === 403 ||
    RE_NOT_PROCESSED.test(reason);
  const isUnclear = rpcCode === INTERNAL_ERROR;

  return new EndpointError(
    isNotProcessed ? 'not-sent' : isUnclear ? 'unknown' : 'refused',
    `RPC error${rpcCode === undefined ? '' : ` ${rpcCode}`}: ${reason}`,
    {status, rpcCode},
  );
};

/** Result of a JSON-RPC call. An error response rejects with `EndpointError`. */
export const callRpc = async (
  endpoint: Endpoint,
  method: string,
  params: readonly unknown[] = [],
  timeout?: number,
): Promise<unknown> => {
  lastId += 1;
  const response = await endpoint.request({
    body: {jsonrpc: '2.0', id: lastId, method, params},
    timeout,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    parsed = undefined;
  }

  // bitcoind and some providers send errors with a status other than 200.
  if (isRecord(parsed) && parsed.error) {
    throw toRpcError(endpoint, parsed.error, response.status);
  }

  if (!isSuccess(response)) {
    throw httpError(endpoint, response);
  }

  if (!isRecord(parsed) || parsed.result === undefined) {
    throw invalidResponse(`no result of ${method}`);
  }

  return parsed.result;
};
