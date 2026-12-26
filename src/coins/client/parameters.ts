import * as tinysecp from 'tiny-secp256k1';

import {CoinError} from './errors';
import type {TransferSecret} from './types';

const invalid = (message: string) =>
  new CoinError('INVALID_PARAMETER', message);

export const checkCount = (name: string, value: number, minimum: number) => {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw invalid(`\`${name}\` has to be an integer of at least ${minimum}`);
  }
};

export const checkAmount = (amount: bigint) => {
  if (typeof amount !== 'bigint' || amount <= 0n) {
    throw invalid('`amount` has to be a positive bigint');
  }
};

/** Refuses a fee above the limit of the caller. */
export const assertFeeLimit = (
  fee: bigint,
  maxFee: bigint | undefined,
  unit: string,
) => {
  if (maxFee !== undefined && fee > maxFee) {
    throw new CoinError(
      'FEE_LIMIT_EXCEEDED',
      `The fee of ${fee} ${unit} is above the limit of ${maxFee} ${unit}`,
    );
  }
};

export const checkMaxFee = (maxFee: bigint | undefined) => {
  if (maxFee !== undefined && (typeof maxFee !== 'bigint' || maxFee < 0n)) {
    throw invalid('`maxFee` has to be a bigint');
  }
};

/**
 * Private key from a passphrase or from hex. The error never holds the secret,
 * nor the error of a library that may hold it.
 */
export const readPrivateKey = (
  {passphrase, privateKey}: TransferSecret,
  derive: (passphrase: string) => string | undefined,
): Uint8Array => {
  if ((passphrase === undefined) === (privateKey === undefined)) {
    throw invalid('Either `passphrase` or `privateKey` is required');
  }

  let hex: unknown = privateKey;

  if (passphrase !== undefined) {
    if (typeof passphrase !== 'string' || !passphrase.trim()) {
      throw invalid('`passphrase` has to be a non-empty string');
    }
    hex = derive(passphrase);
  }

  const key =
    typeof hex === 'string' && /^(0x)?[0-9a-f]{64}$/i.test(hex)
      ? Buffer.from(hex.slice(-64), 'hex')
      : undefined;

  if (!key || !tinysecp.isPrivate(key)) {
    throw invalid('`privateKey` has to be a private key in hex');
  }

  return key;
};
