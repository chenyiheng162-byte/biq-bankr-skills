---
name: biq-market-gate
description: Check market conditions before a swap, buy, sell or leveraged order. Buys the Blockchain IQ market brief (0.01 USDC over x402) and returns GO, CAUTION or HOLD with a size multiplier and reasons (breadth, 48h macro events, risk flags).
tags: [trading, risk, x402, market-data]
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

# BIQ market gate

A pre-trade check. Run it before placing a swap, order or perp position that the user asked for, or when they ask whether now is a reasonable time to trade.

## Steps

Run from this skill's folder.

1. Quote, free: `node scripts/market-gate.mjs --symbol SOL`
2. Tell the user the price (0.01 USDC) and recipient, and ask for approval. A standing approval the user gave for this session also counts.
3. Buy once: `node scripts/market-gate.mjs --symbol SOL --pay`
4. Apply `analysis.verdict`:

| Verdict | What to do |
| --- | --- |
| `GO` | Continue with the user's order as asked. |
| `CAUTION` | Report the reasons. Suggest `sizeMultiplier` (0.5) of the size and ask before trading. |
| `HOLD` | Do not place the order now. Report the reasons. Trade only if the user overrides explicitly. |

The verdict never places, changes or cancels an order by itself. It is a heuristic filter, not advice. Within about ten minutes, reuse the saved file instead of buying again: `node scripts/market-gate.mjs --input biq-last-brief.json --symbol SOL`.

## Rules used

- `HOLD`: under two majors with data; brief over 24h old; two or more majors down 5% in 24h; a high-importance event within 2 hours.
- `CAUTION`: any major moved 5%; all majors down; brief over 2h old; high-importance event within 24h; the chosen symbol down 3% (24h) or 10% (7d) or not covered; any BIQ risk flag.

## Paying

The default payer is your Bankr wallet (`BANKR_API_KEY`). `--payer base` or `--payer solana` uses a local wallet and returns the transaction hash. Read [references/payment-safety.md](references/payment-safety.md) before the first paid call.

## If you cannot run Node

Use Bankr's own x402 client with the same ceiling, and only this URL:

```bash
bankr x402 call https://www.blockchainiq.co/api/x402/v1/brief --max-payment 0.01 --raw > result.json
```

Let the CLI ask for confirmation (no `-y`). Then confirm `paymentMade.payTo` is `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e` and `amountUsd` is at most 0.01. To analyse the saved result for free: `node scripts/market-gate.mjs --input result.json`. This route skips the guard's pre-payment checks and its 24h budget, so prefer the script.
