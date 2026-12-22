// Offline payment-guard tests. No network, no real keys, no real money.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBase58Decoder } from '@solana/kit';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { authorizationTypes } from '@x402/evm';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  BANKR_PAY_URL, RAILS, ROOT, buy, checkLocalChallenge, parseArgs, resourceUrl, usdc,
} from '../shared/biq-guard.mjs';
import { FEE_PAYER, brief, challenge, encode, offers, temp } from './fixtures.mjs';

const tx = '0x' + 'ab'.repeat(32);
const evmKey = generatePrivateKey();
const payer = privateKeyToAccount(evmKey).address;
const baseEnv = extra => ({ BIQ_PRIVATE_KEY: evmKey, ...extra });
const readLedger = file => readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);

// Each entry answers one request in order. Anything beyond the script fails the test.
function script(...steps) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    const step = steps[calls.length - 1];
    if (!step) throw new Error('Unexpected request');
    return typeof step === 'function' ? step(url, init) : step;
  };
  return { fetcher, calls };
}
const settled = (patch = {}, body = { data: brief }, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'PAYMENT-RESPONSE': encode({ success: true, transaction: tx, network: RAILS.base.network, payer, ...patch }) },
});

test('a dry run quotes without a wallet, a ledger entry or a signature', async t => {
  const { ledger } = temp(t);
  for (const who of ['bankr', 'base', 'solana']) {
    const { fetcher, calls } = script(challenge());
    const result = await buy({ resource: 'brief', payer: who, env: {}, fetcher, receiptFile: ledger });
    assert.equal(result.paid, false);
    assert.equal(result.quote.amountUsdc, '0.01');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.has('payment-signature'), false);
  }
  assert.throws(() => readFileSync(ledger), { code: 'ENOENT' });
});

test('anything but pay === true stays a dry run', async t => {
  const { ledger } = temp(t);
  for (const pay of [undefined, 'true', 1, 'yes']) {
    const { fetcher, calls } = script(challenge());
    const result = await buy({ resource: 'brief', pay, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger });
    assert.equal(result.paid, false);
    assert.equal(calls.length, 1);
  }
});

const bad = [
  ['NETWORK', { network: 'eip155:1' }], ['ASSET', { asset: RAILS.polygon.asset }],
  ['PAYEE', { payTo: '0x' + '1'.repeat(40) }], ['PRICE', { amount: '10001' }],
  ['TERMS', { amount: '-1' }], ['TERMS', { amount: '1e4' }], ['TERMS', { amount: '0' }],
  ['TERMS', { maxTimeoutSeconds: 301 }], ['TERMS', { extra: { name: 'USD Coin', version: '1' } }],
  ['TERMS', { extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' } }],
  ['NETWORK', { scheme: 'upto' }],
];
for (const [code, patch] of bad) {
  test(`Base wallet refuses ${JSON.stringify(patch)} with ${code} before signing`, async t => {
    const { ledger } = temp(t);
    const { fetcher, calls } = script(challenge({ accepts: [{ ...offers().base, ...patch }] }));
    await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger }), { code });
    assert.equal(calls.length, 1);
    assert.throws(() => readFileSync(ledger), { code: 'ENOENT' });
  });
}

test('refuses another resource, protocol version, unreadable header and duplicate offers', async t => {
  const { ledger } = temp(t);
  const cases = [
    ['RESOURCE', challenge({ path: '/stablecoins' })],
    ['CHALLENGE', challenge({ version: 1 })],
    ['CHALLENGE', new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': 'not base64!' } })],
    ['NETWORK', challenge({ accepts: [offers().base, offers().base] })],
    ['STALE', new Response(null, { status: 503 })],
    ['NO_CHALLENGE', Response.json({ data: brief })],
  ];
  for (const [code, response] of cases) {
    const { fetcher, calls } = script(response);
    await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger }), { code });
    assert.equal(calls.length, 1);
  }
});

