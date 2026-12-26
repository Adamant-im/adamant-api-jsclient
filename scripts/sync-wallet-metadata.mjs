import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

const repository = 'Adamant-im/adamant-wallets';
const revision = '31697402370fffba9a8c6f40fa18f75303eafa32';
const metadataTarget = fileURLToPath(new URL('../src/metadata/wallets.json', import.meta.url));
const tokensTarget = fileURLToPath(new URL('../src/metadata/erc20Tokens.json', import.meta.url));
const coins = {
  ADM: 'adamant',
  BTC: 'bitcoin',
  ETH: 'ethereum',
  DASH: 'dash',
  DOGE: 'doge',
};
const fields = [
  'name',
  'nameShort',
  'website',
  'explorer',
  'explorerTx',
  'explorerAddress',
  'regexAddress',
  'symbol',
  'type',
  'decimals',
  'cryptoTransferDecimals',
  'status',
  'createCoin',
  'defaultVisibility',
  'defaultOrdinalLevel',
];

/** Coins with a client, and the service that is the indexer of the coin. */
const indexerServices = {BTC: 'btcIndexer', ETH: 'ethIndexer'};
/** Directories in `assets/blockchains/ethereum`. Compare them when the revision changes. */
const tokenDirectories = [
  'bnb',
  'busd',
  'bzz',
  'dai',
  'ens',
  'floki',
  'flux',
  'gt',
  'hot',
  'inj',
  'link',
  'mana',
  'matic',
  'paxg',
  'qnt',
  'ren',
  'skl',
  'snt',
  'snx',
  'storj',
  'tusd',
  'uni',
  'usdc',
  'usdp',
  'usdt',
  'verse',
  'woo',
  'xcn',
];

const fetchAsset = async (path) => {
  const response = await fetch(
    `https://raw.githubusercontent.com/${repository}/${revision}/${path}`,
    {signal: AbortSignal.timeout(30_000)}
  );

  if (!response.ok) {
    throw new Error(`Unable to fetch ${path}: ${response.status} ${response.statusText}`);
  }

  return response.json();
};

const toUrls = (group, label) => {
  const urls = group?.list?.map(({url}) => url) ?? [];

  if (!urls.length || !urls.every((url) => new URL(url).protocol === 'https:')) {
    throw new Error(`Expected HTTPS endpoints for ${label}`);
  }

  return urls;
};

const metadata = Object.fromEntries(
  await Promise.all(
    Object.entries(coins).map(async ([symbol, directory]) => {
      const upstream = await fetchAsset(`assets/general/${directory}/info.json`);
      const picked = Object.fromEntries(
        fields.filter((field) => upstream[field] !== undefined).map((field) => [field, upstream[field]])
      );
      const service = indexerServices[symbol];

      if (service) {
        picked.nodes = toUrls(upstream.nodes, `${symbol} nodes`);
        picked.indexers = toUrls(upstream.services?.[service], `${symbol} indexers`);
      }

      return [symbol, picked];
    })
  )
);

const fetchTokens = async () => {
  const tokens = await Promise.all(
    tokenDirectories.map((directory) =>
      fetchAsset(`assets/blockchains/ethereum/${directory}/info.json`)
    )
  );
  const result = {};

  for (const {name, symbol, status, contractId, decimals} of tokens) {
    if (status !== 'active') {
      continue;
    }

    if (result[symbol] || !/^0x[0-9a-fA-F]{40}$/.test(contractId) || !Number.isInteger(decimals)) {
      throw new Error(`Unexpected metadata of the ERC-20 token ${symbol}`);
    }

    result[symbol] = {name, symbol, contract: contractId, decimals};
  }

  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => (a < b ? -1 : 1)));
};

const source = {repository, revision};
const outputs = [
  [metadataTarget, {source, coins: metadata}],
  [tokensTarget, {source, tokens: await fetchTokens()}],
];

for (const [target, content] of outputs) {
  const output = `${JSON.stringify(content, null, 2)}\n`;

  if (!process.argv.includes('--check')) {
    await writeFile(target, output);
  } else if ((await readFile(target, 'utf8')) !== output) {
    throw new Error('Wallet metadata is out of sync. Run `pnpm metadata:sync`.');
  }
}

console.log(
  process.argv.includes('--check')
    ? `Wallet metadata matches ${repository}@${revision}.`
    : `Updated wallet metadata from ${repository}@${revision}.`
);
