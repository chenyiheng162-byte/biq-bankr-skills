// Payment guard shared by the Blockchain IQ Bankr skills.
// Source of truth: shared/biq-guard.mjs. Copies under */scripts are made by `npm run sync`.
// Dry runs and the Bankr payer need no npm packages. Local wallet payers load SDKs lazily.
import { appendFileSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const HOST = 'www.blockchainiq.co';
export const ROOT = `https://${HOST}/api/x402/v1`;
export const BANKR_PAY_URL = 'https://api.bankr.bot/wallet/x402-pay';

// Pinned from the free BIQ catalog on 2026-12-22. A rotation at the origin stops payments here.
export const RAILS = Object.freeze({
  base: Object.freeze({
    network: 'eip155:8453',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    payTo: '0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e',
  }),
  solana: Object.freeze({
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    payTo: 'HJF8qQWbgwHM3yzVSnsGDupTaZ2mfpjwwyzUfgqwvZUu',
  }),
  polygon: Object.freeze({
    network: 'eip155:137',
    asset: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    payTo: '0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e',
  }),
});

// Per-call ceilings in millionths of USDC. These equal the catalog prices.
export const RESOURCES = Object.freeze({
  brief: Object.freeze({ path: '/brief', cap: 10_000n }),
  stablecoins: Object.freeze({ path: '/stablecoins', cap: 20_000n }),
  oracle: Object.freeze({ path: '/oracle/price/', cap: 30_000n }),
});

export class GuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

export function safeError(error) {
  return error instanceof GuardError
    ? { code: error.code, message: error.message }
    : { code: 'INTERNAL', message: 'Operation failed. Check local configuration and receipts.' };
}

export function usdc(units) {
  const text = units.toString().padStart(7, '0');
  return `${text.slice(0, -6)}.${text.slice(-6)}`.replace(/\.?0+$/, '');
}

export function parseUsdc(raw, name) {
  if (!/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(raw))
    throw new GuardError('BUDGET_CONFIG', `${name} must be a nonnegative USDC decimal (max six decimals).`);
  const [whole, fraction = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}

export function resourceUrl(name, symbol) {
  if (!Object.hasOwn(RESOURCES, name)) throw new GuardError('RESOURCE', 'Unknown paid resource.');
  if (name !== 'oracle') return ROOT + RESOURCES[name].path;
  if (typeof symbol !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(symbol))
    throw new GuardError('SYMBOL', 'Expected a Base token symbol such as WETH or cbBTC.');
  return ROOT + RESOURCES.oracle.path + symbol;
}

const same = (network, a, b) => typeof a === 'string' &&
  (network.startsWith('eip155:') ? a.toLowerCase() === b.toLowerCase() : a === b);

export function decodeHeader(header) {
  if (typeof header !== 'string' || header.length > 65_536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) return null;
  try {
    const value = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function readChallenge(header, url) {
  const challenge = decodeHeader(header);
  if (!challenge || challenge.x402Version !== 2 || !Array.isArray(challenge.accepts) ||
      challenge.accepts.length < 1 || challenge.accepts.length > 16)
    throw new GuardError('CHALLENGE', 'Missing or unsupported PAYMENT-REQUIRED (x402 v2 expected).');
  if (challenge.resource?.url !== url)
    throw new GuardError('RESOURCE', 'Challenge URL differs from the requested BIQ resource.');
  return challenge;
}

function readOffer(offer, rail, cap) {
  if (offer.scheme !== 'exact') throw new GuardError('TERMS', 'Only the exact scheme is allowed.');
  if (!same(rail.network, offer.asset, rail.asset)) throw new GuardError('ASSET', 'Only native USDC is allowed.');
  if (!same(rail.network, offer.payTo, rail.payTo))
    throw new GuardError('PAYEE', 'Recipient differs from the pinned Blockchain IQ address.');
  if (typeof offer.amount !== 'string' || !/^[1-9]\d{0,19}$/.test(offer.amount) ||
      !Number.isInteger(offer.maxTimeoutSeconds) || offer.maxTimeoutSeconds < 1 || offer.maxTimeoutSeconds > 300)
    throw new GuardError('TERMS', 'Invalid amount or expiry in the payment offer.');
  const amount = BigInt(offer.amount);
  if (amount > cap) throw new GuardError('PRICE', `Quote ${usdc(amount)} exceeds the ${usdc(cap)} USDC cap.`);
  return amount;
}

/** Local wallet payers: pick exactly one offer and strip everything else before signing. */
export function checkLocalChallenge(header, url, { rail: name, cap, payer }) {
  const rail = RAILS[name];
  const challenge = readChallenge(header, url);
  const found = challenge.accepts.filter(o => o?.network === rail.network && o.scheme === 'exact');
  if (found.length !== 1) throw new GuardError('NETWORK', `Expected one exact ${name} mainnet offer.`);
  const [offer] = found;
  const amount = readOffer(offer, rail, cap);
  let extra;
  if (name === 'solana') {
    const feePayer = offer.extra?.feePayer;
    if (typeof feePayer !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(feePayer) ||
        offer.extra.splits !== undefined)
      throw new GuardError('TERMS', 'A single-recipient offer with a facilitator fee payer is required.');
    if (payer && feePayer === payer) throw new GuardError('FEE_PAYER', 'The payer must not be the fee payer.');
    extra = { feePayer };
  } else {
    const { name: token, version, assetTransferMethod } = offer.extra ?? {};
    if (token !== 'USD Coin' || version !== '2' ||
        (assetTransferMethod !== undefined && assetTransferMethod !== 'eip3009'))
      throw new GuardError('TERMS', 'Unexpected USDC signing domain or transfer method.');
    extra = { name: token, version, ...(assetTransferMethod && { assetTransferMethod }) };
  }
  const approved = {
    x402Version: 2,
    resource: challenge.resource,
    accepts: [{ scheme: 'exact', network: rail.network, asset: offer.asset, payTo: offer.payTo,
      amount: offer.amount, maxTimeoutSeconds: offer.maxTimeoutSeconds, extra }],
  };
  return { amount, approved };
}

/** Bankr picks the offer server-side, so every offer it could pick must pass. */
export function checkBankrChallenge(header, url, { cap }) {
  const challenge = readChallenge(header, url);
  let amount = 0n;
  let hasBase = false;
  for (const offer of challenge.accepts) {
    const rail = Object.values(RAILS).find(r => r.network === offer?.network);
    if (!rail) throw new GuardError('NETWORK', 'The challenge offers a network that is not pinned.');
    const quoted = readOffer(offer, rail, cap);
    if (quoted > amount) amount = quoted;
    if (rail === RAILS.base) hasBase = true;
  }
  if (!hasBase) throw new GuardError('NETWORK', 'Expected a Base mainnet USDC offer.');
  return { amount };
}

/** Append-only JSONL ledger. The rolling 24h budget holds across separate script runs. */
export function openLedger(file, { limit, now = Date.now }) {
  const lock = `${file}.lock`;
  function entries() {
    let text;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new GuardError('LEDGER', 'Cannot read the receipt ledger.');
    }
    const latest = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { /* handled below */ }
      if (!entry?.id || !/^\d+$/.test(entry.units ?? '') || !Number.isFinite(Date.parse(entry.timestamp)))
        throw new GuardError('LEDGER', 'The receipt ledger is damaged. Review it before paying again.');
      latest.set(entry.id, entry);
    }
    return [...latest.values()];
  }
  function append(entry) {
    try { appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 }); }
    catch { throw new GuardError('LEDGER', 'Cannot write the receipt ledger. No new payment is safe.'); }
  }
  // Unknown and pending outcomes count as spent. Only an explicit decline frees budget.
  const spent = () => entries()
    .filter(e => e.status !== 'declined' && now() - Date.parse(e.timestamp) < 86_400_000)
    .reduce((sum, e) => sum + BigInt(e.units), 0n);
  return {
    spent,
    append,
    reserve(entry) {
      try { mkdirSync(dirname(file), { recursive: true }); mkdirSync(lock); }
      catch { throw new GuardError('LEDGER_LOCKED', `Another payment holds ${lock}, or a run crashed. Check receipts, then remove it.`); }
      try {
        if (spent() + BigInt(entry.units) > limit)
          throw new GuardError('BUDGET', `Rolling 24h budget of ${usdc(limit)} USDC would be exceeded.`);
        append(entry);
      } finally { rmdirSync(lock); }
    },
  };
}

