#!/usr/bin/env node
// Buys a $0.03 signed Blockchain IQ price, verifies it locally and compares it with a quote.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GuardError, parseArgs, runSkill, safeError } from './biq-guard.mjs';
import { verifyOnchain, verifyReport } from './verify-report.mjs';

const HELP = `Usage: node oracle-check.mjs --symbol cbBTC [--pay] [--payer bankr|base|solana]
  [--compare 65000] [--max-bps 300] [--max-age-hours 24] [--onchain] [--input saved.json] [--raw]
Without --pay: fetch and check the price quote only. Nothing is signed.`;

function positive(value, fallback, name) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || !(number > 0)) throw new GuardError('ARGS', `--${name} must be a positive number.`);
  return number;
}

// Validate options before any money moves.
export function options(args) {
  if (!args.symbol) throw new GuardError('ARGS', 'Pass --symbol, for example --symbol cbBTC.');
  return {
    symbol: args.symbol,
    compare: positive(args.compare, null, 'compare'),
    maxBps: positive(args['max-bps'], 300, 'max-bps'),
    maxAgeHours: positive(args['max-age-hours'], 24, 'max-age-hours'),
  };
}

export async function oracleCheck(data, args, { now = Date.now(), verify, fetcher } = {}) {
  const { symbol, compare, maxBps, maxAgeHours } = options(args);
  const checked = await verifyReport(data, { symbol, now, ...verify });
  const result = { symbol, ...checked, compare: null };
  if (args.onchain) result.onchainIsValid = await verifyOnchain(data, { fetcher });
  if (!checked.verified || result.onchainIsValid === false) return { verdict: 'REJECT', ...result };
  if (compare !== null) {
    const deviationBps = Number((Math.abs(compare - Number(checked.priceUsd)) / Number(checked.priceUsd) * 10_000).toFixed(1));
    result.compare = { quoteUsd: compare, deviationBps, maxBps };
  }
  // A valid signature says who signed, not that the price is current.
  const verdict = checked.ageHours > maxAgeHours ? 'STALE'
    : !result.compare ? 'VERIFIED'
      : result.compare.deviationBps > maxBps ? 'DEVIATES' : 'MATCH';
  return { verdict, ...result };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flags = { symbol: 'string', compare: 'string', 'max-bps': 'string', 'max-age-hours': 'string', onchain: 'boolean' };
  try {
    const args = parseArgs(argv, flags);
    if (!args.help) options(args);
    await runSkill({ resource: 'oracle', help: HELP, flags, analyze: oracleCheck, argv });
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: safeError(error), retry: false }, null, 2));
    process.exitCode = 1;
  }
}
