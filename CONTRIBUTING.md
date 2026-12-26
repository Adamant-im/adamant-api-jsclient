# Contributing to ADAMANT JavaScript API

Thank you for improving `adamant-api`. Changes should protect cryptographic correctness, node reliability, public API compatibility, and contributor clarity.

## Before you start

- Search [existing issues](https://github.com/Adamant-im/adamant-api-jsclient/issues) before opening a new one.
- Use a concise issue prefix such as `[Bug]`, `[Feat]`, `[Refactor]`, `[Docs]`, `[Test]`, or `[Chore]`.
- Base work on `dev` and target `dev` in pull requests. `master` represents stable releases.
- Keep changes focused. Protocol, transaction-byte, signing, hashing, and encryption changes require explicit coordinated work.
- Never commit or log passphrases, mnemonic seeds, private keys, decrypted payloads, or sensitive tokens.

All repository artifacts—including code, comments, documentation, commits, issues, and pull requests—must be written in English.

## Development setup

Use Node.js 22 or newer and the pnpm version declared in `package.json`:

```sh
git clone https://github.com/Adamant-im/adamant-api-jsclient.git
cd adamant-api-jsclient
git switch dev
corepack enable
pnpm install
```

Create a dedicated branch and keep commits compatible with Conventional Commits:

```sh
git switch -c feat/short-description
```

## Validation

Pull requests must include tests for new features and bug fixes. Tests are collocated with the code in `tests` directories. Choose the smallest focused test while developing, then run the complete baseline before submitting:

```sh
pnpm build
pnpm test
pnpm lint
```

Also run these checks when relevant:

```sh
pnpm metadata:check  # wallet metadata or coin changes
pnpm test:package    # package exports or declaration changes
pnpm audit           # dependency changes
pnpm fix             # apply project formatting and safe lint fixes
```

Report the exact commands run and any skipped or blocked validation in the pull request. Changes to key derivation, encryption, or transactions must preserve the established test vectors. Vectors for signed coin transfers come from an independent library, never from the output of this one.

## Project structure

- `src/adm/`: explicit ADM-only public surface
- `src/api/`: `AdamantApi`, request helpers, and generated DTOs
- `src/helpers/`: keys, encryption, transactions, health checks, sockets, and shared utilities
- `src/coins/`: optional BTC, ETH, DASH, and DOGE implementations; `src/coins/client/` holds the BTC and ETH clients
- `src/metadata/`: generated wallet metadata and its typed public API
- `scripts/`: repository maintenance and deterministic generation tools
- `examples/`: small usage examples

Keep optional coin dependencies behind `adamant-api/coins/*` entry points. The package root and `adamant-api/adm` must not import coin implementations.

## Generated API types

Do not hand-edit `src/api/generated.ts` for routine schema updates. It is generated from the pinned [`Adamant-im/adamant` OpenAPI specification](https://github.com/Adamant-im/adamant/tree/dev/openapi) revision in `scripts/sync-api-types.mjs`.

```sh
pnpm api-types:check
pnpm api-types:sync
```

To update the DTOs, review and change the pinned commit in the script, run `pnpm api-types:sync`, inspect the generated diff, and run the full validation suite. The generated file records both the schema revision and generator version.

## Dependency security policy

`pnpm-workspace.yaml` enforces a 7-day release-age quarantine (`minimumReleaseAge: 10080` minutes) and restricts dependency lifecycle scripts via `allowBuilds`. Adopt only stable package releases published at least 7 days before the update unless an urgent security exception is explicitly reviewed and documented in the pull request.

Reviewed dev-only override exception: `'vitepress>vite': 6.4.6` is scoped strictly to `vitepress@1.6.4` (which declares `vite ^5.4.14`) to resolve moderate/high dev-server advisories in Vite 5.x and `esbuild@0.21.x` (automatically resolving `esbuild@0.25.x`). Both `pnpm docs:build` and `vitepress dev` are verified against it. Other cross-major transitive overrides (such as `glob@14` or `minimatch@11`) are intentionally avoided.

## Wallet metadata

`src/metadata/wallets.json` and `src/metadata/erc20Tokens.json` are generated from the pinned [`adamant-wallets`](https://github.com/Adamant-im/adamant-wallets) revision in `scripts/sync-wallet-metadata.mjs`.

To update it:

1. Review the intended upstream revision and change the pinned commit in the script. Add new directories of `assets/blockchains/ethereum` to `tokenDirectories`.
2. Run `pnpm metadata:sync`.
3. Review the generated diff and confirm it is limited to intended metadata.
4. Run `pnpm metadata:check`, `pnpm build`, `pnpm test`, and `pnpm lint`.

Address regexes, decimals, symbols, explorer links, and wallet-facing blockchain definitions should remain aligned with `adamant-wallets`.

## Documentation site

The documentation site at [js.docs.adamant.im](https://js.docs.adamant.im) is built with [VitePress](https://vitepress.dev). It has two parts:

- **Guides** — hand-written Markdown in `docs/guide/` (plus the landing page `docs/index.md` and the VitePress config in `docs/.vitepress/config.mts`).
- **API Reference** — generated from source TSDoc comments by [TypeDoc](https://typedoc.org) into `docs/api/` (configured in `typedoc.json`). This directory is generated and gitignored; never edit it by hand. To change the reference, edit the doc comments in `src/`.

Run and build the site locally:

```sh
pnpm docs:api      # regenerate the API reference from src/ TSDoc into docs/api
pnpm docs:dev      # generate the reference, then start the dev server (hot reload)
pnpm docs:build    # generate the reference and build the static site
pnpm docs:preview  # preview the built static site
```

`pnpm docs:dev` serves the site at `http://localhost:5173` by default. `docs:dev` and `docs:build` run `docs:api` first, so the API Reference is always regenerated from the current source.

When you change a public export or its TSDoc, run `pnpm docs:api` (or `pnpm docs:dev`) to see the regenerated reference. When you add or rename a guide page, update the sidebar in `docs/.vitepress/config.mts`. The site is deployed to GitHub Pages automatically on push to `master` and on release by `.github/workflows/docs.yml`; you do not deploy it manually.

## Pull requests

- Use a title in `Type: Short summary` form, for example `Refactor: Add modular coin entry points`.
- Link related issues explicitly.
- Explain public API or import-path changes and include migration examples.
- Update documentation when behavior, exports, setup, or workflows change.
- Keep dependency additions minimal and explain cryptography or networking dependencies.
- Ensure hooks, compile, tests, lint, and relevant generated-file checks pass.

Small reviewable commits are welcome; maintainers may squash them when merging.
