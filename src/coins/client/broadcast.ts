import {type Endpoint, EndpointError, type EndpointPool} from './endpoints';
import {CoinError} from './errors';
import {invalidResponse} from './response';

/** Only clear statements: everything else is looked up by the id. */
const RE_ALREADY_KNOWN =
  /\btxn-already-(in-mempool|known)\b|\balready in (block chain|utxo set)\b|\balready ?known\b|\bknown transaction\b|\bsame hash was already imported\b/i;

/**
 * Sends a signed transaction to one endpoint after the other until one accepts
 * it. Repeating is safe, because the network counts a transaction only once.
 *
 * A refusal is not final before `isKnown` says so: a node also refuses a
 * transaction that is in a block already, with an error about spent coins or a
 * used nonce.
 */
export const broadcastTo = async ({
  txid,
  pool,
  send,
  isKnown,
}: {
  txid: string;
  pool: EndpointPool;
  /** Id of the transaction, as the endpoint returns it. */
  send: (endpoint: Endpoint) => Promise<unknown>;
  isKnown: () => Promise<boolean>;
}): Promise<string> => {
  const {accepted, failures} = await pool.submit(async endpoint => {
    let returned: unknown;

    try {
      returned = await send(endpoint);
    } catch (error) {
      if (
        error instanceof EndpointError &&
        RE_ALREADY_KNOWN.test(error.message)
      ) {
        return;
      }
      throw error;
    }

    if (typeof returned !== 'string' || returned.toLowerCase() !== txid) {
      throw invalidResponse('another transaction id');
    }
  });

  if (accepted) {
    return txid;
  }

  let isRefused =
    failures.some(({kind}) => kind === 'refused') &&
    !failures.some(({kind}) => kind === 'unknown');

  try {
    if (await isKnown()) {
      return txid;
    }
  } catch (error) {
    if (!(error instanceof CoinError)) {
      throw error;
    }
    isRefused = false;
  }

  const reasons =
    failures.map(({host, reason}) => `${host}: ${reason}`).join('; ') ||
    'no endpoint is configured';

  throw new CoinError(
    isRefused ? 'REJECTED' : 'UNAVAILABLE',
    isRefused
      ? `The network refused the transaction: ${reasons}`
      : `The transaction may not have been sent, broadcast it again: ${reasons}`,
    failures.map(({host, reason}) => ({host, reason})),
  );
};
