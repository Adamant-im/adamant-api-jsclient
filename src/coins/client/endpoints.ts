import axios, {AxiosError, type AxiosRequestConfig} from 'axios';

import {HEALTH_CHECK_TIMEOUT} from '../../helpers/constants';
import {Logger} from '../../helpers/logger';
import {parseRetryAfterMs} from '../../helpers/rateLimit';
import {CoinError, type EndpointFailure} from './errors';
import type {CoinClientOptions} from './types';

const DEFAULT_TIMEOUT_MS = 10_000;
const HEALTH_TTL_MS = 60_000;
const COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 60_000;
/** How long the height of a majority rules out endpoints that are behind it. */
const REFERENCE_HEIGHT_TTL_MS = 60 * 60_000;
const RETRY_DELAY_MS = 500;
/** Providers count requests per second, so a `PatientEndpoint` waits that long. */
const RATE_LIMIT_WAIT_MS = 1000;
const MAX_RATE_LIMIT_WAITS = 10;
/** An endpoint that asks for a longer pause is of no use now. */
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_REASON_LENGTH = 200;

/**
 * - `not-sent`: the endpoint did not get or did not process the request
 * - `refused`: the endpoint understood the request and said no
 * - `unknown`: the request may have had an effect, but the answer is lost
 */
export type FailureKind = 'not-sent' | 'refused' | 'unknown';

/**
 * A failure of one endpoint. It is built from the status and the text of the
 * response, never from an Axios error, because that holds the complete URL.
 */
export class EndpointError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly details: {
      status?: number;
      /** Error code of the JSON-RPC response. */
      rpcCode?: number;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
  }
}

export interface EndpointResponse {
  status: number;
  body: string;
  headers: unknown;
}

export interface RequestOptions {
  /** Appended to the path of the base URL. */
  path?: string;
  query?: Record<string, string>;
  /** Makes the request a POST. An object is sent as JSON. */
  body?: string | object;
  timeout?: number;
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const isRateLimit = (error: unknown): error is EndpointError =>
  error instanceof EndpointError && error.details.status === 429;

const NOT_SENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ERR_CANCELED']);

const describeTransportError = (error: unknown): EndpointError => {
  const code =
    error instanceof AxiosError && /^[A-Z0-9_]+$/.test(error.code ?? '')
      ? (error.code as string)
      : 'request failed';

  if (TIMEOUT_CODES.has(code)) {
    return new EndpointError('unknown', 'timeout');
  }

  return new EndpointError(
    NOT_SENT_CODES.has(code) ? 'not-sent' : 'unknown',
    code,
  );
};

/** One endpoint. Only its host leaves this class. */
export class Endpoint {
  readonly host: string;
  readonly #url: URL;
  readonly #timeout: number;
  readonly #secrets: string[];

  constructor(url: string, timeout: number) {
    // `new URL()` puts its input into the error, and that may hold a key.
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        'An endpoint has to be a complete http or https URL',
      );
    }

    this.#url = new URL(url);
    this.#timeout = timeout;
    this.host = this.#url.host;
    this.#secrets = [
      this.#url.username,
      this.#url.password,
      // Short parts such as `api` or `v3` are no keys.
      ...[
        ...this.#url.pathname.split('/'),
        ...this.#url.searchParams.values(),
      ].filter(part => part.length >= 8),
    ].filter(Boolean);
  }

  /** Text from the endpoint for an error or a log: one line, no access key. */
  describe(text: string): string {
    const redacted = this.#secrets.reduce(
      (result, secret) => result.split(secret).join('***'),
      text,
    );

    return redacted
      .replace(/\s+/g, ' ')
      .replace(/https?:\/\/\S+/g, '<url>')
      .trim()
      .slice(0, MAX_REASON_LENGTH);
  }

  /** Resolves with every status except 429. Rejects with `EndpointError`. */
  async request({
    path = '',
    query = {},
    body,
    timeout = this.#timeout,
  }: RequestOptions): Promise<EndpointResponse> {
    const url = new URL(this.#url);

    if (path) {
      url.pathname = url.pathname.replace(/\/+$/, '') + path;
    }

    for (const [name, value] of Object.entries(query)) {
      url.searchParams.append(name, value);
    }

    const config: AxiosRequestConfig = {
      method: body === undefined ? 'GET' : 'POST',
      url: url.href,
      data: body,
      headers:
        typeof body === 'string' ? {'Content-Type': 'text/plain'} : undefined,
      timeout,
      // `timeout` alone does not stop a response that arrives byte by byte.
      signal: AbortSignal.timeout(timeout),
      // A redirect would turn a POST into a GET.
      maxRedirects: 0,
      maxContentLength: MAX_RESPONSE_BYTES,
      responseType: 'text',
      transformResponse: data => data,
      validateStatus: () => true,
    };

    let response;
    try {
      response = await axios.request<unknown>(config);
    } catch (error) {
      throw describeTransportError(error);
    }

    const {status, headers} = response;

    if (status === 429) {
      throw new EndpointError('not-sent', 'HTTP 429', {
        status,
        retryAfterMs: parseRetryAfterMs(headers),
      });
    }

    return {
      status,
      headers,
      body: typeof response.data === 'string' ? response.data : '',
    };
  }
}

