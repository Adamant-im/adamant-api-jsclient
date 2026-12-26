# ADAMANT JavaScript API

`adamant-api` is the TypeScript/Node.js SDK for the ADAMANT blockchain. It provides resilient ADM node access, account and transaction primitives, encrypted messaging, WebSocket subscriptions, and deterministic helpers for supported external wallets.

📚 **Documentation:** [js.docs.adamant.im](https://js.docs.adamant.im)

> Built and maintained by the ADAMANT developer community and **cryptofoundry**.
> Want custom crypto software, bots, payments or blockchain infrastructure built by engineers with production blockchain experience? [Tell us what to build](https://adamant.business#contact).
>

## Features

- Automatic ADM node health checks, retries, failover, and height-aware node selection
- Typed blockchain API requests and response DTOs
- ADM passphrase hashing, keypair and address derivation
- Message encryption and decryption
- Transaction construction, hashing, signing, and ID calculation
- WebSocket subscriptions for incoming transactions, new blocks, and account balance changes
- Optional BTC, ETH, DASH, and DOGE wallet derivation and address validation
- Optional BTC and ETH clients, ERC-20 tokens included: balances, transfers, fees, signing, and broadcasting with failover
- Pinned, reproducible OpenAPI schema types from [`Adamant-im/adamant`](https://github.com/Adamant-im/adamant/tree/dev/openapi)
- Pinned, reproducible coin metadata from [`adamant-wallets`](https://github.com/Adamant-im/adamant-wallets)

## Requirements

- Node.js 22 or newer
- npm, pnpm, or another package manager supported by your project

## Installation

```sh
npm install adamant-api
```

## ADM API usage

The package root and `adamant-api/adm` expose ADM functionality and shared metadata. Importing either entry point does not load coin-specific implementations.

```ts
import {AdamantApi} from 'adamant-api';

const api = new AdamantApi({
  nodes: [
    'http://localhost:36666',
    'https://endless.adamant.im',
    'https://clown.adamant.im',
    'https://lake.adamant.im',
  ],
  checkHealthAtStartup: true,
  minVersion: '0.8.0',
});

api.onReady(async () => {
  const response = await api.getBlocks();

  if (response.success) {
    console.log(response.blocks);
  } else {
    console.error(response.errorMessage);
  }
});
```

`minVersion` is inclusive. During health checks, nodes below this ADAMANT Node version are reported and excluded from API and WebSocket selection. `onReady` runs after that check selects a usable node. A node that is still loading or syncing is not usable, so the callback waits until one is available.

CommonJS remains supported:

```js
const {AdamantApi} = require('adamant-api');
```

Do not place a passphrase, private key, decrypted message, or sensitive token in logs.

## Modular imports

Use the narrowest entry point that fits the task:

| Entry point                | Purpose                                                 |
| -------------------------- | ------------------------------------------------------- |
| `adamant-api`              | ADM API and shared metadata                             |
| `adamant-api/adm`          | Explicit ADM-only SDK surface                           |
| `adamant-api/api`          | ADM HTTP client and generated API DTOs                  |
| `adamant-api/transactions` | ADM transaction construction, hashing, signing, and IDs |
| `adamant-api/metadata`     | Bundled ADM and coin metadata                           |
| `adamant-api/coins/btc`    | Bitcoin wallet helper and client                        |
| `adamant-api/coins/eth`    | Ethereum and ERC-20 wallet helper and client            |
| `adamant-api/coins/dash`   | Dash wallet helper                                      |
| `adamant-api/coins/doge`   | Dogecoin wallet helper                                  |

For example:

```ts
import {btc} from 'adamant-api/coins/btc';

const wallet = btc.keys('your twelve-word ADM passphrase');
const valid = btc.isValidAddress(wallet.address ?? '');
```

## Bitcoin and Ethereum clients

`BtcClient` and `EthClient` read balances and transfers, and sign and send transfers. Amounts are `bigint` in the smallest unit.

```ts
import {erc20Tokens, eth, EthClient} from 'adamant-api/coins/eth';

const client = new EthClient({nodes: ['https://ethnode3.adamant.im']});
const token = erc20Tokens.USDT;
const {address} = eth.keys(passphrase);
const balance = await client.getBalance(address, {token});

// Signs, but does not send. Save `txid` and `raw`, then broadcast.
const {txid, raw} = await client.prepareTransfer({
  passphrase,
  to,
  amount: 5_000_000n, // 5 USDT, or 'max'
  token,
});
await client.broadcast(raw);
```

You choose the nodes and indexers, see the [suggested ones](https://js.docs.adamant.im/guide/coin-endpoints). The clients ask blockchain nodes first and use indexers only for what a node can't answer, such as the list of transactions of an address. `signTransfer` signs offline, without any node. See the guides for the [Bitcoin client](https://js.docs.adamant.im/guide/bitcoin-client) and the [Ethereum client](https://js.docs.adamant.im/guide/ethereum-client).

DASH and DOGE have key and address derivation and address validation only.

## Wallet metadata

```ts
import {coinMetadata, walletMetadataSource} from 'adamant-api/metadata';

console.log(coinMetadata.ADM.decimals); // 8
console.log(walletMetadataSource.revision);
```

Metadata is generated from a pinned `adamant-wallets` revision so updates are deterministic and reviewable:

```sh
pnpm metadata:check
pnpm metadata:sync
```

Generated ADAMANT API DTOs follow the same pinned workflow from the ADAMANT Node OpenAPI specification (`Adamant-im/adamant/openapi`):

```sh
pnpm api-types:check
pnpm api-types:sync
```

## Reliability

`AdamantApi` checks configured nodes through the node status endpoint and selects a live node at an actual blockchain height. Safe GET failures (including HTTP `429 Too Many Requests` rate limits on ADAMANT Node v0.11.0+) fail over to another healthy node or wait a bounded `Retry-After` backoff when staying on the same node. POST requests are retried only when no HTTP response was received; an explicitly rejected POST is never replayed automatically, avoiding pointless retries for validation errors or duplicate transactions.

Applications should provide several independently operated HTTPS nodes and handle returned errors. Malformed responses, timeouts, and partial network outages must not be treated as successful requests.

Logging can be disabled only with `logLevel: 'none'`. Supported thresholds are
`error`, `warn`, `info`, `log`, and `debug`; unknown application-specific names
such as `trace` fall back to `log` instead of disabling SDK output.

## Error handling

Expected validation, node, and transport failures resolve to a single result
shape: `{success: false, errorMessage: string}`. Check `response.success`
before reading response data. Node-specific `error` and `message` fields are
normalized to `errorMessage`; application code does not need to check multiple
error fields. See the [error-handling guide](https://js.docs.adamant.im/guide/error-handling).

## Development

```sh
corepack enable
pnpm install
pnpm build
pnpm test
pnpm test:package
pnpm lint
```

`pnpm test:package` packs the current working tree and installs its tarball into a temporary consumer project. It verifies CommonJS and ESM imports, package subpaths, runtime helpers, and TypeScript declarations without using the published npm version. Edit [`scripts/package-test/consumer.ts`](./scripts/package-test/consumer.ts) to extend the consumer scenario.

Run the deterministic transaction ID example directly on Node.js 22 or newer:

```sh
pnpm build
node --experimental-strip-types examples/getId/index.mts
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for repository conventions, testing expectations, generated files, and pull request guidance.

## Links

- [ADAMANT website](https://adamant.im/)
- [ADAMANT documentation](https://docs.adamant.im/)
- [ADAMANT Improvement Proposals](https://aips.adamant.im/all)
- [ADAMANT Node](https://github.com/Adamant-im/adamant)
- [ADAMANT API schema](https://docs.adamant.im/schema/)
- [ADAMANT schema source](https://github.com/Adamant-im/adamant/tree/dev/openapi)
- [ADAMANT wallet metadata](https://github.com/Adamant-im/adamant-wallets)
- [ADAMANT blockchain explorer](https://explorer.adamant.im/)
- [Package documentation and examples](https://js.docs.adamant.im)
- [Changelog and releases](https://github.com/Adamant-im/adamant-api-jsclient/releases)
- [Issues and feature requests](https://github.com/Adamant-im/adamant-api-jsclient/issues)

## License

[GPL-3.0](./LICENSE)
