import {
  encodeBalanceOf,
  encodeRlp,
  encodeTransfer,
  getTransactionHash,
  normalizeAddress,
  privateKeyToAddress,
  signTransaction,
  toChecksumAddress,
} from '../ethTransaction';
import vectors from './vectors.json';

// `vectors.json` was made with ethers and viem, independent implementations. It
// holds no output of this library.
const {transfers} = vectors.eth;
const privateKey = Buffer.from(vectors.privateKey, 'hex');
const recipient = `0x${'22'.repeat(20)}`;

describe('signed transfers equal the ones of an independent library', () => {
  test('the sender address', () => {
    expect(toChecksumAddress(privateKeyToAddress(privateKey))).toBe(
      vectors.eth.address,
    );
  });

  test('ETH', () => {
    expect(
      signTransaction(
        {
          chainId: 1,
          nonce: 0,
          maxPriorityFeePerGas: 10_000_000n,
          maxFeePerGas: 2_010_000_000n,
          gasLimit: 21_000n,
          to: recipient,
          value: 10n ** 18n,
          data: '0x',
        },
        privateKey,
      ),
    ).toEqual(transfers.eth);
  });

  test('ERC-20 token', () => {
    expect(
      signTransaction(
        {
          chainId: 1,
          nonce: 200,
          maxPriorityFeePerGas: 0n,
          maxFeePerGas: 30_000_000_000n,
          gasLimit: 78_000n,
          to: '0xdac17f958d2ee523a2206206994597c13d831ec7',
          value: 0n,
          data: encodeTransfer(recipient, 1_234_567n),
        },
        privateKey,
      ),
    ).toEqual(transfers.token);
  });

  test('another chain and a nonce above 32 bits', () => {
    expect(
      signTransaction(
        {
          chainId: 31337,
          nonce: 2 ** 33,
          maxPriorityFeePerGas: 1n,
          maxFeePerGas: 1n,
          gasLimit: 21_000n,
          to: recipient,
          value: 127n,
          data: '0x',
        },
        privateKey,
      ),
    ).toEqual(transfers.testChain);
  });

  test('the hash of a raw transaction', () => {
    expect(
      getTransactionHash(Buffer.from(transfers.eth.raw.slice(2), 'hex')),
    ).toBe(transfers.eth.txid);
  });
});

test('encodeRlp follows the examples of the specification', () => {
  const encode = (item: Parameters<typeof encodeRlp>[0]) =>
    encodeRlp(item).toString('hex');
  const text = 'Lorem ipsum dolor sit amet, consectetur adipisicing elit';

  expect(encode(Buffer.from('dog'))).toBe('83646f67');
  expect(encode([Buffer.from('cat'), Buffer.from('dog')])).toBe(
    'c88363617483646f67',
  );
  expect(encode(Buffer.alloc(0))).toBe('80');
  expect(encode([])).toBe('c0');
  expect(encode(Buffer.from([0x0f]))).toBe('0f');
  expect(encode(Buffer.from([0x04, 0x00]))).toBe('820400');
  expect(encode([[], [[]], [[], [[]]]])).toBe('c7c0c1c0c3c0c1c0');
  expect(encode(Buffer.from(text))).toBe(
    `b838${Buffer.from(text).toString('hex')}`,
  );
  expect(encode(Buffer.alloc(1024)).slice(0, 6)).toBe('b90400');
});

test('normalizeAddress checks the EIP-55 checksum', () => {
  // Examples of the specification.
  for (const address of [
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
  ]) {
    expect(toChecksumAddress(address.toLowerCase())).toBe(address);
    expect(normalizeAddress(address, 'to')).toBe(address.toLowerCase());
  }

  expect(normalizeAddress(`0x${'AB'.repeat(20)}`, 'to')).toBe(
    `0x${'ab'.repeat(20)}`,
  );
  expect(() =>
    normalizeAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD', 'to'),
  ).toThrow('`to` has a wrong EIP-55 checksum');
  expect(() => normalizeAddress('5aAeb6', 'address')).toThrow(
    '`address` is not an Ethereum address',
  );
});

test('encodeBalanceOf returns the ABI encoding', () => {
  expect(encodeBalanceOf(recipient)).toBe(
    `0x70a08231${'0'.repeat(24)}${'22'.repeat(20)}`,
  );
});