async function request(fetcher, url, init, timeout, consume) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetcher(url, { redirect: 'error', cache: 'no-store', ...init, signal: controller.signal });
    try { return await consume(response); }
    finally { if (!response.bodyUsed) void response.body?.cancel().catch(() => {}); }
  } catch (error) {
    if (error instanceof GuardError) throw error;
    if (controller.signal.aborted) throw new GuardError('TIMEOUT', 'Request timed out.');
    throw new GuardError('NETWORK_ERROR', 'Connection failed or redirect refused.');
  } finally { clearTimeout(timer); }
}

async function json(response) {
  try { return JSON.parse(await response.text()); }
  catch { throw new GuardError('JSON', 'Malformed JSON response.'); }
}

function checkStatus(response) {
  if (response.status === 503) throw new GuardError('STALE', 'BIQ data is stale or unavailable (503).');
  if (response.status === 402) throw new GuardError('PAYMENT_402', 'BIQ answered 402 again. Not signing twice.');
  if (!response.ok) throw new GuardError('HTTP', `BIQ returned HTTP ${response.status}.`);
}

export function unwrap(body) {
  if (!body || typeof body !== 'object' || body.data === undefined || body.data === null)
    throw new GuardError('DATA', 'Missing BIQ data envelope.');
  return body.data;
}

