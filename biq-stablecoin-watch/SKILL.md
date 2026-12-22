---
name: biq-stablecoin-watch
description: Check USDC or EURC on a chain before bridging, parking or receiving funds there. Buys the Blockchain IQ Circle snapshot (0.02 USDC over x402) and returns OK, WARN or BLOCK from pause state, contract upgrades, weekly supply and cross-chain flows.
tags: [stablecoins, usdc, risk, x402]
version: 1
metadata:
  {
    "clawdbot":
      {
        "emoji": "$",
        "homepage": "https://github.com/chenyiheng162-byte/biq-bankr-skills",
        "requires": { "bins": ["node"] },
      },
  }
---

# BIQ stablecoin watch

A destination check before moving stablecoins. Covered: USDC on Ethereum, Base and Arbitrum, EURC on Ethereum and Base.

## Steps

Run from this skill's folder.

1. Quote, free: `node scripts/stablecoin-watch.mjs --chain base --token USDC`
2. Tell the user the price (0.02 USDC) and ask for approval.
3. Buy once: `node scripts/stablecoin-watch.mjs --chain base --token USDC --pay`
4. Apply `analysis.destination.verdict`:

| Verdict | What to do |
| --- | --- |
| `OK` | No warning signs in this snapshot. Continue with the user's transfer. |
| `WARN` | Report `reasons`. Ask before moving funds. |
| `BLOCK` | The token contract is paused. Do not send. |
| `UNKNOWN` | This chain or token is not covered (Solana is not). Say so. Never describe it as safe. |

Without `--chain` and `--token` the output lists every row plus `splitWeeklyDirection` (supply rising on one chain while falling on another). Re-analyse for free with `--input biq-last-stablecoins.json`. The data is daily, so one purchase a day is enough.

Supply changes alone cannot show a depeg or trace a transfer. Do not claim they do.

## Paying

The default payer is your Bankr wallet (`BANKR_API_KEY`). `--payer base` or `--payer solana` uses a local wallet and returns the transaction hash. Read [references/payment-safety.md](references/payment-safety.md) before the first paid call.

## If you cannot run Node

Use Bankr's own x402 client with the same ceiling, and only this URL:

```bash
bankr x402 call https://www.blockchainiq.co/api/x402/v1/stablecoins --max-payment 0.02 --raw > result.json
```

Let the CLI ask for confirmation (no `-y`). Then confirm `paymentMade.payTo` is `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e` and `amountUsd` is at most 0.02. To analyse the saved result for free: `node scripts/stablecoin-watch.mjs --input result.json`. This route skips the guard's pre-payment checks and its 24h budget, so prefer the script.
