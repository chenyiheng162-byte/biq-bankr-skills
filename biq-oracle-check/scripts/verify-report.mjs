// Full local verification of a Blockchain IQ signed price report.
// Domain and struct come from the verified BIQVerifier contract on Base (Sourcify exact match).
import { encodeFunctionData, hashTypedData, keccak256, recoverAddress, toHex } from 'viem';

export const VERIFIER = '0x1ab62916a7978d7d700930bc9176533ce16bd330';
export const SIGNER = '0x92AACe6225d11efCa7eCc47e247C588C8B4Ef681';
const REPORT = [
  { name: 'feedId', type: 'bytes32' }, { name: 'value', type: 'int256' }, { name: 'decimals', type: 'uint8' },
  { name: 'observedAt', type: 'uint64' }, { name: 'expiresAt', type: 'uint64' }, { name: 'metaHash', type: 'bytes32' },
];

const lower = value => String(value).toLowerCase();
const hex = (value, bytes) => typeof value === 'string' && new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value);
const uint = value => /^(0|[1-9]\d{0,29})$/.test(String(value));

// 61970908395 with 6 decimals and "61970.908395" must be the same number.
function scaled(value, decimals) {
  const text = value.toString().padStart(decimals + 1, '0');
  const whole = text.slice(0, text.length - decimals);
  return trim(decimals ? `${whole}.${text.slice(-decimals)}` : whole);
}
const trim = text => text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;

export function parseReport(data) {
  const r = data?.report;
  if (!r || !hex(r.feedId, 32) || !hex(r.metaHash, 32) || !hex(data.signature, 65) ||
      !uint(r.value) || !uint(r.observedAt) || !uint(r.expiresAt) ||
      !Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 36) return null;
  return { feedId: r.feedId, value: BigInt(r.value), decimals: r.decimals, observedAt: BigInt(r.observedAt),
    expiresAt: BigInt(r.expiresAt), metaHash: r.metaHash };
}

// The signer and verifier parameters exist for offline tests. The command line cannot change them.
export async function verifyReport(data, { symbol, now = Date.now(), signer = SIGNER, verifier = VERIFIER } = {}) {
  const message = parseReport(data);
  if (!message) return { verified: false, failures: ['Report or signature is missing or malformed.'] };
  const failures = [];
  // BIQ signs its own spelling (cbBTC). A request typed in another case is the same token.
  const named = typeof data.symbol === 'string' && lower(data.symbol) === lower(symbol) ? data.symbol : null;
  const feed = `BIQ_PRICE_BASE:${named ?? symbol}/USD`;
  if (named === null) failures.push('Symbol differs from the request.');
  if (data.feed !== feed || lower(message.feedId) !== keccak256(toHex(feed)))
    failures.push('Signed feed id does not match the requested symbol.');
  if (data.chainId !== 8453 || lower(data.verifier) !== lower(verifier)) failures.push('Unexpected chain or verifier contract.');
  if (typeof data.priceUsd !== 'string' || trim(data.priceUsd) !== scaled(message.value, message.decimals))
    failures.push('Displayed price differs from the signed value.');
  if (message.value <= 0n) failures.push('Signed price is not positive.');

  const seconds = BigInt(Math.floor(now / 1000));
  if (message.expiresAt <= message.observedAt || message.expiresAt - message.observedAt > 172_800n)
    failures.push('Invalid validity window.');
  if (seconds > message.expiresAt) failures.push('Report has expired.');
  if (message.observedAt > seconds + 300n) failures.push('Report is from the future.');

  const digest = hashTypedData({
    domain: { name: 'BIQ Oracle', version: '1', chainId: 8453, verifyingContract: verifier },
    types: { Report: REPORT }, primaryType: 'Report', message,
  });
  if (data.digest !== undefined && lower(data.digest) !== digest) failures.push('Published digest differs from the report.');
  try {
    const recovered = await recoverAddress({ hash: digest, signature: data.signature });
    if (lower(recovered) !== lower(signer)) failures.push('Signature is not from the pinned BIQ signer.');
  } catch { failures.push('Signature recovery failed.'); }

  return {
    verified: failures.length === 0,
    failures,
    priceUsd: failures.length === 0 ? scaled(message.value, message.decimals) : null,
    ageHours: Number(((now / 1000 - Number(message.observedAt)) / 3600).toFixed(2)),
    metaHashMatches: typeof data.meta === 'string' ? keccak256(toHex(data.meta)) === lower(message.metaHash) : null,
    unchecked: ['post-quantum co-signatures'],
  };
}

/** Optional free eth_call: ask the deployed contract the same question. */
export async function verifyOnchain(data, { fetcher = globalThis.fetch, rpcUrl = 'https://mainnet.base.org' } = {}) {
  const message = parseReport(data);
  if (!message || !rpcUrl.startsWith('https://')) return 'unavailable';
  const abi = [{ type: 'function', name: 'isValid', stateMutability: 'view', outputs: [{ type: 'bool' }],
    inputs: [{ name: 'r', type: 'tuple', components: REPORT }, { name: 'signature', type: 'bytes' }] }];
  try {
    const response = await fetcher(rpcUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [
        { to: VERIFIER, data: encodeFunctionData({ abi, functionName: 'isValid', args: [message, data.signature] }) },
        'latest',
      ] }),
    });
    const { result } = await response.json();
    return /^0x0{63}[01]$/.test(result) ? result.endsWith('1') : 'unavailable';
  } catch { return 'unavailable'; }
}