test('Solana terms: fee payer must exist, be separate and pay a single recipient', () => {
  const header = accept => challenge({ accepts: [accept] }).headers.get('PAYMENT-REQUIRED');
  const check = (patch, wallet) => checkLocalChallenge(header({ ...offers().solana, ...patch }), ROOT + '/brief',
    { rail: 'solana', cap: 10_000n, payer: wallet });
  assert.equal(check({}).amount, 10_000n);
  assert.deepEqual(check({ extra: { feePayer: FEE_PAYER, memo: 'x' } }).approved.accepts[0].extra, { feePayer: FEE_PAYER });
  assert.throws(() => check({ extra: {} }), { code: 'TERMS' });
  assert.throws(() => check({ extra: { feePayer: 'short' } }), { code: 'TERMS' });
  assert.throws(() => check({ extra: { feePayer: FEE_PAYER, splits: [] } }), { code: 'TERMS' });
  assert.throws(() => check({}, FEE_PAYER), { code: 'FEE_PAYER' });
  assert.throws(() => check({ payTo: RAILS.solana.payTo.toLowerCase() }), { code: 'PAYEE' });
  assert.throws(() => check({ asset: RAILS.solana.asset.toLowerCase() }), { code: 'ASSET' });
});

test('Base payment signs one verifiable EIP-3009 authorization and records the receipt', async t => {
  const { ledger } = temp(t);
  const { fetcher, calls } = script(challenge(), settled());
  const result = await buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger });
  assert.equal(result.receipt.status, 'settled');
  assert.equal(result.receipt.txHash, tx);
  assert.equal(result.budget.used24hUsdc, '0.01');
  assert.deepEqual(result.data, brief);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.url === ROOT + '/brief' && c.init.redirect === 'error'));
  assert.equal(calls[0].headers.has('payment-signature'), false);
  assert.equal(calls[0].headers.get('idempotency-key'), calls[1].headers.get('idempotency-key'));
  const payment = decodePaymentSignatureHeader(calls[1].headers.get('payment-signature'));
  const { authorization: auth, signature } = payment.payload;
  assert.equal(auth.to.toLowerCase(), RAILS.base.payTo.toLowerCase());
  assert.equal(auth.value, '10000');
  assert.equal(payment.extensions, undefined);
  assert.ok(await verifyTypedData({
    address: payer, signature, types: authorizationTypes, primaryType: 'TransferWithAuthorization',
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: RAILS.base.asset },
    message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) },
  }));
  assert.deepEqual(readLedger(ledger).map(e => e.status), ['pending', 'settled']);
  assert.equal(readFileSync(ledger, 'utf8').includes(evmKey.slice(2)), false);
});

test('Solana payment signs only the pinned USDC transfer and leaves the fee payer unsigned', async t => {
  const { ledger, dir } = temp(t);
  const { privateKey } = generateKeyPairSync('ed25519');
  const { d, x } = privateKey.export({ format: 'jwk' });
  const secret = Buffer.concat([Buffer.from(d, 'base64url'), Buffer.from(x, 'base64url')]);
  const base58 = getBase58Decoder();
  const wallet = base58.decode(secret.subarray(32));
  const signature = base58.decode(randomBytes(64));
  const keyFile = join(dir, 'solana.json');
  writeFileSync(keyFile, JSON.stringify(Array.from(secret)), { mode: 0o600 });
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  const rpc = {
    getAccountInfo: { data: [mint.toString('base64'), 'base64'], owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      executable: false, lamports: 1000000, space: 82, rentEpoch: 0 },
    getLatestBlockhash: { blockhash: base58.decode(randomBytes(32)), lastValidBlockHeight: 1000 },
  };
  const signed = [];
  const fetcher = async (url, init) => {
    if (String(url) === ROOT + '/brief') {
      if (!new Headers(init.headers).has('PAYMENT-SIGNATURE')) return challenge();
      signed.push(new Headers(init.headers).get('PAYMENT-SIGNATURE'));
      return Response.json({ data: brief }, { headers: { 'PAYMENT-RESPONSE':
        encode({ success: true, transaction: signature, network: RAILS.solana.network, payer: wallet }) } });
    }
    assert.equal(String(url), 'https://api.mainnet-beta.solana.com');
    const { id, method } = JSON.parse(init.body);
    assert.ok(rpc[method], method);
    return Response.json({ jsonrpc: '2.0', id, result: { context: { slot: 1 }, value: rpc[method] } });
  };
  t.mock.method(globalThis, 'fetch', fetcher);
  const result = await buy({ resource: 'brief', pay: true, payer: 'solana', env: { BIQ_SOLANA_KEY_FILE: keyFile }, receiptFile: ledger });
  assert.equal(result.receipt.status, 'settled');
  assert.equal(result.receipt.txHash, signature);
  assert.equal(result.receipt.payer, wallet);
  assert.equal(signed.length, 1);
  const payment = decodePaymentSignatureHeader(signed[0]);
  assert.equal(payment.accepted.payTo, RAILS.solana.payTo);
  assert.equal(payment.accepted.amount, '10000');
  assert.equal(typeof payment.payload.transaction, 'string');
});