/**
 * An endpoint that no other one can replace. It waits after HTTP 429 and sends
 * the same request again, which is safe because the endpoint did not process
 * it. Free plans allow a few requests per second, fewer than one method of a
 * client needs. From the first 429 on, requests go one at a time.
 */
export class PatientEndpoint extends Endpoint {
  #queue: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #pausedUntil = 0;
  /** Why the last series of attempts ended. Requests in the queue share it. */
  #failure?: {error: EndpointError; at: number};

  async request(options: RequestOptions): Promise<EndpointResponse> {
    if (!this.#queued) {
      try {
        return await super.request(options);
      } catch (error) {
        this.#pause(error, 1);
      }
    }

    const queuedAt = Date.now();
    const turn = this.#queue.then(() => this.#requestInTurn(options, queuedAt));
    this.#queued += 1;
    this.#queue = turn
      .catch(() => {})
      .then(() => {
        this.#queued -= 1;
      });

    return turn;
  }

  async #requestInTurn(options: RequestOptions, queuedAt: number) {
    for (let attempt = 1; ; attempt += 1) {
      if (this.#failure && this.#failure.at >= queuedAt) {
        throw this.#failure.error;
      }
      await delay(Math.max(this.#pausedUntil - Date.now(), 0));

      try {
        return await super.request(options);
      } catch (error) {
        this.#pause(error, attempt + 1);
      }
    }
  }

  /** Plans the next attempt, or throws the error when there is none. */
  #pause(error: unknown, attempt: number) {
    if (!isRateLimit(error)) {
      throw error;
    }

    const wait = error.details.retryAfterMs ?? RATE_LIMIT_WAIT_MS;
    const now = Date.now();

    if (attempt > MAX_RATE_LIMIT_WAITS || wait > MAX_RETRY_AFTER_MS) {
      this.#failure = {error, at: now};
      throw error;
    }
    this.#pausedUntil = now + wait;
  }
}

export interface EndpointPoolOptions extends CoinClientOptions {
  /** What the endpoints are, for errors and logs, such as `BTC node`. */
  label: string;
  urls: readonly string[];
  /** Blocks that an endpoint may be behind the others. */
  maxLag: number;
  /**
   * Reads the height. Rejects when the endpoint must not be used, for example
   * because it serves another network.
   */
  getHeight: (endpoint: Endpoint, timeout: number) => Promise<number>;
}

/**
 * Endpoints that serve the same data, in order of preference.
 *
 * An operation runs against one endpoint at a time and moves on to the next one
 * when it fails, so all requests of one operation see the same chain. Endpoints
 * that are behind the others are not used at all: an old balance is worse than
 * an error.
 */
export class EndpointPool {
  readonly #endpoints: Endpoint[];
  /** The same endpoints for when there is no other one left. */
  readonly #patient: ReadonlyMap<Endpoint, PatientEndpoint>;
  readonly #options: EndpointPoolOptions;
  readonly #logger: Logger;
  readonly #coolingUntil = new Map<Endpoint, number>();
  /** Endpoints whose failed health check is in the log already. */
  readonly #reported = new Set<Endpoint>();
  #inSync: Endpoint[] = [];
  #checkedAt = 0;
  #check?: Promise<void>;
  #reference = {height: 0, at: 0};

  constructor(options: EndpointPoolOptions) {
    const {timeout = DEFAULT_TIMEOUT_MS, urls, logLevel, logger} = options;

    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new CoinError('INVALID_PARAMETER', '`timeout` has to be positive');
    }

