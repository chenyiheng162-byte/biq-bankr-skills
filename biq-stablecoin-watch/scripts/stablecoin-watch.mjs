#!/usr/bin/env node
// Buys the $0.02 Blockchain IQ USDC/EURC snapshot and checks a destination before funds move there.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GuardError, runSkill } from './biq-guard.mjs';

const HELP = `Usage: node stablecoin-watch.mjs [--pay] [--payer bankr|base|solana] [--chain base] [--token USDC] [--input saved.json] [--raw]
Without --pay: fetch and check the price quote only. Nothing is signed.`;

const clean = text => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 120);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const RANK = { OK: 0, WARN: 1, BLOCK: 2 };

function checkRow(row, now) {
  let verdict = 'OK';
  const reasons = [];
  const notes = [];
  const flag = (level, reason) => {
    if (RANK[level] > RANK[verdict]) verdict = level;
    reasons.push(reason);
  };
  if (row.paused === true) flag('BLOCK', 'The token contract is paused.');
  else if (row.paused !== false) flag('WARN', 'Pause state is unknown.');

  const day = Date.parse(`${row.asOfDay}T23:59:59Z`);
  if (!Number.isFinite(day) || now - day > 36 * 3_600_000) flag('WARN', 'The newest complete day is over 36h old.');
  const upgraded = Date.parse(row.lastUpgradeAt);
  if (Number.isFinite(upgraded) && now - upgraded < 7 * 86_400_000) flag('WARN', 'The implementation was upgraded in the last 7 days.');

  const d7 = row.supplyChange?.d7;
  const complete = row.completeDays7d === 7 && row.openGaps === 0 && finite(d7);
  if (!complete) flag('WARN', 'Seven-day history is incomplete.');
  const before = finite(row.totalSupply) && finite(d7) ? row.totalSupply - d7 : null;
  const change7dPct = complete && before > 0 ? Number((d7 / before * 100).toFixed(3)) : null;
  if (change7dPct !== null && change7dPct <= -5) flag('WARN', `Supply fell ${Math.abs(change7dPct)}% in 7 days.`);

  const net = row.netIssuance7d;
  const cctp = complete && finite(net?.cctpV1) && finite(net?.cctpV2) ? net.cctpV1 + net.cctpV2 : null;
  if (cctp !== null && cctp * d7 < 0) notes.push('Cross-chain (CCTP) net flow runs opposite to the local supply change.');
  if (row.blacklist?.complete === false) notes.push('Blacklist history is incomplete.');
  if (finite(row.blacklist?.adds30d) && row.blacklist.adds30d > 0) notes.push(`${row.blacklist.adds30d} blacklist additions in 30 days.`);
  if (row.lastControlEvent?.type)
    notes.push(`Last control event: ${clean(row.lastControlEvent.type)} at ${clean(row.lastControlEvent.time)}.`);

  return { chain: clean(row.chain), token: clean(row.token), verdict, reasons, notes, asOfDay: clean(row.asOfDay),
    totalSupply: row.totalSupply ?? null, supplyChange7dPct: change7dPct, cctpNet7d: cctp };
}

function options({ chain, token }) {
  if (!chain !== !token) throw new GuardError('ARGS', 'Pass both --chain and --token for a destination check.');
}

export function stablecoinWatch(data, { chain, token } = {}, now = Date.now()) {
  options({ chain, token });
  if (!Array.isArray(data) || !data.every(r => r && typeof r.chain === 'string' && typeof r.token === 'string'))
    throw new GuardError('DATA', 'Unexpected stablecoin snapshot schema.');
  const rows = data.map(row => checkRow(row, now));
  const splits = [...new Set(rows.map(r => r.token))].flatMap(name => {
    const group = rows.filter(r => r.token === name);
    if (group.length < 2 || group.some(r => r.supplyChange7dPct === null || r.asOfDay !== group[0].asOfDay)) return [];
    const gaining = group.filter(r => r.supplyChange7dPct > 0).map(r => r.chain);
    const shrinking = group.filter(r => r.supplyChange7dPct < 0).map(r => r.chain);
    return gaining.length && shrinking.length ? [{ token: name, gaining, shrinking }] : [];
  });
  let destination = null;
  if (chain) {
    const match = rows.filter(r => r.chain.toLowerCase() === chain.toLowerCase() &&
      r.token.toLowerCase() === token.toLowerCase());
    // Missing coverage is never reported as safe.
    destination = match.length === 1 ? match[0]
      : { chain: clean(chain), token: clean(token), verdict: 'UNKNOWN', reasons: ['Not covered by this snapshot.'], notes: [] };
  }
  return { destination, rows, splitWeeklyDirection: splits,
    disclaimer: 'Supply and contract signals only. They cannot establish a depeg. Not investment advice.' };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await runSkill({ resource: 'stablecoins', help: HELP, flags: { chain: 'string', token: 'string' }, validate: options, analyze: stablecoinWatch });