test('an unclear outcome keeps the money reserved and blocks the next purchase', async t => {
  const { ledger } = temp(t);
  const env = baseEnv({ BIQ_DAILY_BUDGET_USDC: '0.015' });
  for (const response of [settled({ transaction: 'bogus' })]) {
    const { fetcher, calls } = script(challenge(), response);
    await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env, fetcher, receiptFile: ledger }), { code: 'SETTLEMENT' });
    assert.equal(calls.length, 2);
  }
  assert.equal(readLedger(ledger).at(-1).status, 'unknown');
  const next = script(challenge());
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env, fetcher: next.fetcher, receiptFile: ledger }), { code: 'BUDGET' });
  assert.equal(next.calls.length, 1);
});

test('transport failure after signing is recorded as unknown, never retried', async t => {
  const { ledger } = temp(t);
  const { fetcher, calls } = script(challenge(), () => { throw new Error(evmKey); });
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger }),
    error => error.code === 'NETWORK_ERROR' && !error.message.includes(evmKey) && error.receipt.status === 'unknown');
  assert.equal(calls.length, 2);
});

test('timeout after signing holds the reservation', async t => {
  const { ledger } = temp(t);
  const hang = (_, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error())));
  const { fetcher } = script(challenge(), hang);
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger, timeoutMs: 100 }),
    { code: 'TIMEOUT' });
  assert.equal(readLedger(ledger).at(-1).status, 'unknown');
});

test('a second 402 stops, and an explicit decline frees the budget', async t => {
  const { ledger } = temp(t);
  const { fetcher, calls } = script(challenge(), settled({ success: false, transaction: '' }, {}, 402));
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger }),
    { code: 'PAYMENT_402' });
  assert.equal(calls.length, 2);
  assert.equal(readLedger(ledger).at(-1).status, 'declined');
});

test('settlement is recorded even when the paid body is broken', async t => {
  const { ledger } = temp(t);
  const broken = new Response('{', { headers: settled().headers });
  const { fetcher } = script(challenge(), broken);
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher, receiptFile: ledger }), { code: 'JSON' });
  assert.equal(readLedger(ledger).at(-1).txHash, tx);
});

test('the rolling 24h budget survives new processes and forgets old spend', async t => {
  const { ledger } = temp(t);
  const entry = (id, ageHours) => JSON.stringify({ id, status: 'settled', units: '100000',
    timestamp: new Date(Date.now() - ageHours * 3_600_000).toISOString() }) + '\n';
  writeFileSync(ledger, entry('old', 25) + entry('new', 1));
  const first = script(challenge());
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher: first.fetcher, receiptFile: ledger }),
    { code: 'BUDGET' });
  writeFileSync(ledger, entry('old', 25));
  const second = script(challenge(), settled());
  const result = await buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher: second.fetcher, receiptFile: ledger });
  assert.equal(result.budget.used24hUsdc, '0.01');
});

test('a damaged ledger or a held lock fails closed before signing', async t => {
  const { ledger } = temp(t);
  writeFileSync(ledger, '{not json}\n');
  const first = script(challenge());
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher: first.fetcher, receiptFile: ledger }),
    { code: 'LEDGER' });
  writeFileSync(ledger, '');
  mkdirSync(ledger + '.lock');
  const second = script(challenge());
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: baseEnv(), fetcher: second.fetcher, receiptFile: ledger }),
    { code: 'LEDGER_LOCKED' });
  assert.equal(second.calls.length, 1);
});

