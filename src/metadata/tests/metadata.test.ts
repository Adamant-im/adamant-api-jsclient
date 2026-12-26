import {coinMetadata, walletMetadataSource} from '../index';

describe('wallet metadata', () => {
  test('is pinned to a reproducible adamant-wallets revision', () => {
    expect(walletMetadataSource).toEqual({
      repository: 'Adamant-im/adamant-wallets',
      revision: '31697402370fffba9a8c6f40fa18f75303eafa32',
    });
  });

  test.each(['ADM', 'BTC', 'ETH', 'DASH', 'DOGE'] as const)(
    'contains usable metadata for %s',
    symbol => {
      const metadata = coinMetadata[symbol];

      expect(metadata.symbol).toBe(symbol);
      expect(metadata.status).toBe('active');
      expect(metadata.decimals).toBeGreaterThan(0);
      expect(() => new RegExp(metadata.regexAddress)).not.toThrow();
    },
  );
});
