#!/usr/bin/env node
// Buys the $0.01 Blockchain IQ market brief and turns it into a pre-trade gate.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GuardError, runSkill } from './biq-guard.mjs';

const HELP = `Usage: node market-gate.mjs [--pay] [--payer bankr|base|solana] [--symbol SOL] [--input saved.json] [--raw]
Without --pay: fetch and check the price quote only. Nothing is signed.`;

const clean = text => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);
const finite = value => typeof value === 'number' && Number.isFinite(value);

// BIQ event times are US Eastern. Find the UTC instant, honouring daylight saving time.
export function easternToUtc(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !/^\d{2}:\d{2}$/.test(time ?? '')) return null;
  const naive = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(naive)) return null;
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' })
    .formatToParts(new Date(naive + 5 * 3_600_000)).find(p => p.type === 'timeZoneName').value;
  const [, sign, hours, minutes] = zone.match(/GMT([+-])(\d{2}):(\d{2})/) ?? [, '-', '05', '00'];
  return naive - (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
}

export function marketGate(data, { symbol } = {}, now = Date.now()) {
  if (!data || !Array.isArray(data.coins) || !Array.isArray(data.events) || !Array.isArray(data.flags))
    throw new GuardError('DATA', 'Unexpected market brief schema.');
  const hold = [];
  const caution = [];
  const moves = data.coins.filter(c => finite(c?.change24h));
  const advancing = moves.filter(c => c.change24h > 0).length;
  const declining = moves.filter(c => c.change24h < 0).length;
  if (moves.length < 2) hold.push('Fewer than two majors have a 24h move.');
  if (moves.filter(c => c.change24h <= -5).length >= 2) hold.push('Two or more majors fell 5% or more in 24h.');
  else if (moves.some(c => Math.abs(c.change24h) >= 5)) caution.push('A major moved 5% or more in 24h.');
  if (moves.length >= 2 && declining === moves.length) caution.push('Every observed major is declining.');

  const age = now - Date.parse(data.asOf);
  if (!Number.isFinite(age) || age > 86_400_000 || age < -600_000) hold.push('The brief timestamp is missing, future or over 24h old.');
  else if (age > 7_200_000) caution.push('The brief is more than 2h old.');

  const upcoming = [];
  for (const event of data.events) {
    const important = Number(event?.importance) >= 3 || event?.importance === 'high';
    const at = easternToUtc(event?.date, event?.time);
    const hours = at === null ? null : (at - now) / 3_600_000;
    if (hours !== null && hours < -1) continue;
    upcoming.push({ title: clean(event?.title), dateET: clean(event?.date), timeET: event?.time ? clean(event.time) : null,
      hoursAway: hours === null ? null : Number(hours.toFixed(1)), important });
    if (!important) continue;
    if (hours !== null && hours <= 2) hold.push(`High-importance event within 2h: ${clean(event.title)}.`);
    else if (hours === null || hours <= 24) caution.push(`High-importance event within 24h or untimed: ${clean(event.title)}.`);
  }

  let focus = null;
  if (symbol) {
    const coin = data.coins.find(c => String(c?.symbol).toLowerCase() === symbol.toLowerCase());
    if (!coin) caution.push(`${clean(symbol).toUpperCase()} is not covered by the brief. Gate is market-wide only.`);
    else {
      focus = { symbol: clean(coin.symbol), price: coin.price ?? null, change24h: coin.change24h ?? null,
        change7d: coin.change7d ?? null };
      if (!finite(coin.change24h)) caution.push(`No 24h move for ${focus.symbol}.`);
      else if (coin.change24h <= -3) caution.push(`${focus.symbol} is down 3% or more in 24h.`);
      if (finite(coin.change7d) && coin.change7d <= -10) caution.push(`${focus.symbol} is down 10% or more in 7d.`);
    }
  }
  const flags = data.flags.slice(0, 10).map(clean);
  if (flags.length) caution.push(`BIQ raised ${flags.length} risk flag(s).`);

  const verdict = hold.length ? 'HOLD' : caution.length ? 'CAUTION' : 'GO';
  return {
    verdict,
    sizeMultiplier: { GO: 1, CAUTION: 0.5, HOLD: 0 }[verdict],
    reasons: [...hold, ...caution],
    asOf: clean(data.asOf),
    breadth24h: { advancing, declining, observed: moves.length, missing: data.coins.length - moves.length },
    focus,
    upcoming: upcoming.slice(0, 10),
    biqFlags: flags,
    disclaimer: 'Heuristic filter over market data. Not investment advice.',
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await runSkill({ resource: 'brief', help: HELP, flags: { symbol: 'string' }, analyze: marketGate });
