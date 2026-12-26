import {type Endpoint, EndpointError, type EndpointResponse} from './endpoints';

/** The endpoint answered, but not with what the request asks for. */
export const invalidResponse = (what: string) =>
  new EndpointError('unknown', `unexpected response: ${what}`);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw invalidResponse('not JSON');
  }
};

/** Failure for a response with a status other than 2xx. */
export const httpError = (
  endpoint: Endpoint,
  {status, body}: EndpointResponse,
) => {
  const isPage = /^\s*</.test(body);
  const text = isPage ? '' : endpoint.describe(body);

  return new EndpointError(
    status === 400 ? 'refused' : status >= 500 ? 'unknown' : 'not-sent',
    text ? `HTTP ${status}: ${text}` : `HTTP ${status}`,
    {status},
  );
};

export const isSuccess = ({status}: EndpointResponse) =>
  status >= 200 && status < 300;

/** A height, a count or an amount in satoshi. */
export const toInteger = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidResponse(what);
  }

  return value;
};

export const toArray = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw invalidResponse(what);
  }

  return value;
};

export const toRecord = (
  value: unknown,
  what: string,
): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw invalidResponse(what);
  }

  return value;
};

/** Like `Promise.all(items.map(...))` with a few requests at a time. */
export const mapInTurn = async <T, R>(
  items: readonly T[],
  callback: (item: T) => Promise<R>,
  concurrency = 4,
): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let next = 0;

  const work = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await callback(items[index]);
    }
  };

  await Promise.all(
    Array.from({length: Math.min(concurrency, items.length)}, work),
  );

  return results;
};
