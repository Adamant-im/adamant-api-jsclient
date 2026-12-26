# Coin Clients

`BtcClient` and `EthClient` read balances and transfers, estimate fees, and sign
and broadcast transfers for wallets that are derived from an ADAMANT passphrase.
This page covers what both have in common. See also:

- [Bitcoin Client](./bitcoin-client)
- [Ethereum Client](./ethereum-client), ERC-20 tokens included
- [Nodes and Indexers for Coins](./coin-endpoints), a list of suggested ones

All amounts are `bigint` in the smallest unit: satoshi, wei, or the unit of a
token. There are no floating point amounts.

## Nodes and indexers

Everything that a blockchain node can answer comes from a node: the height,
balances, fees, transactions, and broadcasting. An **indexer** only fills the
gaps of the nodes, such as the list of transactions of an address. A transaction
is never sent through an indexer.

| Data                          | Bitcoin                            | Ethereum                          |
| ----------------------------- | ---------------------------------- | --------------------------------- |
| Height, fees, broadcasting    | node                               | node                              |
| Balance                       | indexer lists coins, node has data | node                              |
| Transaction by its id         | node                               | node                              |
| Transfers of an address       | indexer                            | indexer lists them, node has data |
| Token transfers of an address |                                    | node                              |

Bitcoin nodes find a confirmed transaction by its id only when they have an index
(`txindex`). When none of the nodes has one, an indexer names the block, and a
node reads the transaction from it.

The library has no list of its own. Pass the nodes and indexers to use, for
example some of the [suggested ones](./coin-endpoints):

```ts
import {BtcClient} from 'adamant-api/coins/btc';
import {EthClient} from 'adamant-api/coins/eth';

const btcClient = new BtcClient({
  nodes: ['http://user:password@localhost:8332', 'https://btc-node.example'],
  indexers: ['https://btc-indexer.example/api'],
  timeout: 5000,
});

const ethClient = new EthClient({
  nodes: [`https://mainnet.infura.io/v3/${process.env.INFURA_KEY}`],
});
```

Both lists are optional. A method that needs a missing one rejects with
`NOT_CONFIGURED`. [Signing offline](#sign-offline) needs none of them.

The order is the order of preference. The client:

- compares the heights of the endpoints once a minute and does not use one that
  is behind the others, follows another chain, or serves another network;
- moves on to the next endpoint after a timeout, HTTP 429, a wrong answer, or an
  error;
- waits up to 10 seconds and repeats the request after HTTP 429 when there is no
  other endpoint;
- shows only the host of an endpoint in errors and logs, because the rest of the
  URL may hold an access key.

::: warning PRIVACY
An endpoint learns the addresses you ask for and your IP address. Use your own
nodes and indexers when that matters.
:::

## Errors

The methods reject with a `CoinError`. A failed request is never an empty balance
or an empty list. This differs from `AdamantApi`, which returns
[`{success: false}`](./error-handling).

```ts
import {CoinError} from 'adamant-api/coins/btc';

try {
  await client.getBalance(address);
} catch (error) {
  if (error instanceof CoinError && error.code === 'UNAVAILABLE') {
    console.log(error.failures); // [{host, reason}, …]
  }
}
```

| `code`                  | Meaning                                                      |
| ----------------------- | ------------------------------------------------------------ |
| `INVALID_PARAMETER`     | An argument is wrong                                         |
| `NOT_CONFIGURED`        | The client has no nodes or indexers for this method          |
| `INSUFFICIENT_FUNDS`    | The coins do not cover the amount and the fee                |
| `DUST`                  | The amount is too small for the network to relay it          |
| `FEE_LIMIT_EXCEEDED`    | The fee is above `maxFee`                                    |
| `TRANSACTION_TOO_LARGE` | The transfer needs too many inputs for one transaction       |
| `REVERTED`              | The token contract or the recipient refuses the transfer     |
| `REJECTED`              | The nodes refused the transaction, and none of them knows it |
| `UNAVAILABLE`           | No endpoint gave a usable answer                             |

Errors and logs never contain a passphrase or a private key.

## Send without paying twice

`prepareTransfer` signs a transfer and returns its id, but sends nothing. Save the
result before you call `broadcast`:

```ts
const {txid, raw} = await client.prepareTransfer({
  passphrase,
  to,
  amount,
  maxFee,
});

await saveToDatabase({txid, raw});
await client.broadcast(raw);
```

After a crash, or when `broadcast` fails with `UNAVAILABLE`, call `broadcast` with
the **same** `raw` again. The network counts a transaction once, and `broadcast`
takes "already known" as a success. Do not call `prepareTransfer` again for the
same payment while the first transaction may still be confirmed.

`REJECTED` means that the nodes refuse this transaction, for example because its
coins were spent by another one.

::: danger SECURITY
`raw` is a signed transfer: whoever has it can send it. The passphrase and the
private key give access to all coins. Never log them.
:::

## Sign offline

Keys, addresses, and signatures need no network. `signTransfer` signs with data
that you pass, asks no node, and sends nothing. It is not `async`. The machine with
the passphrase can stay offline, while another one reads the data and broadcasts:

```ts
// Online, without the passphrase.
const btcClient = new BtcClient({nodes, indexers});
const coins = await btcClient.getCoins(address);
const feeRate = await btcClient.getFeeRate();

// Offline.
const {txid, raw} = new BtcClient().signTransfer({
  passphrase,
  to,
  amount,
  coins,
  feeRate,
  maxFee,
});

// Online.
await btcClient.broadcast(raw);
```

For ETH and tokens the data is `nonce` and `fee`, see
[Ethereum Client](./ethereum-client#sign-offline). `JSON.stringify` does not
support `bigint`: turn amounts and fees into strings to move them between
machines. `signTransfer` of `BtcClient` does not read `amount` of a coin, because
`rawTransaction` proves it.

ADM transfers and messages can be signed offline as well, see
[Forming and Signing Transactions](./transactions#sign-offline-broadcast-later).

## Confirmations

`confirmations` is `0` for a pending transaction and `1` in the newest block.
`getBalance` returns `{confirmed, pending}`. Set the number of confirmations that
your payments need:

```ts
const {confirmed} = await client.getBalance(address, {confirmations: 3});
```

`getTransfers` returns an array, newest first, with the additional property
`truncated`. It is `true` when there may be more transfers than the list has.

```ts
const transfers = await client.getTransfers(address);

for (const {txid, direction, amount, status} of transfers) {
  console.log(txid, direction, amount, status);
}

if (transfers.truncated) {
  console.log('There may be more transfers');
}
```

The list has one entry per transaction. `amount` is what the address received or
sent in it as a whole, without the fee. A transfer from an address to itself is
`outgoing` with the amount `0n`. `blockTime` is Unix time in seconds.
