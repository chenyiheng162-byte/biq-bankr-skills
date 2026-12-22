# biq-bankr-skills

**Blockchain IQ Happy Holidays Build Contest · Bankr skills package (3 skills)**

Three [Bankr skills](https://docs.bankr.bot/skills/overview) that buy [Blockchain IQ data over x402](https://www.blockchainiq.co/api/x402/v1) and turn it into a decision an agent can act on **before it moves money**.

| Skill | Buys | Max USDC | Answers |
| --- | --- | ---: | --- |
| [`biq-market-gate`](biq-market-gate/SKILL.md) | `/brief` | 0.01 | Should this trade go ahead now? `GO` / `CAUTION` / `HOLD` with a size multiplier, from breadth, US-Eastern macro events and risk flags |
| [`biq-stablecoin-watch`](biq-stablecoin-watch/SKILL.md) | `/stablecoins` | 0.02 | Is it sensible to move USDC or EURC to this chain? `OK` / `WARN` / `BLOCK` / `UNKNOWN`, from pause state, proxy upgrades, weekly supply and CCTP flows |
| [`biq-oracle-check`](biq-oracle-check/SKILL.md) | `/oracle/price/{symbol}` | 0.03 | Is my quote sane? Verifies the signed report's **full EIP-712 digest and signer** locally, then `MATCH` / `DEVIATES` / `STALE` / `REJECT` |

## Judge quickstart

Node 22 or newer.

```sh
git clone https://github.com/chenyiheng162-byte/biq-bankr-skills.git
cd biq-bankr-skills
npm ci
npm test
node biq-market-gate/scripts/market-gate.mjs          # free dry run: checks the live 402, signs nothing
cp .env.example .env && chmod 600 .env
```

Then choose **one** payer in `.env`.

**A. Your Bankr wallet** (no local key). Set `BIQ_PAYER=bankr` and `BANKR_API_KEY` to a read-write key with Wallet API access. The wallet needs at least 0.01 USDC on Base.

**B. A local wallet** (receipt includes the transaction hash). Either `BIQ_PAYER=base` with `BIQ_PRIVATE_KEY_FILE` (JSON `{"privateKey":"<hex>"}`) or `BIQ_PRIVATE_KEY`, funded with 0.01 native USDC on Base; or `BIQ_PAYER=solana` with `BIQ_SOLANA_KEY_FILE` (Solana keygen JSON array, or `{"secretKey":[...]}`) or `BIQ_SOLANA_SECRET_KEY`, funded with 0.01 USDC on Solana. The x402 facilitator pays the Solana fee, so no SOL is needed.

Keep wallet files outside this checkout. Then make **one real paid call**:

```sh
node --env-file=.env biq-market-gate/scripts/market-gate.mjs --pay
```

Expected output, abridged:

```json
{
  "ok": true,
  "paid": true,
  "receipt": { "status": "settled", "rail": "solana", "amount": "0.01", "txHash": "…" },
  "budget": { "dailyLimitUsdc": "0.1", "used24hUsdc": "0.01" },
  "savedTo": "biq-last-brief.json",
  "analysis": { "verdict": "CAUTION", "sizeMultiplier": 0.5, "reasons": ["…"] }
}
```

Each `--pay` is a new purchase. With payer A the receipt has no transaction hash, because Bankr's `x402-pay` response does not return one; find it in the wallet activity.

## Install into a Bankr agent

```text
install the biq-market-gate skill from https://github.com/chenyiheng162-byte/biq-bankr-skills/tree/main/biq-market-gate
install the biq-stablecoin-watch skill from https://github.com/chenyiheng162-byte/biq-bankr-skills/tree/main/biq-stablecoin-watch
install the biq-oracle-check skill from https://github.com/chenyiheng162-byte/biq-bankr-skills/tree/main/biq-oracle-check
```

Each folder is self-contained (`SKILL.md`, `catalog.json`, `references/`, `scripts/`), so it also works in Claude Code, OpenClaw and other hosts that read `SKILL.md`. The Bankr payer needs no npm package; the oracle skill declares `viem` in `metadata.clawdbot.requires.packages`.

Example requests: "Is now a good time to buy $20 of SOL?", "Can I bridge USDC to Arbitrum today?", "Check this cbBTC quote before I swap."

## Payment safety

- **Dry run by default.** Only `--pay` spends. There is no environment variable that turns it on.
- **One host, three paths.** The URL is built from a fixed table; a symbol must be alphanumeric. Redirects are refused.
- **Pinned terms, checked before signing.** Network, USDC contract or mint, recipient, per-call price and expiry. A local wallet signs a single offer with every other option and extension removed. With the Bankr payer, every offer Bankr could choose must pass, the cap sent equals the quote, and `paymentMade` is checked again.
- **Budget across runs.** A rolling 24h limit (default 0.10 USDC) lives in an append-only JSONL ledger with a lock. Unknown outcomes count as spent; only an explicit decline frees them.
- **No double payment.** One signature or one Bankr call per run, no retries.
- **No secrets.** Keys are read from the environment or a file, never printed, never written to the ledger. The Bankr API key is sent only to `https://api.bankr.bot`.

Limits worth knowing: the Bankr payer signs on Bankr's side, so its recipient check is a pre-check plus an after-check, not a signature-time pin. Set a [wallet spend limit or permitted-recipients list](https://docs.bankr.bot/security/overview) on a dedicated Bankr account for a server-side guarantee. The 24h ledger is per working directory.

## Oracle verification

`verify-report.mjs` rebuilds the digest from the report with the `BIQ Oracle` / `1` domain and the `Report` struct of [BIQVerifier on Base](https://basescan.org/address/0x1ab62916a7978d7d700930bc9176533ce16bd330) (source verified on Sourcify), recovers the signer and compares it with the pinned one, checks feed id, price scaling and the validity window, and can ask the contract's `isValid` through a free read. The local digest was compared with the contract's `hashReport` on a sample report and matched. Post-quantum co-signatures are not checked.

## Tests

`npm test` runs 42 offline tests with fake 402 responses and throwaway keys: refusals before signing, real local EIP-3009 and Solana signing, unclear settlements, timeouts, budget across runs, Bankr outcomes, the command line, report tampering and skill packaging. No test touches the network or a real wallet.

The Bankr payer follows the published [`POST /wallet/x402-pay` schema](https://docs.bankr.bot/openapi/api.yaml) and `@bankr/cli` 0.3.53; it was tested against a mock, not a live Bankr account.

## Layout

```
shared/biq-guard.mjs   source of the guard (`npm run sync` copies it into each skill)
biq-*/                 the three skills
test/                  offline tests
```

Data and analysis from Blockchain IQ; see their [terms](https://www.blockchainiq.co/terms). Not investment advice. [MIT License](LICENSE).
