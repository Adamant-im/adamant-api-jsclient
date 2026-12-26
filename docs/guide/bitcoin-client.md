# Bitcoin Client

```ts
import {btc, BtcClient} from 'adamant-api/coins/btc';

const client = new BtcClient({nodes, indexers});
const {address} = btc.keys(passphrase);
```

See [Nodes and Indexers for Coins](./coin-endpoints) for `nodes` and `indexers`.

Read [Coin Clients](./coin-clients) first: endpoints, errors, and how to send a
transfer without paying twice.

## Balance and transfers

```ts
await client.getHeight(); // 981685

await client.getBalance(address, {confirmations: 2});
// {confirmed: 150000n, pending: 0n}

await client.getTransfers(address, {limit: 100});
// [{txid, direction, amount, confirmations, blockHeight, blockTime, status}, …]

await client.getTransaction(txid);
// {txid, status, confirmations, blockHeight, blockTime, fee, inputs, outputs}
```

- `getBalance` counts unspent coins. An indexer lists them, and a node tells the
  amount and the confirmations of each one. Coins that a pending transaction
  spends do not count. `confirmations` is `1` by default.
- `getTransfers` comes from an indexer. Before you act on a payment, check it with
  `getBalance` or `getTransaction`, which read from a node.
- `getTransaction` returns `null` when no node knows the transaction. `address` of
  an output is `null` when the script has none, such as `OP_RETURN`.

### Why a balance needs an indexer

A passphrase gives one Bitcoin address, but the address has no balance in a block.
Every payment to it creates a separate **coin** (UTXO), the balance is their sum,
and a transfer names each coin that it spends. A Bitcoin node knows a coin by the
transaction that created it, and has no list of the coins of an address. The
indexer only gives this list. Everything else about a coin comes from a node.

## Fee rate

```ts
await client.getFeeRate({targetBlocks: 3}); // satoshi per virtual byte
```

The rate is never below `1`, even when the nodes estimate less. A part of the
network does not relay lower rates.

## Transfers

```ts
const {txid, raw, amount, fee} = await client.prepareTransfer({
  passphrase, // or privateKey
  to: 'bc1q…',
  amount: 50_000n, // or 'max'
  feeRate: 5, // default: getFeeRate()
  maxFee: 10_000n,
});

// Save `txid` and `raw` here.
await client.broadcast(raw);
```

- The recipient may have any type of address: P2PKH, P2SH, P2WPKH, P2WSH, or
  P2TR. The client checks its checksum.
- `max` sends all confirmed coins minus the fee.
- Change goes back to the sender. Change that is too small to be relayed is added
  to the fee.
- `confirmations` sets how many confirmations a coin needs to be spent. The
  default is `1`.
- `maxFee` stops a transfer before it is signed when the fee is higher.
- The transaction signals replace-by-fee (BIP-125).

The client checks the amount of every coin against the transaction that created
it. A wrong answer of an endpoint can't raise the fee.

## Sign offline

`signTransfer` signs without a node or an indexer, and `new BtcClient()` is enough
for it. Get the coins and the fee rate from a client with nodes:

```ts
const coins = await client.getCoins(address, {confirmations: 1});
// [{txid, vout, amount, confirmations, rawTransaction}, …]
const feeRate = await client.getFeeRate();

const {txid, raw, amount, fee} = new BtcClient().signTransfer({
  passphrase, // or privateKey
  to: 'bc1q…',
  amount: 50_000n, // or 'max' for all `coins`
  coins,
  feeRate,
  maxFee: 10_000n,
});
```

It chooses among `coins` and checks everything as `prepareTransfer` does. If a coin
was spent in the meantime, `broadcast` rejects with `REJECTED` and nothing is paid.

## Test networks

```ts
const client = new BtcClient({
  network: 'regtest', // or 'testnet'
  nodes: ['http://user:password@localhost:18443'],
  indexers: ['http://localhost:3002'],
});
```

`btc.keys()` always returns the address on the main network.

For all options and types, see the [API Reference](/api/coins/btc/).
