// Offline fixtures. The 402 offers mirror the shape of live unpaid challenges; all keys are throwaway.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RAILS, ROOT } from '../shared/biq-guard.mjs';

export const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
export const FEE_PAYER = 'BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP';

export const offers = (amount = '10000') => ({
  base: { scheme: 'exact', network: RAILS.base.network, amount, asset: RAILS.base.asset, payTo: RAILS.base.payTo,
    maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } },
  solana: { scheme: 'exact', network: RAILS.solana.network, amount, asset: RAILS.solana.asset,
    payTo: RAILS.solana.payTo, maxTimeoutSeconds: 300, extra: { feePayer: FEE_PAYER } },
  polygon: { scheme: 'exact', network: RAILS.polygon.network, amount, asset: RAILS.polygon.asset,
    payTo: RAILS.polygon.payTo, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } },
});

export function challenge({ path = '/brief', accepts, amount, version = 2 } = {}) {
  return new Response(null, { status: 402, headers: {
    'PAYMENT-REQUIRED': encode({ x402Version: version, resource: { url: ROOT + path },
      accepts: accepts ?? Object.values(offers(amount)), extensions: { bazaar: {} } }),
  } });
}

export const brief = {
  asOf: '2026-12-22T12:00:00Z', flags: [], events: [],
  coins: ['btc', 'eth', 'sol', 'xrp'].map((symbol, i) => ({ symbol, price: 100 + i, change24h: i - 1, change7d: 1 })),
};

export function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'biq-skills-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, ledger: join(dir, 'receipts.jsonl') };
}