test('BIQ_MAX_USDC can only lower the cap', async t => {
  const { ledger } = temp(t);
  const low = script(challenge());
  await assert.rejects(buy({ resource: 'brief', payer: 'base', env: { BIQ_MAX_USDC: '0.005' }, fetcher: low.fetcher, receiptFile: ledger }),
    { code: 'PRICE' });
  const high = script(challenge({ amount: '10001' }));
  await assert.rejects(buy({ resource: 'brief', payer: 'base', env: { BIQ_MAX_USDC: '50' }, fetcher: high.fetcher, receiptFile: ledger }),
    { code: 'PRICE' });
});

const bankrKey = 'bk_test_only_not_a_real_key';
const bankrOk = (patch = {}) => Response.json({ success: true, status: 200, response: { data: brief },
  paymentMade: { amountUsd: 0.01, network: 'base', payTo: RAILS.base.payTo }, ...patch });
const viaBankr = (ledger, fetcher, extra) => buy({ resource: 'brief', pay: true, env: { BANKR_API_KEY: bankrKey },
  fetcher, receiptFile: ledger, ...extra });

test('Bankr payer checks every offer, caps the payment and only sends the key to Bankr', async t => {
  const { ledger } = temp(t);
  const { fetcher, calls } = script(challenge(), bankrOk());
  const result = await viaBankr(ledger, fetcher);
  assert.equal(result.receipt.status, 'settled');
  assert.equal(result.receipt.txHash, null);
  assert.equal(calls[1].url, BANKR_PAY_URL);
  assert.equal(calls[0].headers.has('x-api-key'), false);
  assert.equal(calls[1].headers.get('x-api-key'), bankrKey);
  assert.deepEqual(JSON.parse(calls[1].init.body), { url: ROOT + '/brief', method: 'GET', maxPaymentUsd: 0.01 });
  assert.equal(readFileSync(ledger, 'utf8').includes(bankrKey), false);
});

test('Bankr payer never posts when any offer it could pick is unpinned', async t => {
  const { ledger } = temp(t);
  const rogue = [
    { ...offers().base, network: 'eip155:1' },
    { ...offers().polygon, payTo: '0x' + '2'.repeat(40) },
    { ...offers().solana, amount: '20000' },
  ];
  for (const offer of rogue) {
    const { fetcher, calls } = script(challenge({ accepts: [offers().base, offer] }));
    await assert.rejects(viaBankr(ledger, fetcher), error => ['NETWORK', 'PAYEE', 'PRICE'].includes(error.code));
    assert.equal(calls.length, 1);
  }
});

test('Bankr outcomes map to settled, declined or held', async t => {
  const cases = [
    [Response.json({ success: false, reason: 'PAUSED' }, { status: 400 }), 'BANKR', 'declined'],
    [Response.json({ error: 'Read-only API key' }, { status: 403 }), 'BANKR', 'declined'],
    [Response.json({ success: false, error: 'upstream' }, { status: 400 }), 'BANKR', 'unknown'],
    [new Response('<html>', { status: 502 }), 'BANKR', 'unknown'],
    [bankrOk({ paymentMade: { amountUsd: 0.01, network: 'base', payTo: '0x' + '3'.repeat(40) } }), 'VIOLATION', 'unknown'],
    [bankrOk({ paymentMade: { amountUsd: 0.5, network: 'base', payTo: RAILS.base.payTo } }), 'VIOLATION', 'unknown'],
    [bankrOk({ status: 503 }), 'HTTP', 'settled'],
  ];
  for (const [response, code, status] of cases) {
    const { ledger } = temp(t);
    const { fetcher, calls } = script(challenge(), response);
    await assert.rejects(viaBankr(ledger, fetcher), { code });
    assert.equal(readLedger(ledger).at(-1).status, status, `${code} ${status}`);
    assert.equal(calls.length, 2);
  }
});

