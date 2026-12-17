// 2.32.54: purchases a wallet lost every record of are found on chain (bare 330-sat outputs at output 2) and recovered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';

const T = (c) => c.repeat(64);
const SCRIPT = `5120${'ab'.repeat(32)}`;
const u = (txid, vout, sats, allocs = []) => ({ utxo: { outpoint: { txid, vout }, btcAmount: String(sats) }, rgbAllocations: allocs });
const memStore = () => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), m }; };

function wallet(unspents, soldByTxid) {
  const w = Object.create(LiteWallet.prototype);
  const staged = []; let scans = 0;
  const own = (k, v) => Object.defineProperty(w, k, { value: v, writable: true, configurable: true });
  own('lib', { WasmWallet: { completePresignedConsignment: () => Uint8Array.from([1]) } });
  own('transport', 'transport');
  own('wallet', {
    listUnspents: () => unspents, listAssets: () => ({ uda: [] }), addMediaFile: () => {},
    recoverWitnessPurchase: async (_o, txid) => { staged.push(txid); }, refresh: async () => {},
  });
  Object.assign(w, {
    requireOnline: () => 'online', isNftAsset: async () => false, save: async () => {},
    syncWallet: async ({ full }) => { if (full) scans++; },
    esplora: async (path) => (path.endsWith('/hex') ? { text: async () => 'hex' } : { json: async () => ({ vout: [{}, {}, { scriptpubkey: SCRIPT }] }) }),
  });
  let asks = 0;
  const fetchFn = async (url) => { asks++; const t = url.split('/').pop(); const s = soldByTxid[t]; return s ? { ok: true, json: async () => s } : { ok: false }; };
  return { w, staged, fetchFn, scans: () => scans, asks: () => asks };
}
const sold = (txid) => ({ txid, assetId: 'rgb:x', templateTxid: 'e'.repeat(64), consignment: Buffer.from('c').toString('base64'), media: [] });

test('a bare 330-sat output at output 2 is asked about and recovered; held or other outputs are left alone', async () => {
  const A = T('a'), B = T('b'), C = T('c'), D = T('d');
  const { w, staged, fetchFn, scans, asks } = wallet([
    u(A, 2, 330),                     // lost purchase
    u(B, 2, 330, [{ assetId: 'rgb:held' }]), // already holds its NFT
    u(C, 1, 330),                     // not the Instant seal output
    u(D, 2, 5000),                    // a plain coin
  ], { [A]: sold(A) });
  const store = memStore();
  const got = await w.recoverLostPurchases(store, 'https://market/sold', { fetchFn, now: 1e12 });
  assert.deepEqual(got.map((g) => g.txid), [A]);
  assert.deepEqual(staged, [A]);
  assert.equal(scans(), 1, 'one full scan first');
  assert.equal(asks(), 1, 'only the candidate is asked about');
});

test('asked once a day, full scan once a day', async () => {
  const E = T('e');
  const { w, fetchFn, scans, asks } = wallet([u(E, 2, 330)], {}); // not a market purchase: 404
  const store = memStore();
  await w.recoverLostPurchases(store, 'https://market/sold', { fetchFn, now: 1e12 });
  await w.recoverLostPurchases(store, 'https://market/sold', { fetchFn, now: 1e12 + 60_000 });
  assert.equal(asks(), 1, 'no second ask within a day, and no retries in the background');
  assert.equal(scans(), 1);
  await w.recoverLostPurchases(store, 'https://market/sold', { fetchFn, now: 1e12 + 86_400_001 });
  assert.equal(asks(), 2);
  assert.equal(scans(), 2);
});