async function unpaidChallenge(fetcher, url, headers, timeout) {
  return request(fetcher, url, { method: 'GET', headers }, timeout, async response => {
    if (response.status !== 402) {
      checkStatus(response);
      throw new GuardError('NO_CHALLENGE', 'Expected a 402 quote. Nothing was signed or paid.');
    }
    return response.headers.get('PAYMENT-REQUIRED');
  });
}

async function localSigner(rail, env) {
  try {
    if (rail === 'base') {
      const { BIQ_PRIVATE_KEY: key, BIQ_PRIVATE_KEY_FILE: file } = env;
      if (!key === !file) throw new Error();
      const raw = file ? JSON.parse(readFileSync(file, 'utf8')).privateKey : key;
      if (!/^(0x)?[a-fA-F0-9]{64}$/.test(raw)) throw new Error();
      const [{ privateKeyToAccount }, { ExactEvmScheme }] = await Promise.all([
        import('viem/accounts'), import('@x402/evm'),
      ]);
      const account = privateKeyToAccount(raw.startsWith('0x') ? raw : `0x${raw}`);
      return { payer: account.address, scheme: new ExactEvmScheme(account) };
    }
    const { BIQ_SOLANA_SECRET_KEY: key, BIQ_SOLANA_KEY_FILE: file, SOLANA_RPC_URL: rpcUrl } = env;
    if (!key === !file || (rpcUrl && !rpcUrl.startsWith('https://'))) throw new Error();
    const [kit, { ExactSvmScheme, toClientSvmSigner }] = await Promise.all([
      import('@solana/kit'), import('@x402/svm'),
    ]);
    let bytes;
    if (file) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      bytes = Array.isArray(parsed) ? parsed : parsed.secretKey;
    } else {
      const value = key.trim();
      bytes = value.startsWith('[') ? JSON.parse(value) : Array.from(kit.getBase58Encoder().encode(value));
    }
    if (!Array.isArray(bytes) || bytes.length !== 64 ||
        !bytes.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) throw new Error();
    const signer = toClientSvmSigner(await kit.createKeyPairSignerFromBytes(Uint8Array.from(bytes)));
    const config = { transactionVersions: [0], ...(rpcUrl && { rpcUrl }) };
    return { payer: signer.address, scheme: new ExactSvmScheme(signer, config) };
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND')
      throw new GuardError('DEPENDENCIES', 'Run `npm ci` in the repository root first.');
    // Never echo file contents or signer diagnostics.
    throw new GuardError('WALLET', rail === 'base'
      ? 'Set exactly one valid BIQ_PRIVATE_KEY or BIQ_PRIVATE_KEY_FILE.'
      : 'Set exactly one valid BIQ_SOLANA_SECRET_KEY or BIQ_SOLANA_KEY_FILE.');
  }
}

async function settlement(header, rail, payer, units) {
  const unknown = { status: 'unknown', txHash: null };
  const result = decodeHeader(header);
  if (!result || result.network !== RAILS[rail].network ||
      (result.payer !== undefined && !same(RAILS[rail].network, result.payer, payer))) return unknown;
  if (result.success === false && result.transaction === '') return { status: 'declined', txHash: null };
  const tx = result.transaction;
  if (result.success !== true || typeof tx !== 'string' ||
      (result.amount !== undefined && result.amount !== units)) return unknown;
  if (rail === 'base') return /^0x[0-9a-f]{64}$/i.test(tx) ? { status: 'settled', txHash: tx } : unknown;
  const { isSignature } = await import('@solana/kit');
  return isSignature(tx) && tx !== '1'.repeat(64) ? { status: 'settled', txHash: tx } : unknown;
}