    if (!Array.isArray(urls)) {
      throw new CoinError(
        'INVALID_PARAMETER',
        'Endpoints have to be an array of URLs',
      );
    }

    this.#options = options;
    this.#logger = new Logger(logLevel, logger);
    this.#patient = new Map(
      [...new Set(urls)].map(url => [
        new Endpoint(url, timeout),
        new PatientEndpoint(url, timeout),
      ]),
    );
    this.#endpoints = [...this.#patient.keys()];
  }

  /**
   * Result of the first endpoint that completes `operation`. An `EndpointError`
   * moves on to the next endpoint, any other error ends the search.
   */
  async run<T>(operation: (endpoint: Endpoint) => Promise<T>): Promise<T> {
    for (let isRetry = false; ; isRetry = true) {
      const failures: EndpointFailure[] = [];
      let mayRecover = false;

      const endpoints = await this.#usable();

      for (const endpoint of endpoints) {
        const isLast = endpoint === endpoints[endpoints.length - 1];
        const result = await this.#attempt(endpoint, operation, isLast);

        if (!(result instanceof EndpointError)) {
          return result;
        }

        // The last endpoint has waited for its limit already.
        mayRecover ||=
          result.kind !== 'refused' && !(isLast && isRateLimit(result));
        failures.push({host: endpoint.host, reason: result.message});
      }

      if (isRetry || !mayRecover) {
        throw this.#unavailable(failures);
      }

      // An endpoint that was down at the last check may be back by now.
      this.#checkedAt = 0;
      await delay(RETRY_DELAY_MS);
    }
  }

  /**
   * Asks one endpoint after the other until one of them knows the answer.
   * `null` when at least one endpoint answered, and none knows it.
   */
  async find<T>(
    operation: (endpoint: Endpoint) => Promise<T | null>,
  ): Promise<T | null> {
    const failures: EndpointFailure[] = [];
    let answered = false;

    const endpoints = await this.#usable();

    for (const endpoint of endpoints) {
      const isLast = endpoint === endpoints[endpoints.length - 1];
      const result = await this.#attempt(endpoint, operation, isLast);

      if (result instanceof EndpointError) {
        failures.push({host: endpoint.host, reason: result.message});
      } else if (result === null) {
        answered = true;
      } else {
        return result;
      }
    }

    if (!answered) {
      throw this.#unavailable(failures);
    }

    return null;
  }

  /**
   * Hands a request with an effect to one endpoint after the other until one of
   * them accepts it. Every endpoint gets it once at most.
   */
  async submit(operation: (endpoint: Endpoint) => Promise<unknown>): Promise<{
    accepted: boolean;
    failures: (EndpointFailure & {kind: FailureKind})[];
  }> {
    const failures: (EndpointFailure & {kind: FailureKind})[] = [];
    let endpoints: Endpoint[];

    try {
      endpoints = await this.#usable();
    } catch (error) {
      if (error instanceof CoinError && error.code === 'UNAVAILABLE') {
        return {
          accepted: false,
          failures: error.failures.map(failure => ({
            ...failure,
            kind: 'not-sent',
          })),
        };
      }
      throw error;
    }

    for (const endpoint of endpoints) {
      const isLast = endpoint === endpoints[endpoints.length - 1];
      const result = await this.#attempt(endpoint, operation, isLast);

      if (!(result instanceof EndpointError)) {
        return {accepted: true, failures};
      }

      failures.push({
        host: endpoint.host,
        reason: result.message,
        kind: result.kind,
      });
    }

    return {accepted: false, failures};
  }

  async #attempt<T>(
    endpoint: Endpoint,
    operation: (endpoint: Endpoint) => Promise<T>,
    isLast: boolean,
  ): Promise<T | EndpointError> {
    try {
      return await operation(this.#withPatience(endpoint, isLast));
    } catch (error) {
      if (!(error instanceof EndpointError)) {
        throw error;
      }

      if (error.kind !== 'refused') {
        this.#coolingUntil.set(
          endpoint,
          Date.now() +
            Math.min(
              error.details.retryAfterMs ?? COOLDOWN_MS,
              MAX_COOLDOWN_MS,
            ),
        );
      }
      this.#warn(endpoint, error.message);

      return error;
    }
  }

  #withPatience(endpoint: Endpoint, isLast: boolean) {
    return isLast ? (this.#patient.get(endpoint) as Endpoint) : endpoint;
  }

  /** In-sync endpoints, the ones that failed a moment ago last. */
  async #usable(): Promise<Endpoint[]> {
    if (!this.#endpoints.length) {
      throw new CoinError(
        'NOT_CONFIGURED',
        `No ${this.#options.label} is configured`,
      );
    }

    if (!this.#inSync.length || Date.now() - this.#checkedAt > HEALTH_TTL_MS) {
      this.#check ??= this.#checkHealth().finally(() => {
        this.#check = undefined;
      });
      await this.#check;
    }

    const now = Date.now();
    const isCooling = (endpoint: Endpoint) =>
      (this.#coolingUntil.get(endpoint) ?? 0) > now;

    return [
      ...this.#inSync.filter(endpoint => !isCooling(endpoint)),
      ...this.#inSync.filter(isCooling),
    ];
  }

  async #checkHealth() {
    const {
      getHeight,
      maxLag,
      label,
      timeout = DEFAULT_TIMEOUT_MS,
    } = this.#options;
    const checkTimeout = Math.min(timeout, HEALTH_CHECK_TIMEOUT);
    const failures: EndpointFailure[] = [];
    const heights = new Map<Endpoint, number>();
    const exclude = (endpoint: Endpoint, reason: string) => {
      failures.push({host: endpoint.host, reason});

      if (!this.#reported.has(endpoint)) {
        this.#reported.add(endpoint);
        this.#warn(endpoint, reason);
      }
    };

    await Promise.all(
      this.#endpoints.map(async endpoint => {
        try {
          const isOnly = this.#endpoints.length === 1;
          heights.set(
            endpoint,
            await getHeight(this.#withPatience(endpoint, isOnly), checkTimeout),
          );
        } catch (error) {
          if (!(error instanceof EndpointError)) {
            throw error;
          }
          exclude(endpoint, error.message);
        }
      }),
    );

    const {top, size} = findMajority([...heights.values()], maxLag);
    const now = Date.now();
    const {height, at} = this.#reference;
    const lowest =
      Math.max(top, now - at < REFERENCE_HEIGHT_TTL_MS ? height : 0) - maxLag;

    // A single endpoint is no proof that the others are behind.
    if (size > 1 && top >= height) {
      this.#reference = {height: top, at: now};
    }

    // `#endpoints` keeps the order of preference, `heights` does not.
    this.#inSync = this.#endpoints.filter(endpoint => {
      const endpointHeight = heights.get(endpoint);

      if (endpointHeight === undefined) {
        return false;
      }

      if (endpointHeight >= lowest && endpointHeight <= top) {
        this.#reported.delete(endpoint);
        return true;
      }

      exclude(
        endpoint,
        `height ${endpointHeight} is out of sync with ${lowest + maxLag}`,
      );
      return false;
    });
    this.#checkedAt = now;

    if (!this.#inSync.length) {
      throw this.#unavailable(failures);
    }

    this.#logger.debug(
      `[ADAMANT js-api] ${label}: ${this.#inSync.length} of ${this.#endpoints.length} endpoints are in sync at height ${top}`,
    );
  }

  #unavailable(failures: readonly EndpointFailure[]) {
    const reasons = failures.map(({host, reason}) => `${host}: ${reason}`);

    return new CoinError(
      'UNAVAILABLE',
      `No ${this.#options.label} gave a usable answer: ${reasons.join('; ')}`,
      failures,
    );
  }

  #warn(endpoint: Endpoint, reason: string) {
    this.#logger.warn(
      `[ADAMANT js-api] ${this.#options.label} ${endpoint.host}: ${reason}`,
    );
  }
}

/**
 * Highest member and size of the largest group of heights that are within
 * `maxLag` of each other. The higher group wins a tie. A lone endpoint that is
 * far ahead, for example on another branch of the chain, loses this way.
 */
export const findMajority = (heights: readonly number[], maxLag: number) =>
  heights.reduce(
    (best, top) => {
      const size = heights.filter(
        height => height <= top && height >= top - maxLag,
      ).length;

      return size > best.size || (size === best.size && top > best.top)
        ? {top, size}
        : best;
    },
    {top: 0, size: 0},
  );
