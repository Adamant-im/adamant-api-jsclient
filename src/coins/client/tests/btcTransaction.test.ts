import * as bitcoin from 'bitcoinjs-lib';

import {
  addressToScript,
  createSigner,
  dustLimit,
  feeForSize,
  getTransactionId,
  parsePreviousTransaction,
  planTransfer,
  scriptToAddress,
  signTransfer,
} from '../btcTransaction';
import vectors from './vectors.json';

// `vectors.json` was made with @scure/btc-signer, an independent
// implementation. It holds no output of this library.
const {previous, transfers} = vectors.btc;
const network = bitcoin.networks.bitcoin;
const signer = createSigner(Buffer.from(vectors.privateKey, 'hex'), network);
const utxos = [100_000n, 50_000n, 600n].map((value, vout) => ({
  txid: previous.txid,
  vout,
  value,
}));

const prepare = (to: string, amount: bigint | 'max', feeRate: number) => {
  const recipientScript = addressToScript(to, network);
  const plan = planTransfer({
    utxos,
    amount,
    feeRate,
    recipientScript,
    changeScript: signer.script,
  });

  return {
    ...signTransfer({
      plan,
      previous: plan.inputs.map(
        input =>
          parsePreviousTransaction(
            previous.raw,
            input,
            signer.script,
          ) as Uint8Array,
      ),
      signer,
      recipientScript,
      network,
    }),
    fee: String(plan.fee),
  };
};

describe('signed transfers equal the ones of an independent library', () => {
  test('the sender address', () => {
    expect(signer.address).toBe(vectors.btc.address);
  });

  test.each([
    ['p2pkh', 40_000n, 2],
    ['p2sh', 40_000n, 2],
    ['p2wpkh', 40_000n, 2],
    ['p2wsh', 40_000n, 2],
    ['p2tr', 40_000n, 2],
    ['twoCoins', 120_000n, 2],
    ['max', 'max', 2],
    ['maxHighRate', 'max', 5],
    ['noDustChange', 99_100n, 2],
  ] as const)('%s', (name, amount, feeRate) => {
    const {to, raw, txid, fee} = transfers[name];

    expect(prepare(to, amount, feeRate)).toEqual({raw, txid, fee});
  });
});

describe('planTransfer', () => {
  const recipientScript = addressToScript(transfers.p2wpkh.to, network);
  const plan = (
    amount: bigint | 'max',
    feeRate = 1,
    coins: readonly (typeof utxos)[number][] = utxos,
  ) =>
    planTransfer({
      utxos: coins,
      amount,
      feeRate,
      recipientScript,
      changeScript: signer.script,
    });

  test('inputs equal outputs plus fee, and no change is dust', () => {
    for (let amount = 294n; amount < 149_000n; amount += 97n) {
      const {inputs, fee, change} = plan(amount, 1.37);
      const total = inputs.reduce((sum, {value}) => sum + value, 0n);

      expect(total).toBe(amount + fee + change);
      expect(change === 0n || change >= 546n).toBe(true);
    }
  });

  test('refuses dust and amounts that the coins do not cover', () => {
    expect(() => plan(293n)).toThrow(
      expect.objectContaining({code: 'DUST', failures: []}),
    );
    expect(plan(294n).amount).toBe(294n);
    expect(() => plan(150_600n)).toThrow(
      expect.objectContaining({code: 'INSUFFICIENT_FUNDS'}),
    );
    expect(() => plan('max', 1, [])).toThrow(
      expect.objectContaining({code: 'INSUFFICIENT_FUNDS'}),
    );
  });

  test('refuses a transaction that nodes do not relay', () => {
    const coins = Array.from({length: 700}, (_, vout) => ({
      ...utxos[1],
      vout,
    }));

    expect(() => plan('max', 1, coins)).toThrow(
      expect.objectContaining({code: 'TRANSACTION_TOO_LARGE'}),
    );
    expect(plan(1_000_000n, 1, coins).inputs.length).toBe(21);
  });

  test('chooses the same coins in any order', () => {
    const coins = [2, 0, 1].map(vout => ({...utxos[1], vout}));

    expect(plan(60_000n, 1, coins)).toEqual(
      plan(60_000n, 1, [...coins].reverse()),
    );
  });
});

test('dustLimit returns the limits of Bitcoin Core', () => {
  const limits = ['p2pkh', 'p2sh', 'p2wpkh', 'p2wsh', 'p2tr'].map(name =>
    dustLimit(
      addressToScript(transfers[name as keyof typeof transfers].to, network),
    ),
  );

  expect(limits).toEqual([546n, 540n, 294n, 330n, 330n]);
});

test('feeForSize rounds up and has no floating point error', () => {
  expect(feeForSize(226, 1)).toBe(226n);
  expect(feeForSize(225, 1.001)).toBe(226n);
  expect(feeForSize(1000, 1.1)).toBe(1100n);
  expect(feeForSize(100, 4.35)).toBe(435n);
});

test('addressToScript refuses what cannot be paid safely', () => {
  // The library warns about unknown witness versions.
  jest.spyOn(console, 'warn').mockImplementation();
  const {to} = transfers.p2wpkh;

  for (const address of [
    '',
    // One character is changed.
    `${to.slice(0, -1)}${to.endsWith('q') ? 'p' : 'q'}`,
    '1Q1pE5vPGEEMqRcVRMbtBK842Y6Pzo6nK8',
    // Another network.
    'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
    // Witness version 2 has no rules, so anyone could spend it.
    'bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs',
  ]) {
    expect(() => addressToScript(address, network)).toThrow(
      expect.objectContaining({code: 'INVALID_PARAMETER'}),
    );
  }
});

test('scriptToAddress returns null for a script without an address', () => {
  const toAddress = (hex: string) =>
    scriptToAddress(Buffer.from(hex, 'hex'), network);

  expect(toAddress('6a0568656c6c6f')).toBeNull();
  expect(toAddress(`5120${'ff'.repeat(32)}`)).toBeNull();
  expect(toAddress(`0014${'00'.repeat(20)}`)).toMatch(/^bc1q/);
});

test('parsePreviousTransaction refuses a transaction that does not match', () => {
  const [coin] = utxos;
  const parse = (raw: string, input = coin, script = signer.script) =>
    parsePreviousTransaction(raw, input, script);

  expect(parse(previous.raw)).toBeDefined();
  expect(parse('00')).toBeUndefined();
  expect(parse(transfers.p2pkh.raw)).toBeUndefined();
  expect(parse(previous.raw, {...coin, value: 99_999n})).toBeUndefined();
  expect(parse(previous.raw, {...coin, vout: 7})).toBeUndefined();
  expect(
    parse(
      previous.raw,
      coin,
      addressToScript(transfers.p2tr.to, network) as typeof signer.script,
    ),
  ).toBeUndefined();
});

test('getTransactionId refuses what is no transaction', () => {
  expect(getTransactionId(transfers.max.raw)).toBe(transfers.max.txid);
  expect(() => getTransactionId('00')).toThrow(
    expect.objectContaining({code: 'INVALID_PARAMETER'}),
  );
});
