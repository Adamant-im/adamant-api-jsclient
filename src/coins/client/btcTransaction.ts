import * as bitcoin from 'bitcoinjs-lib';
import {ECPairFactory} from 'ecpair';
import * as tinysecp from 'tiny-secp256k1';

import {CoinError} from './errors';

// Checks that the public key of a P2TR address is a point on the curve.
bitcoin.initEccLib(tinysecp);
const ECPair = ECPairFactory(tinysecp);

/** Bytes of a P2PKH input with a compressed key and the longest signature. */
const INPUT_SIZE = 148;
/** Bytes that spending a witness output adds, as Bitcoin Core counts them. */
const WITNESS_INPUT_SIZE = 67;
/** Bitcoin Core `-dustrelayfee`, satoshi per virtual byte. */
const DUST_RELAY_FEE = 3;
/** Largest transaction that nodes relay, in virtual bytes. */
const MAX_TRANSACTION_SIZE = 100_000;
/** Lets the sender replace a stuck transaction (BIP-125). */
const SEQUENCE = 0xfffffffd;

const compactSizeLength = (count: number) => (count < 0xfd ? 1 : 3);

const outputSize = (script: Uint8Array) => 8 + 1 + script.length;

const transactionSize = (inputCount: number, scripts: readonly Uint8Array[]) =>
  4 +
  compactSizeLength(inputCount) +
  inputCount * INPUT_SIZE +
  1 +
  scripts.reduce((size, script) => size + outputSize(script), 0) +
  4;

/** P2PKH, P2SH, P2WPKH, P2WSH and P2TR output scripts in hex. */
const RE_RECIPIENT_SCRIPT =
  /^(76a914.{40}88ac|a914.{40}87|0014.{40}|0020.{64}|5120.{64})$/;

const isWitnessScript = (script: Uint8Array) =>
  script[0] === 0x00 || script[0] === 0x51;

/** Smallest amount that nodes relay in an output with this script. */
export const dustLimit = (script: Uint8Array) =>
  BigInt(
    DUST_RELAY_FEE *
      (outputSize(script) +
        (isWitnessScript(script) ? WITNESS_INPUT_SIZE : INPUT_SIZE)),
  );

/** Fee in satoshi for a size in virtual bytes, rounded up. */
export const feeForSize = (size: number, feeRate: number) => {
  // Fee rates have three decimals, as in bitcoind.
  const ratePerKvB = BigInt(Math.ceil(Number((feeRate * 1000).toFixed(3))));

  return (BigInt(size) * ratePerKvB + 999n) / 1000n;
};

/**
 * Output script of a P2PKH, P2SH, P2WPKH, P2WSH or P2TR address. Checks the
 * checksum, the network, and that the coins can be spent.
 */
export const addressToScript = (
  address: string,
  network: bitcoin.Network,
): Uint8Array => {
  let script: Uint8Array | undefined;

  try {
    script = bitcoin.address.toOutputScript(address, network);
  } catch {
    // Handled below, without the text of the library.
  }

  // The library also accepts witness versions that have no rules yet. Coins sent
  // to them can be taken by anyone.
  if (
    !script ||
    !RE_RECIPIENT_SCRIPT.test(Buffer.from(script).toString('hex'))
  ) {
    throw new CoinError(
      'INVALID_PARAMETER',
      'The Bitcoin address is not valid on this network',
    );
  }

  return script;
};

/** Address of an output script, or `null` when it has none. */
export const scriptToAddress = (
  script: Uint8Array,
  network: bitcoin.Network,
): string | null => {
  if (!RE_RECIPIENT_SCRIPT.test(Buffer.from(script).toString('hex'))) {
    return null;
  }

  try {
    return bitcoin.address.fromOutputScript(script, network);
  } catch {
    // A P2TR output whose key is not on the curve.
    return null;
  }
};

export interface BtcSigner {
  address: string;
  script: Uint8Array;
  publicKey: Uint8Array;
  sign: (hash: Uint8Array) => Uint8Array;
}

/** P2PKH signer for a compressed key, the address type of `btc.keys()`. */
export const createSigner = (
  privateKey: Uint8Array,
  network: bitcoin.Network,
): BtcSigner => {
  const keyPair = ECPair.fromPrivateKey(privateKey);
  const payment = bitcoin.payments.p2pkh({pubkey: keyPair.publicKey, network});

  return {
    address: payment.address as string,
    script: payment.output as Uint8Array,
    publicKey: keyPair.publicKey,
    sign: hash => keyPair.sign(hash),
  };
};

export interface Utxo {
  txid: string;
  vout: number;
  /** Satoshi. */
  value: bigint;
}

export interface TransferPlan<T extends Utxo = Utxo> {
  inputs: T[];
  amount: bigint;
  fee: bigint;
  /** `0n` when there is no change output. */
  change: bigint;
}

const byValue = (a: Utxo, b: Utxo) => {
  if (a.value !== b.value) {
    return a.value > b.value ? -1 : 1;
  }

  const [first, second] = [a, b].map(({txid, vout}) => `${txid}:${vout}`);
  return first < second ? -1 : 1;
};

const sum = (values: readonly bigint[]) =>
  values.reduce((total, value) => total + value, 0n);

/**
 * Chooses coins, fee and change. The largest coins go first, which gives the
 * smallest transaction. Coins that cost more than they are worth stay unspent.
 */
