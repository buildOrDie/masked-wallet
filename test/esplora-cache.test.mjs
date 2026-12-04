// 2.32.25: MASKED's block-data cache (scan.maskedwallet.com/esplora) goes first on Mainnet, and what never changes is
// kept in the wallet's memory and never asked twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const hit = [];
let cacheDown = false;
// stub before the pool loads: http.mjs captures fetch at import
globalThis.fetch = async (u) => {
  u = String(u); hit.push(u);
  if (u.startsWith('https://scan.maskedwallet.com/')) {
    if (cacheDown) return new Response('bad gateway', { status: 502 });
    if (/v1\/lightning/.test(u)) return new Response('Not served here.', { status: 404, headers: { 'x-not-served': '1' } });
    if (/tx\/0{64}$/.test(u)) return new Response('Transaction not found', { status: 404 });
  }
  return new Response(`body of ${u}`, { headers: { 'content-type': 'text/plain' } });
};
const { EsploraPool } = await import('../src/net/EsploraPool.mjs');
const { ESPLORA } = await import('../src/bitcoin/networks.mjs');
const H = (c) => c.repeat(64);
const pool = () => new EsploraPool({ net: () => 'main', store: { get: () => '' } });

test('Mainnet: the cache first, then mempool.space and blockstream.info', () => {
  assert.deepEqual(ESPLORA.main, ['https://scan.maskedwallet.com/esplora/api/', 'https://mempool.space/api/', 'https://blockstream.info/api/']);
});

test('block pages all go to the cache while it answers (not spread over the public servers)', async () => {
  const p = pool(); hit.length = 0;
  for (let i = 0; i < 6; i++) await p.request(`block-height/${800000 + i}`);
  assert.ok(hit.every((u) => u.startsWith('https://scan.maskedwallet.com/esplora/api/')), hit.join('\n'));
});

test('the cache down: the public servers answer, block pages spread again', async () => {
  const p = pool(); cacheDown = true; hit.length = 0;
  try {
    const r = await p.request('blocks/tip/height');
    assert.match(await r.text(), /mempool\.space/);
    for (let i = 0; i < 4; i++) await p.request(`block-height/${900000 + i}`);
    const pub = hit.slice(2);
    assert.ok(pub.some((u) => u.includes('mempool.space')) && pub.some((u) => u.includes('blockstream.info')), pub.join('\n'));
  } finally { cacheDown = false; }
});

test('a path the cache doesn\'t serve goes to the next server; a real 404 (unknown tx) is the answer', async () => {
  const p = pool(); hit.length = 0;
  const r = await p.request('v1/lightning/nodes');
  assert.equal(r.status, 200); assert.match(await r.text(), /mempool\.space/);
  const nf = await p.request(`tx/${H('0')}`);
  assert.equal(nf.status, 404, 'not found is an answer, not a reason to ask everyone');
});

test('what never changes is fetched once and kept in memory', async () => {
  const p = pool(); hit.length = 0;
  const path = `block/${H('a')}/txs/25`;
  const one = await (await p.request(path)).text();
  const two = await (await p.request(path)).text();
  assert.equal(one, two); assert.equal(hit.length, 1);
  await p.request(`tx/${H('b')}/hex`); await p.request(`tx/${H('b')}/hex`);
  assert.equal(hit.length, 2);
  // changing data is always asked
  await p.request('blocks/tip/height'); await p.request('blocks/tip/height');
  assert.equal(hit.length, 4);
  // a broadcast is never kept
  await p.request(`tx/${H('b')}/hex`, { method: 'POST', body: 'x' });
  assert.equal(hit.length, 5);
});
