import {CoinError, erc20Tokens, EthClient} from 'adamant-api/coins/eth';

// Read-only: prints the ETH and USDT balance of an address, and the fees.
// node --experimental-strip-types examples/eth/index.mts <address>
const [address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'] =
  process.argv.slice(2);
const client = new EthClient({
  nodes: ['https://ethnode3.adamant.im', 'https://ethnode2.bbry.org'],
});
const token = erc20Tokens.USDT;

const main = async () => {
  const eth = await client.getBalance(address);
  const usdt = await client.getBalance(address, {token});
  console.log(`${address}: ${eth.confirmed} wei, ${eth.pending} pending`);
  console.log(`USDT: ${usdt.confirmed} of 10^-${token.decimals} USDT`);

  const transfers = await client.getTransfers(address, {token, limit: 5});
  for (const {txid, direction, amount, confirmations} of transfers) {
    console.log(
      `${direction} ${amount}, ${confirmations} confirmations: ${txid}`,
    );
  }

  const {maxFee} = await client.estimateFee({token});
  console.log(`A USDT transfer costs up to ${maxFee} wei`);
};

main().catch((error: unknown) => {
  // For example `UNAVAILABLE` when no node answers.
  console.error(error instanceof CoinError ? error.message : error);
  process.exitCode = 1;
});