export const planTransfer = <T extends Utxo>({
  utxos,
  amount,
  feeRate,
  recipientScript,
  changeScript,
}: {
  utxos: readonly T[];
  amount: bigint | 'max';
  feeRate: number;
  recipientScript: Uint8Array;
  changeScript: Uint8Array;
}): TransferPlan<T> => {
  const dust = dustLimit(recipientScript);
  const feeFor = (inputCount: number, scripts: readonly Uint8Array[]) => {
    const size = transactionSize(inputCount, scripts);

    if (size > MAX_TRANSACTION_SIZE) {
      throw new CoinError(
        'TRANSACTION_TOO_LARGE',
        `The transfer needs ${inputCount} inputs, which nodes do not relay in one transaction. Send a smaller amount`,
      );
    }

    return feeForSize(size, feeRate);
  };

  if (amount !== 'max' && amount < dust) {
    throw new CoinError(
      'DUST',
      `Nodes do not relay an output of less than ${dust} satoshi to this address`,
    );
  }

  const inputCost = feeForSize(INPUT_SIZE, feeRate);
  const coins = utxos.filter(({value}) => value > inputCost).sort(byValue);
  const available = sum(coins.map(({value}) => value));

  if (amount === 'max') {
    const fee = feeFor(coins.length, [recipientScript]);

    if (available < fee + dust) {
      throw new CoinError(
        'INSUFFICIENT_FUNDS',
        `The confirmed coins (${available} satoshi) do not cover the fee (${fee} satoshi) and the smallest output (${dust} satoshi)`,
      );
    }

    return {inputs: coins, amount: available - fee, fee, change: 0n};
  }

  let selected = 0n;
  for (let count = 1; count <= coins.length; count += 1) {
    selected += coins[count - 1].value;

    if (selected < amount + feeFor(count, [recipientScript])) {
      continue;
    }

    const inputs = coins.slice(0, count);
    const feeWithChange = feeFor(count, [recipientScript, changeScript]);
    const change = selected - amount - feeWithChange;

    return change >= dustLimit(changeScript)
      ? {inputs, amount, fee: feeWithChange, change}
      : {inputs, amount, fee: selected - amount, change: 0n};
  }

  throw new CoinError(
    'INSUFFICIENT_FUNDS',
    `The confirmed coins (${available} satoshi) do not cover the amount (${amount} satoshi) and the fee`,
  );
};

/** A coin together with the complete transaction that created it. */
export interface SpendableCoin extends Utxo {
  previous: Uint8Array;
}

/**
 * Coin in the output `vout` of the transaction that `raw` encodes, or
 * `undefined` when `script` does not own one there. The id and the amount come
 * from the transaction itself, so they cannot be wrong.
 */
export const readCoin = (
  raw: string,
  vout: number,
  script: Uint8Array,
): SpendableCoin | undefined => {
  let transaction: bitcoin.Transaction;

  try {
    transaction = bitcoin.Transaction.fromHex(raw.trim());
  } catch {
    return undefined;
  }

  const output = transaction.outs[vout];

  return output && isSameScript(output.script, script)
    ? {
        txid: transaction.getId(),
        vout,
        value: output.value,
        previous: transaction.toBuffer(),
      }
    : undefined;
};

/** Id of a signed transaction in hex. */
export const getTransactionId = (raw: string): string => {
  try {
    return bitcoin.Transaction.fromHex(raw).getId();
  } catch {
    throw new CoinError(
      'INVALID_PARAMETER',
      '`raw` is not a Bitcoin transaction in hex',
    );
  }
};

const isSameScript = (a: Uint8Array, b: Uint8Array) =>
  Buffer.compare(a, b) === 0;

/**
 * Signs the plan. Every input comes with its complete transaction: a P2PKH
 * signature does not cover the input amounts, so an endpoint that reports a
 * wrong amount could otherwise make the sender lose the difference as a fee.
 */
export const signTransfer = ({
  plan,
  signer,
  recipientScript,
  network,
}: {
  plan: TransferPlan<SpendableCoin>;
  signer: BtcSigner;
  recipientScript: Uint8Array;
  network: bitcoin.Network;
}) => {
  const psbt = new bitcoin.Psbt({network});
  psbt.setVersion(2);

  plan.inputs.forEach(({txid, vout, previous}) => {
    psbt.addInput({
      hash: txid,
      index: vout,
      sequence: SEQUENCE,
      nonWitnessUtxo: previous,
    });
  });
  psbt.addOutput({script: recipientScript, value: plan.amount});
  if (plan.change) {
    psbt.addOutput({script: signer.script, value: plan.change});
  }

  psbt.signAllInputs(signer);
  const isSigned = psbt.validateSignaturesOfAllInputs(
    (publicKey, hash, signature) => tinysecp.verify(hash, publicKey, signature),
  );
  psbt.finalizeAllInputs();
  const raw = psbt.extractTransaction().toHex();

  // Reads the final bytes again and checks them against the plan.
  const {ins, outs} = bitcoin.Transaction.fromHex(raw);
  const [payment, change, ...others] = outs;
  const paid = sum(outs.map(({value}) => value));
  const isPlanned =
    ins.length === plan.inputs.length &&
    isSameScript(payment.script, recipientScript) &&
    payment.value === plan.amount &&
    (change
      ? isSameScript(change.script, signer.script) &&
        change.value === plan.change
      : plan.change === 0n) &&
    !others.length &&
    sum(plan.inputs.map(({value}) => value)) - paid === plan.fee;

  if (!isSigned || !isPlanned) {
    throw new Error('The signed Bitcoin transaction differs from its plan');
  }

  return {raw, txid: getTransactionId(raw)};
};
