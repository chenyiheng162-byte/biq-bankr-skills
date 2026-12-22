---
name: biq-oracle-check
description: Sanity-check a Base token price before trading on a quote. Buys a Blockchain IQ signed price (0.03 USDC over x402), verifies its EIP-712 signature locally, checks age and expiry, and compares it with your quote in basis points.
tags: [oracle, price, verification, x402, base]
version: 1
metadata:
  {
    "clawdbot":
      {
        "emoji": "$",
        "homepage": "https://github.com/chenyiheng162-byte/biq-bankr-skills",
        "requires": { "bins": ["node"], "packages": ["viem@2.58.14"] },
      },
  }
---

# BIQ oracle check

A second opinion on a price, with a signature you can check. Works for Base tokens Blockchain IQ prices, such as `cbBTC` or `WETH`.

## Steps

Run from this skill's folder.

1. Get the quote you intend to trade at (for example from `bankr` or a swap quote).
2. Quote the report, free: `node scripts/oracle-check.mjs --symbol cbBTC`
3. Tell the user the price (0.03 USDC) and ask for approval.
4. Buy once: `node scripts/oracle-check.mjs --symbol cbBTC --compare 62000 --onchain --pay`
5. Apply `analysis.verdict`:

| Verdict | Meaning and action |
| --- | --- |
| `MATCH` | Signature valid, report recent, your quote within `--max-bps` (default 300). Continue. |
| `DEVIATES` | Your quote differs by more than the band. Report both numbers and `deviationBps`. Ask before trading. |
| `STALE` | Authentic but older than `--max-age-hours` (default 24). Do not use it to judge a live quote. |
| `VERIFIED` | Authentic and recent, no quote given. |
| `REJECT` | Signature, fields, expiry or the contract's own answer failed. Ignore the price and tell the user. |

Always state `ageHours` with the price. A valid signature proves who signed, not that the market is still there.

## What is verified

Locally: the EIP-712 domain `BIQ Oracle` / `1` on chain 8453 and the `Report` struct of the BIQVerifier contract `0x1ab62916a7978d7d700930bc9176533ce16bd330`, the pinned signer `0x92AACe6225d11efCa7eCc47e247C588C8B4Ef681`, feed id, price scaling and the validity window. `--onchain` also asks the contract's `isValid` with a free read on `mainnet.base.org`. Post-quantum co-signatures are not checked. If BIQ rotates its signer, reports are rejected until the pin is updated.

## Paying

The default payer is your Bankr wallet (`BANKR_API_KEY`). `--payer base` or `--payer solana` uses a local wallet and returns the transaction hash. Read [references/payment-safety.md](references/payment-safety.md) before the first paid call.

## If you cannot run Node

Use Bankr's own x402 client with the same ceiling, and only this URL:

```bash
bankr x402 call https://www.blockchainiq.co/api/x402/v1/oracle/price/cbBTC --max-payment 0.03 --raw > result.json
```

Let the CLI ask for confirmation (no `-y`). Then confirm `paymentMade.payTo` is `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e` and `amountUsd` is at most 0.03. To analyse the saved result for free: `node scripts/oracle-check.mjs --input result.json --symbol cbBTC`. This route skips the guard's pre-payment checks and its 24h budget, so prefer the script.
