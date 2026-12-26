import assert from 'node:assert/strict';

import {
  AdamantApi,
  WebSocketClient,
  admToSats,
  createKeypairFromPassphrase,
  type AdamantAddress,
  type BalanceField,
  type ChatTransactionsOptions,
  type ClientWebSocketNewBlock,
  type DelegateDto,
  type GetBlocksOptions,
  type GetKVSRequestBody,
  type GetKVSRequestOptions,
  type GetNodeStatusResponseDto,
  type NetworkStatus,
  type RateLimitErrorResponseDto,
  type SearchDelegateDto,
  type TransactionDirection,
} from 'adamant-api';
import {AdamantApi as ExplicitAdamantApi} from 'adamant-api/adm';
import {AdamantApi as ApiEntryAdamantApi} from 'adamant-api/api';
import {
  btc,
  BtcClient,
  type BtcClientOptions,
  type BtcCoin,
} from 'adamant-api/coins/btc';
import {dash} from 'adamant-api/coins/dash';
import {doge} from 'adamant-api/coins/doge';
import {
  CoinError,
  erc20Tokens,
  eth,
  EthClient,
  type PreparedEthTransfer,
  type TransferList,
} from 'adamant-api/coins/eth';
import {coinMetadata} from 'adamant-api/metadata';
import {getTransactionId} from 'adamant-api/transactions';

const address: AdamantAddress = 'U123456';
const direction: TransactionDirection = 'incoming';
const balanceField: BalanceField = 'balance';
const exactBlockAmountFilter: GetBlocksOptions = {
  totalAmount: '9800000000000000',
};
const delegateForged: DelegateDto['forged'] = '195607450000000';
const consensusCodeName: NetworkStatus['consensusCodeName'] = null;
const consensusSchedule: GetNodeStatusResponseDto['consensusSchedule'] = {
  activationHeights: {fairSystem: 4359465},
};
const milestoneSchedule: GetNodeStatusResponseDto['milestoneSchedule'] = {
  offset: 2000000,
  distance: 6300000,
  milestones: [50000000, 45000000],
};
type SearchDelegateOmitsForged = 'forged' extends keyof SearchDelegateDto
  ? false
  : true;
const searchDelegateOmitsForged: SearchDelegateOmitsForged = true;
const kvsPostBody: GetKVSRequestBody = {
  keyIds: ['eth:address'],
  toHeight: 100,
};
const kvsRequestOptions: GetKVSRequestOptions = {method: 'POST'};
const chatTxOptions: ChatTransactionsOptions = {fromHeight: 10, toHeight: 20};
const rateLimitError: RateLimitErrorResponseDto = {
  success: false,
  error: 'Too many requests, please try again later.',
};
const api = new AdamantApi({
  nodes: ['https://node.example'],
  checkHealthAtStartup: false,
  logLevel: 'debug',
});

assert.equal(AdamantApi, ExplicitAdamantApi);
assert.equal(AdamantApi, ApiEntryAdamantApi);
assert.equal(api.node, 'https://node.example');
assert.equal(address, 'U123456');
assert.equal(direction, 'incoming');
assert.equal(balanceField, 'balance');
assert.equal(exactBlockAmountFilter.totalAmount, '9800000000000000');
assert.equal(delegateForged, '195607450000000');
assert.equal(consensusCodeName, null);
assert.equal(consensusSchedule.activationHeights.fairSystem, 4359465);
assert.deepEqual(milestoneSchedule.milestones, [50000000, 45000000]);
assert.equal(searchDelegateOmitsForged, true);
assert.equal(kvsPostBody.toHeight, 100);
assert.equal(kvsRequestOptions.method, 'POST');
assert.equal(chatTxOptions.toHeight, 20);
assert.equal(rateLimitError.success, false);
assert.equal(typeof api.getTopAccounts, 'function');
assert.equal(typeof api.searchDelegates, 'function');
const ws = new WebSocketClient({admAddress: address})
  .onNewBlock((block: ClientWebSocketNewBlock) => {
    void block.height;
  })
  .onBalanceChange(balanceField, change => {
    void change.balance;
  });
assert.equal(typeof ws.onNewBlock, 'function');
assert.equal(typeof ws.onBalanceChange, 'function');
assert.equal(admToSats(1.25), 125000000);
assert.equal(
  typeof createKeypairFromPassphrase(
    'package test passphrase with enough characters',
  ).publicKey,
  'object',
);
assert.equal(typeof getTransactionId, 'function');
assert.equal(coinMetadata.ADM.decimals, 8);
assert.equal(typeof btc.keys, 'function');
assert.equal(typeof dash.isValidAddress, 'function');
assert.equal(typeof doge.isValidAddress, 'function');
assert.equal(typeof eth.keys, 'function');
assert.equal(erc20Tokens.USDT.decimals, 6);

const btcOptions: BtcClientOptions = {network: 'regtest', nodes: []};
const listTransfers = (client: EthClient): Promise<TransferList> =>
  client.getTransfers('0x0000000000000000000000000000000000000001');
const broadcast = (client: EthClient, {raw}: PreparedEthTransfer) =>
  client.broadcast(raw);
assert.equal(typeof listTransfers, 'function');
const signBtc = (coins: BtcCoin[]) =>
  new BtcClient().signTransfer({
    privateKey: '11'.repeat(32),
    to: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2',
    amount: 'max',
    coins,
    feeRate: 1,
  });
const signedOffline: PreparedEthTransfer = new EthClient().signTransfer({
  privateKey: '11'.repeat(32),
  to: '0x0000000000000000000000000000000000000001',
  amount: 1n,
  nonce: 0,
  fee: {gasLimit: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n},
});
assert.equal(typeof broadcast, 'function');
assert.throws(() => signBtc([]), CoinError);
assert.match(signedOffline.raw, /^0x02/);
await assert.rejects(
  new BtcClient(btcOptions).getHeight(),
  (error: unknown) =>
    error instanceof CoinError && error.code === 'NOT_CONFIGURED',
);

console.log('ESM package imports and runtime checks passed.');
