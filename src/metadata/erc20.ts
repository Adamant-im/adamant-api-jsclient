import metadata from './erc20Tokens.json';

/**
 * Active ERC-20 tokens on Ethereum by symbol, from the same `adamant-wallets`
 * revision as the coin metadata. Kept apart from it, so that ADM-only consumers
 * do not load the list.
 */
export const erc20TokenMetadata = metadata.tokens;
