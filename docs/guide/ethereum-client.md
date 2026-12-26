# Ethereum Client

```ts
import {erc20Tokens, eth, EthClient} from 'adamant-api/coins/eth';

const client = new EthClient({nodes, indexers});
const {address} = eth.keys(passphrase);
const token = erc20Tokens.USDT;
```

See [Nodes and Indexers for Coins](./coin-endpoints) for `nodes` and `indexers`.
Only `getTransfers` for ETH needs an indexer.

Read [Coin Clients](./coin-clients) first: endpoints, errors, and how to send a
transfer without paying twice.

## Tokens

`erc20Tokens` holds the ERC-20 tokens from [`adamant-wallets`](./wallet-metadata),
such as USDT, USDC, and DAI, with their contract and decimals. The client accepts
any other token as well:

```ts
await client.getBalance(address, {
  token: {contract: '0x…', decimals: 18},
});
```

Leave out `token` for ETH.

## Balance and transfers

```ts
await client.getHeight(); // 25412345

await client.getBalance(address, {confirmations: 12});
await client.getBalance(address, {token});
// {confirmed: 5000000n, pending: 0n}

await client.getTransfers(address, {token, fromBlock: 25_400_000});
// [{txid, direction, amount, confirmations, blockHeight, blockTime, status}, …]

await client.getTransaction(hash);
// {txid, status, confirmations, …, from, to, amount, nonce, fee, tokenTransfers}
```

- `confirmed` is the balance in the block `latest - confirmations`, but never more
  than the address has now. `confirmations` is `12` by default. Most nodes only
  know the balances of the last 128 blocks.
- **Token transfers** come from the events of the contract on a node. Without
  `fromBlock` the client searches the last 50,000 blocks, about a week, and sets
  `truncated`. Pass a recent `fromBlock` for an address with thousands of
  transfers a day, because nodes need too long for all of them.
- **ETH transfers** come from an indexer, and a node confirms each one. ETH that a
  contract sent is not in this list, and some exchanges pay out this way. It is in
  the balance, so rely on `getBalance` for incoming ETH.
- `getTransfers` lists successful transfers in blocks. `getTransaction` also knows
  the status `pending` and `failed`, and returns `null` for an unknown
  transaction.
- Addresses in results are in lower case.

## Fees

```ts
const fee = await client.estimateFee({token});
// {gasLimit, maxFeePerGas, maxPriorityFeePerGas, maxFee}
```

`maxFee` is the highest possible fee in wei. The paid fee is usually lower. With
`from`, `to`, and `amount` the gas limit is the one of this very transfer.

Tokens are sent from an address that also has ETH for the fee.

## Transfers

```ts
const {txid, raw, nonce, amount, maxFee} = await client.prepareTransfer({
  passphrase, // or privateKey
  to: '0x…',
  amount: 5_000_000n, // or 'max'
  token,
  maxFee: 2_000_000_000_000_000n,
});

// Save `txid`, `raw` and `nonce` here.
await client.broadcast(raw);
```

- An address in mixed case has to have a valid EIP-55 checksum.
- `max` sends the whole balance of a token. For ETH it is the balance minus the
  highest possible fee, so a small rest stays.
- The client simulates the transfer first, and refuses it with `REVERTED` when it
  would fail.
- Transactions are of type 2 (EIP-1559).

::: warning SEVERAL TRANSFERS FROM ONE ADDRESS
`nonce` puts the transactions of an address in order. By default the client takes
the next one, pending transactions included. A transfer that you have prepared but
not sent is unknown to the nodes: prepare the next one after `broadcast`, or pass
`nonce` yourself. Of two transactions with the same `nonce` only one can be
confirmed.
:::

## Sign offline

`signTransfer` signs without a node, and `new EthClient()` is enough for it. Get the
nonce and the fee from a client with nodes:

```ts
const nonce = await client.getNonce(address);
const fee = await client.estimateFee({token, from: address, to, amount});

const {txid, raw, maxFee} = new EthClient().signTransfer({
  passphrase, // or privateKey
  to,
  amount,
  token,
  nonce,
  fee,
});
```

::: warning
Only a node can check the balance and whether the token accepts the transfer.
`estimateFee` with `from` and `to` does the latter. `signTransfer` checks neither,
and a transfer that fails in a block still costs its fee.
:::

## Another chain

```ts
const client = new EthClient({
  chainId: 31337,
  nodes: ['http://localhost:8545'],
});
```

The client does not use a node with another chain id.

For all options and types, see the [API Reference](/api/coins/eth/).
