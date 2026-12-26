# Nodes and Indexers for Coins

The library has no list of nodes or indexers. You pass the ones to use to the
[coin clients](./coin-clients), as you do for [`AdamantApi`](./library-initialization).
This page suggests some. Your own nodes are the best choice: public ones have
limits, may go away, and learn the addresses you ask for.

## From `adamant-wallets`

The nodes and indexers that ADAMANT Messenger uses. Their current list is in
[`adamant-wallets`](https://github.com/Adamant-im/adamant-wallets) for
[Bitcoin](https://github.com/Adamant-im/adamant-wallets/blob/master/assets/general/bitcoin/info.json)
and [Ethereum](https://github.com/Adamant-im/adamant-wallets/blob/master/assets/general/ethereum/info.json),
under `nodes` and `services`.

```ts
const btcClient = new BtcClient({
  nodes: [
    'https://btcnode3.adamant.im/bitcoind',
    'https://btcnode3.bbry.org/bitcoind',
  ],
  indexers: ['https://btcnode3.adamant.im', 'https://btcnode3.bbry.org'],
});

const ethClient = new EthClient({
  nodes: ['https://ethnode3.adamant.im', 'https://ethnode2.bbry.org'],
  indexers: ['https://ethnode3.adamant.im', 'https://ethnode2.bbry.org'],
});
```

## Public, without a key

Checked with the clients in December 2026. Add them after your main nodes as a
fallback.

```ts
const publicBtcNodes = [
  'https://public-btc.nownodes.io',
  'https://bitcoin-rpc.publicnode.com',
  'https://api.zan.top/btc-mainnet',
];

const publicBtcIndexers = [
  'https://blockstream.info/api',
  'https://mempool.space/api',
  'https://btcscan.org/api',
  'https://mempool.bitaroo.net/api',
];

const publicEthNodes = [
  'https://eth.api.pocket.network',
  'https://public-eth.nownodes.io',
  'https://gateway.tenderly.co/public/mainnet',
];
```

There is no public indexer for ETH in this list. Only `getTransfers` without
`token` needs one.

## With a free key

Sign up, create a key, and put it into the URL. Keep the key out of your code, for
example in an environment variable. The clients never show it in errors and logs.

| Provider                                 | Coin | URL                                                  |
| ---------------------------------------- | ---- | ---------------------------------------------------- |
| [Infura](https://www.infura.io)          | ETH  | `https://mainnet.infura.io/v3/<API_KEY>`             |
| [Alchemy](https://dashboard.alchemy.com) | ETH  | `https://eth-mainnet.g.alchemy.com/v2/<API_KEY>`     |
| [Alchemy](https://dashboard.alchemy.com) | BTC  | `https://bitcoin-mainnet.g.alchemy.com/v2/<API_KEY>` |

```ts
const ethClient = new EthClient({
  nodes: [
    `https://mainnet.infura.io/v3/${process.env.INFURA_KEY}`,
    ...publicEthNodes,
  ],
});
```

Free plans allow [a few requests per second](https://docs.metamask.io/services/get-started/pricing/).
The client then moves on to the next node. When there is none, it waits and
repeats the request, so `getTransfers` may take several seconds.

A free Alchemy key reads only
[10 blocks per `eth_getLogs` request](https://support.alchemy.com/articles/1883074130-why-do-i-see-a-free-tier-error-when-calling-eth-getlogs-with-a-large-block-range).
Put another node before it when you use `getTransfers` for tokens.