test('Bankr payment on the pinned Solana rail is settled, not a violation', async t => {
  const { ledger } = temp(t);
  const paymentMade = { amountUsd: 0.01, network: 'solana', payTo: RAILS.solana.payTo };
  const { fetcher } = script(challenge(), bankrOk({ paymentMade }));
  assert.equal((await viaBankr(ledger, fetcher)).receipt.status, 'settled');
});

test('missing credentials and bad input stop before any payment', async t => {
  const { ledger } = temp(t);
  const none = script();
  await assert.rejects(buy({ resource: 'brief', pay: true, env: {}, fetcher: none.fetcher, receiptFile: ledger }), { code: 'BANKR_KEY' });
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'base', env: {}, fetcher: none.fetcher, receiptFile: ledger }), { code: 'WALLET' });
  await assert.rejects(buy({ resource: 'brief', pay: true, payer: 'solana', env: {}, fetcher: none.fetcher, receiptFile: ledger }), { code: 'WALLET' });
  await assert.rejects(buy({ resource: 'brief', payer: 'cash', fetcher: none.fetcher, env: {} }), { code: 'PAYER' });
  assert.equal(none.calls.length, 0);
  for (const symbol of ['../brief', 'a/b', 'x?y=1', '', undefined])
    assert.throws(() => resourceUrl('oracle', symbol), { code: 'SYMBOL' });
  assert.throws(() => resourceUrl('toString'), { code: 'RESOURCE' });
  assert.throws(() => parseArgs(['--payee', 'x']), { code: 'ARGS' });
  assert.throws(() => parseArgs(['--payer']), { code: 'ARGS' });
  assert.equal(usdc(10_000n), '0.01');
  assert.equal(usdc(0n), '0');
  assert.equal(usdc(12_000_000n), '12');
});

test('command line: dry run by default, --pay buys once, and no key is printed', t => {
  const { dir } = temp(t);
  const keyFile = join(dir, 'evm.json');
  writeFileSync(keyFile, JSON.stringify({ privateKey: evmKey }), { mode: 0o600 });
  const preload = join(dir, 'fake-fetch.mjs');
  writeFileSync(preload, `
    globalThis.fetch = async (url, init) => new Headers(init.headers).has('PAYMENT-SIGNATURE')
      ? new Response(${JSON.stringify(JSON.stringify({ data: brief }))}, { headers: ${JSON.stringify(Object.fromEntries(settled().headers))} })
      : new Response(null, { status: 402, headers: ${JSON.stringify(Object.fromEntries(challenge().headers))} });
  `);
  const cli = fileURLToPath(new URL('../biq-market-gate/scripts/market-gate.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, ['--import', preload, cli, ...args], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, BIQ_PAYER: 'base', BIQ_PRIVATE_KEY_FILE: keyFile },
  });
  const quote = run();
  assert.equal(quote.status, 0, quote.stdout + quote.stderr);
  assert.equal(JSON.parse(quote.stdout).paid, false);
  const paid = run('--pay');
  assert.equal(paid.status, 0, paid.stdout + paid.stderr);
  const output = JSON.parse(paid.stdout);
  assert.equal(output.receipt.txHash, tx);
  assert.ok(['GO', 'CAUTION', 'HOLD'].includes(output.analysis.verdict));
  const again = run('--input', output.savedTo);
  assert.equal(JSON.parse(again.stdout).paid, false);
  assert.equal(readLedger(join(dir, 'biq-receipts.jsonl')).length, 2);
  for (const result of [quote, paid, again])
    assert.equal((result.stdout + result.stderr).includes(evmKey.slice(2)), false);
  // Bought data that cannot be analysed still reports the receipt.
  writeFileSync(preload, readFileSync(preload, 'utf8').replace(JSON.stringify(JSON.stringify({ data: brief })), JSON.stringify('{"data":{}}')));
  const odd = JSON.parse(run('--pay').stdout);
  assert.deepEqual([odd.error.code, odd.receipt.txHash], ['DATA', tx]);
  const unknown = run('--max-payment', '9');
  assert.equal(unknown.status, 1);
  assert.equal(JSON.parse(unknown.stdout).error.code, 'ARGS');
});
