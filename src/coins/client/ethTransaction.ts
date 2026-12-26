import {keccak256} from 'ethereum-cryptography/keccak.js';
import {secp256k1} from 'ethereum-cryptography/secp256k1.js';

import {CoinError} from './errors';

const RE_ADDRESS = /^0x[0-9a-f]{40}$/i;
const EIP1559_TYPE = Buffer.from([0x02]);
/** `transfer(address,uint256)` */
const TRANSFER_SELECTOR = 'a9059cbb';
/** `balanceOf(address)` */
const BALANCE_SELECTOR = '70a08231';
/** `Transfer(address,address,uint256)` */
export const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** Address with the EIP-55 checksum. */
export const toChecksumAddress = (address: string): string => {
  const digits = address.slice(2).toLowerCase();
  const hash = toHex(keccak256(Buffer.from(digits, 'ascii')));

  return `0x${[...digits]
    .map((digit, index) =>
      parseInt(hash[index], 16) >= 8 ? digit.toUpperCase() : digit,
    )
    .join('')}`;
};

/**
 * Address in lower case. Rejects a mixed-case address with a wrong EIP-55
 * checksum. An address in one case has no checksum.
 */
export const normalizeAddress = (address: string, name: string): string => {
  const isAddress = typeof address === 'string' && RE_ADDRESS.test(address);
  const digits = isAddress ? address.slice(2) : '';
  const isMixedCase =
    digits !== digits.toLowerCase() && digits !== digits.toUpperCase();

  if (!isAddress || (isMixedCase && toChecksumAddress(address) !== address)) {
    throw new CoinError(
      'INVALID_PARAMETER',
      isAddress
        ? `\`${name}\` has a wrong EIP-55 checksum`
        : `\`${name}\` is not an Ethereum address`,
    );
  }

  return address.toLowerCase();
};

export const privateKeyToAddress = (privateKey: Uint8Array): string =>
  publicKeyToAddress(secp256k1.getPublicKey(privateKey, false));

const publicKeyToAddress = (publicKey: Uint8Array) =>
  `0x${toHex(keccak256(publicKey.slice(1)).slice(-20))}`;

/** 32-byte word of an ABI-encoded call or an event topic, without `0x`. */
export const toWord = (value: bigint | string) =>
  (typeof value === 'bigint' ? value.toString(16) : value.slice(2)).padStart(
    64,
    '0',
  );

export const encodeTransfer = (to: string, amount: bigint) =>
  `0x${TRANSFER_SELECTOR}${toWord(to)}${toWord(amount)}`;

export const encodeBalanceOf = (address: string) =>
  `0x${BALANCE_SELECTOR}${toWord(address)}`;

type RlpItem = Uint8Array | RlpItem[];

/** Shortest big-endian bytes, as RLP wants integers. Zero has none. */
const toBytes = (value: bigint) => {
  const hex = value === 0n ? '' : value.toString(16);

  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
};

export const encodeRlp = (item: RlpItem): Buffer => {
  const isList = Array.isArray(item);
  const payload = isList
    ? Buffer.concat(item.map(encodeRlp))
    : Buffer.from(item);

  if (!isList && payload.length === 1 && payload[0] < 0x80) {
    return payload;
  }

  const offset = isList ? 0xc0 : 0x80;
  if (payload.length < 56) {
    return Buffer.concat([Buffer.from([offset + payload.length]), payload]);
  }

  const length = toBytes(BigInt(payload.length));

  return Buffer.concat([
    Buffer.from([offset + 55 + length.length]),
    length,
    payload,
  ]);
};

export interface Eip1559Transaction {
  chainId: number;
  nonce: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  /** Wei. */
  value: bigint;
  data: string;
}

/** Signs an EIP-1559 transaction (type 2) without an access list. */
export const signTransaction = (
  transaction: Eip1559Transaction,
  privateKey: Uint8Array,
): {raw: string; txid: string} => {
  const fields: RlpItem[] = [
    toBytes(BigInt(transaction.chainId)),
    toBytes(BigInt(transaction.nonce)),
    toBytes(transaction.maxPriorityFeePerGas),
    toBytes(transaction.maxFeePerGas),
    toBytes(transaction.gasLimit),
    Buffer.from(transaction.to.slice(2), 'hex'),
    toBytes(transaction.value),
    Buffer.from(transaction.data.slice(2), 'hex'),
    [],
  ];
  const hash = keccak256(Buffer.concat([EIP1559_TYPE, encodeRlp(fields)]));
  const signature = secp256k1.sign(hash, privateKey);
  const publicKey = signature.recoverPublicKey(hash).toRawBytes(false);

  // The network takes the sender from the signature.
  if (publicKeyToAddress(publicKey) !== privateKeyToAddress(privateKey)) {
    throw new Error('The Ethereum signature does not belong to the sender');
  }

  const raw = Buffer.concat([
    EIP1559_TYPE,
    encodeRlp([
      ...fields,
      toBytes(BigInt(signature.recovery)),
      toBytes(signature.r),
      toBytes(signature.s),
    ]),
  ]);

  return {raw: `0x${toHex(raw)}`, txid: getTransactionHash(raw)};
};

export const getTransactionHash = (raw: Uint8Array): string =>
  `0x${toHex(keccak256(raw))}`;
