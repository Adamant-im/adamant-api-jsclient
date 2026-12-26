import {BtcClient, CoinError} from 'adamant-api/coins/btc';

// Read-only: prints the balance and the last transfers of an address.
// node --experimental-strip-types examples/btc/index.mts <address>
const [address = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'] = process.argv.slice(2);
const client = new BtcClient({
  nodes: [
    'https://btcnode3.adamant.im/bitcoind',
    'https://btcnode3.bbry.org/bitcoind',
  ],
  indexers: [
    'https://btcnode3.adamant.im',
    'https://btcnode3.bbry.org',
    // The ones above refuse an address with a long history.
    'https://blockstream.info/api',
  ],
});

const main = async () => {
  const {confirmed, pending} = await client.getBalance(address, {
    confirmations: 2,
  });
  console.log(`${address}: ${confirmed} satoshi, ${pending} pending`);

  const transfers = await client.getTransfers(address, {limit: 5});
  for (const {txid, direction, amount, confirmations} of transfers) {
    console.log(
      `${direction} ${amount} satoshi, ${confirmations} confirmations: ${txid}`,
    );
  }

  console.log(`Fee rate: ${await client.getFeeRate()} satoshi per byte`);
};

main().catch((error: unknown) => {
  // For example `UNAVAILABLE` when no endpoint answers.
  console.error(error instanceof CoinError ? error.message : error);
  process.exitCode = 1;
});