async function payLocal({ rail, url, cap, env, fetcher, timeout, ledger, now }) {
  const { payer, scheme } = await localSigner(rail, env);
  const headers = { Accept: 'application/json', 'Idempotency-Key': randomUUID() };
  const header = await unpaidChallenge(fetcher, url, headers, timeout);
  const { amount, approved } = checkLocalChallenge(header, url, { rail, cap, payer });
  const entry = {
    id: headers['Idempotency-Key'], status: 'pending', payer, rail, network: RAILS[rail].network,
    resource: url, amount: usdc(amount), units: String(amount), txHash: null,
    timestamp: new Date(now()).toISOString(),
  };
  ledger.reserve(entry);
  let signed;
  try {
    const { x402Client, x402HTTPClient } = await import('@x402/fetch');
    const client = new x402HTTPClient(new x402Client().register(RAILS[rail].network, scheme));
    signed = client.encodePaymentSignatureHeader(await client.createPaymentPayload(approved));
  } catch {
    ledger.append({ ...entry, status: 'declined' });
    throw new GuardError('SIGNING', 'Could not create the x402 authorization. Nothing was sent.');
  }
  let receipt;
  const record = result => {
    receipt = { ...entry, ...result };
    ledger.append(receipt);
  };
  try {
    const data = await request(fetcher, url, { method: 'GET', headers: { ...headers, ...signed } }, timeout,
      async response => {
        // Record settlement before looking at the status or body.
        record(await settlement(response.headers.get('PAYMENT-RESPONSE'), rail, payer, entry.units));
        checkStatus(response);
        if (receipt.status !== 'settled')
          throw new GuardError('SETTLEMENT', 'No confirmed settlement. Check receipts before paying again.');
        return unwrap(await json(response));
      });
    return { data, receipt };
  } catch (error) {
    if (!receipt) record({ status: 'unknown', txHash: null });
    error.receipt = receipt;
    throw error;
  }
}

// Bankr documents these refusals as happening before any payment.
const BANKR_UNPAID = new Set(['PAUSED', 'PER_TX_LIMIT_EXCEEDED', 'DAILY_LIMIT_EXCEEDED']);

export function judgeBankrResult(status, body, amount) {
  if ([401, 403, 429].includes(status)) return { status: 'declined' };
  const paid = body?.paymentMade;
  if (paid) {
    const rail = Object.entries(RAILS).find(([name, r]) => paid.network === name || paid.network === r.network)?.[1];
    const inLimits = rail && same(rail.network, paid.payTo, rail.payTo) &&
      typeof paid.amountUsd === 'number' && paid.amountUsd <= Number(usdc(amount)) * 1.01;
    return inLimits ? { status: 'settled' } : { status: 'unknown', violation: true };
  }
  if (body?.success === true) return { status: 'declined' };
  if (body?.success === false && BANKR_UNPAID.has(body.reason)) return { status: 'declined' };
  return { status: 'unknown' };
}

async function payBankr({ url, cap, env, fetcher, timeout, ledger, now }) {
  const apiKey = env.BANKR_API_KEY;
  if (!apiKey) throw new GuardError('BANKR_KEY', 'Set BANKR_API_KEY (read-write, Wallet API) or choose --payer base|solana.');
  const header = await unpaidChallenge(fetcher, url, { Accept: 'application/json' }, timeout);
  const { amount } = checkBankrChallenge(header, url, { cap });
  const entry = {
    id: randomUUID(), status: 'pending', rail: 'bankr', resource: url, amount: usdc(amount),
    units: String(amount), txHash: null, timestamp: new Date(now()).toISOString(),
  };
  ledger.reserve(entry);
  let receipt;
  const record = patch => {
    receipt = { ...entry, ...patch };
    ledger.append(receipt);
  };
  try {
    const data = await request(fetcher, BANKR_PAY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({ url, method: 'GET', maxPaymentUsd: Number(usdc(amount)) }),
    }, Math.max(timeout, 60_000), async response => {
      const body = await json(response).catch(() => null);
      const verdict = judgeBankrResult(response.status, body, amount);
      record({
        status: verdict.status,
        ...(body?.paymentMade && { network: String(body.paymentMade.network),
          payTo: String(body.paymentMade.payTo), paidUsd: Number(body.paymentMade.amountUsd) }),
      });
      if (verdict.violation)
        throw new GuardError('VIOLATION', 'Bankr reports a payment outside the pinned terms. Stop and review the wallet.');
      if (!response.ok || body?.success !== true)
        throw new GuardError('BANKR', `Bankr did not complete the call (HTTP ${response.status}). Check receipts and wallet activity.`);
      if (body.status >= 400) throw new GuardError('HTTP', `BIQ returned HTTP ${Number(body.status)}.`);
      return unwrap(body.response);
    });
    return { data, receipt };
  } catch (error) {
    if (!receipt) record({ status: 'unknown' });
    error.receipt = receipt;
    throw error;
  }
}

