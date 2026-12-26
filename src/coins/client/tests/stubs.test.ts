import {BtcClient, CoinError as BtcCoinError, btcEndpoints} from '../../btc';
import {CoinError, EthClient, erc20Tokens, ethEndpoints} from '../../eth';

test('the client methods exist and reject until they are implemented', async () => {
  const btcClient = new BtcClient();
  const ethClient = new EthClient();
  const secret = {passphrase: 'x', to: 'x', amount: 1n};

  await Promise.all(
    [
      btcClient.getHeight(),
      btcClient.getBalance(''),
      btcClient.getTransfers(''),
      btcClient.getTransaction(''),
      btcClient.getFeeRate(),
      btcClient.prepareTransfer(secret),
      btcClient.broadcast(''),
      ethClient.getHeight(),
      ethClient.getBalance(''),
      ethClient.getTransfers(''),
      ethClient.getTransaction(''),
      ethClient.estimateFee(),
      ethClient.prepareTransfer(secret),
      ethClient.broadcast(''),
    ].map(call => expect(call).rejects.toThrow('Not implemented')),
  );
  expect(BtcCoinError).toBe(CoinError);
  expect(new CoinError('DUST', 'x').failures).toEqual([]);
  expect(erc20Tokens.USDT.decimals).toBe(6);
  expect(btcEndpoints.indexers.length).toBeGreaterThan(2);
  expect(ethEndpoints.nodes.length).toBeGreaterThan(2);
});