/** Quote a resource (default) or buy it (pay: true). One purchase signs at most once. */
export async function buy({
  resource, symbol, pay = false, payer = 'bankr', env = process.env, fetcher = globalThis.fetch,
  receiptFile = env.BIQ_RECEIPTS || 'biq-receipts.jsonl', timeoutMs = 30_000, now = Date.now,
}) {
  const url = resourceUrl(resource, symbol);
  if (!['bankr', 'base', 'solana'].includes(payer))
    throw new GuardError('PAYER', 'Payer must be bankr, base or solana.');
  let { cap } = RESOURCES[resource];
  if (env.BIQ_MAX_USDC) {
    const lower = parseUsdc(env.BIQ_MAX_USDC, 'BIQ_MAX_USDC');
    if (lower < cap) cap = lower;
  }
  if (pay !== true) {
    const header = await unpaidChallenge(fetcher, url, { Accept: 'application/json' }, timeoutMs);
    const { amount } = payer === 'bankr'
      ? checkBankrChallenge(header, url, { cap })
      : checkLocalChallenge(header, url, { rail: payer, cap });
    const rail = payer === 'solana' ? RAILS.solana : RAILS.base;
    return { paid: false, quote: { resource: url, amountUsdc: usdc(amount), capUsdc: usdc(cap),
      payer, network: rail.network, payTo: rail.payTo } };
  }
  const limit = parseUsdc(env.BIQ_DAILY_BUDGET_USDC ?? '0.10', 'BIQ_DAILY_BUDGET_USDC');
  const ledger = openLedger(receiptFile, { limit, now });
  const shared = { url, cap, env, fetcher, timeout: timeoutMs, ledger, now };
  const { data, receipt } = payer === 'bankr' ? await payBankr(shared) : await payLocal({ ...shared, rail: payer });
  return { paid: true, data, receipt, budget: { dailyLimitUsdc: usdc(limit), used24hUsdc: usdc(ledger.spent()) } };
}

export function parseArgs(argv, extra = {}) {
  const flags = { pay: 'boolean', raw: 'boolean', help: 'boolean', payer: 'string', input: 'string', ...extra };
  const out = {};
  for (let i = 0; i < argv.length; ++i) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (!name || !Object.hasOwn(flags, name)) throw new GuardError('ARGS', `Unknown argument. Use --help.`);
    if (flags[name] === 'boolean') out[name] = true;
    else {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new GuardError('ARGS', `--${name} needs a value.`);
      out[name] = value;
    }
  }
  return out;
}

/** A saved purchase, a raw BIQ body or `bankr x402 call --raw` output can be re-analysed for free. */
export function readInput(file) {
  let body;
  try { body = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new GuardError('INPUT', 'Cannot read the input JSON file.'); }
  return unwrap(body?.response ?? body);
}

/** Shared command line: quote by default, --pay buys, --input re-analyses without paying. */
export async function runSkill({ resource, help, flags, validate, analyze, argv = process.argv.slice(2), env = process.env }) {
  const print = value => console.log(JSON.stringify(value, null, 2));
  try {
    const args = parseArgs(argv, flags);
    if (args.help) return console.log(help);
    validate?.(args); // Refuse unusable options before any money moves.
    if (args.input) {
      print({ ok: true, paid: false, analysis: await analyze(readInput(args.input), args) });
      return;
    }
    const result = await buy({
      resource, symbol: args.symbol, pay: args.pay === true,
      payer: args.payer ?? env.BIQ_PAYER ?? 'bankr', env,
    });
    if (!result.paid) {
      print({ ok: true, ...result, note: 'Dry run: nothing was signed or paid. Add --pay to buy.' });
      return;
    }
    // Keep the bought response so it can be analysed again without paying.
    const saved = join(dirname(env.BIQ_RECEIPTS || 'biq-receipts.jsonl'), `biq-last-${resource}.json`);
    let savedTo = saved;
    try { writeFileSync(saved, JSON.stringify({ data: result.data }), { mode: 0o600 }); }
    catch { savedTo = null; }
    const { data, ...rest } = result;
    let analysis;
    try { analysis = await analyze(data, args); }
    catch (error) {
      error.receipt = result.receipt; // Paid: show the receipt even when the data cannot be analysed.
      throw error;
    }
    print({ ok: true, ...rest, savedTo, analysis, ...(args.raw && { data }) });
  } catch (error) {
    print({ ok: false, error: safeError(error), ...(error.receipt && { receipt: error.receipt }), retry: false });
    process.exitCode = 1;
  }
}
