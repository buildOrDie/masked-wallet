// 2.32.46: Recover by transaction ID sorts a pasted batch into three groups so the result is legible:
// recovered (missing, now staged), already in your wallet (its NFT already shows), not found (no market data).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';

const T = (c) => c.repeat(64); // a 64-hex txid written from a single character
const SCRIPT = `5120${'ab'.repeat(32)}`;
const sold = (txid, assetId) => ({ txid, assetId, templateTxid: 'e'.repeat(64), consignment: Buffer.from('c').toString('base64'), media: [] });

function wallet({ have = [], soldByTxid = {}, throwOnStage = {} }) {
  const w = Object.create(LiteWallet.prototype);
  const staged = [];
  const own = (k, v) => Object.defineProperty(w, k, { value: v, writable: true, configurable: true });
  own('lib', { WasmWallet: { completePresignedConsignment: () => Uint8Array.from([1, 2, 3]) } });
  own('transport', 'transport');
  own('wallet', {
    listAssets: () => ({ uda: have.map((assetId) => ({ assetId })) }),
    addMediaFile: () => {},
    recoverWitnessPurchase: async (_online, txid) => { if (throwOnStage[txid]) throw new Error(throwOnStage[txid]); staged.push(txid); },
    refresh: async () => {},
  });
  Object.assign(w, {
    requireOnline: () => 'online',
    isNftAsset: async (assetId) => have.includes(assetId),
    esplora: async (path) => (path.endsWith('/hex')
      ? { text: async () => 'fullhex' }
      : { json: async () => ({ vout: [{}, {}, { scriptpubkey: SCRIPT }] }) }),
    save: async () => {},
  });
  const fetchFn = async (url) => { const txid = url.split('/').pop(); const s = soldByTxid[txid]; return s ? { ok: true, json: async () => s } : { ok: false }; };
  return { w, staged, fetchFn };
}

test('recover by txid sorts a batch into recovered, already-in-wallet, and not-found', async () => {
  const A = T('a'), B = T('b'), C = T('c');
  const { w, staged, fetchFn } = wallet({
    have: ['rgb:have'],                                  // B's NFT already shows in this wallet
    soldByTxid: { [A]: sold(A, 'rgb:new'), [B]: sold(B, 'rgb:have') }, // C has no market data
  });
  const res = await w.recoverPurchasesByTxids('https://market/sold', [A, B, C], { fetchFn });
  assert.deepEqual(res.recovered.map((r) => r.txid), [A], 'the missing one is recovered');
  assert.deepEqual(res.already.map((r) => r.txid), [B], 'the already-held one is reported, not failed');
  assert.deepEqual(res.failed.map((f) => f.txid), [C], 'the one with no market data is a real failure');
  assert.deepEqual(staged, [A], 'only the genuinely missing purchase is staged onto the engine');
});

test('an already-held purchase is never staged, even on its own', async () => {
  const B = T('b');
  const { w, staged, fetchFn } = wallet({ have: ['rgb:have'], soldByTxid: { [B]: sold(B, 'rgb:have') } });
  const res = await w.recoverPurchasesByTxids('https://market/sold', [B], { fetchFn });
  assert.equal(res.recovered.length, 0);
  assert.deepEqual(res.already.map((r) => r.txid), [B]);
  assert.equal(res.failed.length, 0);
  assert.deepEqual(staged, [], 'nothing handed to the engine for an NFT already in the wallet');
});

test('a valid ID for a purchase on another wallet\'s coin is "not yours", not a bad ID', async () => {
  const D = T('d');
  const { w, fetchFn } = wallet({
    soldByTxid: { [D]: sold(D, 'rgb:other') },
    throwOnStage: { [D]: "that output is not this wallet's: nothing to recover onto" }, // the engine's is_mine refusal
  });
  const res = await w.recoverPurchasesByTxids('https://market/sold', [D], { fetchFn });
  assert.equal(res.recovered.length, 0);
  assert.equal(res.already.length, 0);
  assert.deepEqual(res.notMine.map((n) => n.txid), [D], 'reported as another wallet\'s coin');
  assert.equal(res.failed.length, 0, 'not lumped into "couldn\'t be recovered: check the transaction ID"');
});

test('2.32.53: a bought output the sync never saw gets a full scan, then is recovered', async () => {
  const E = T('e');
  const { w, staged, fetchFn } = wallet({ soldByTxid: { [E]: sold(E, 'rgb:new') } });
  let scans = 0, first = true;
  const stage = w.wallet.recoverWitnessPurchase;
  w.wallet.recoverWitnessPurchase = async (...a) => { if (first) { first = false; throw new Error("that output isn't on-chain for this wallet yet: refresh, then try again"); } return stage(...a); };
  w.syncWallet = async ({ full }) => { if (full) scans++; };
  const res = await w.recoverPurchasesByTxids('https://market/sold', [E], { fetchFn });
  assert.equal(scans, 1, 'one full scan');
  assert.deepEqual(res.recovered.map((r) => r.txid), [E]);
  assert.equal(res.failed.length, 0);
  assert.deepEqual(staged, [E]);
});

test('2.32.53: still unseen after the full scan is a failure with its reason', async () => {
  const F = T('f');
  const { w, fetchFn } = wallet({ soldByTxid: { [F]: sold(F, 'rgb:new') }, throwOnStage: { [F]: "that output isn't on-chain for this wallet yet: refresh, then try again" } });
  let scans = 0; w.syncWallet = async () => { scans++; };
  const res = await w.recoverPurchasesByTxids('https://market/sold', [F], { fetchFn });
  assert.equal(scans, 1);
  assert.deepEqual(res.failed.map((f) => f.txid), [F]);
  assert.match(res.failed[0].error, /isn't on-chain/);
});

test('2.32.53: a market that misses one answer is asked again', async () => {
  const G = T('9');
  const { w, staged } = wallet({});
  let calls = 0;
  const fetchFn = async () => { calls++; return calls === 1 ? { ok: false } : { ok: true, json: async () => sold(G, 'rgb:new') }; };
  const res = await w.recoverPurchasesByTxids('https://market/sold', [G], { fetchFn });
  assert.equal(calls, 2);
  assert.deepEqual(res.recovered.map((r) => r.txid), [G]);
  assert.deepEqual(staged, [G]);
});

test('2.32.56: a recovered receive stays in the engine purchase list and is kept for the next open', async () => {
  const H = T('7');
  const { w, fetchFn } = wallet({ soldByTxid: { [H]: sold(H, 'rgb:new') } });
  let presigned = [];
  w.wallet.recoverWitnessPurchase = async () => 'rid-recovered';
  w.wallet.setPresignedReceives = (ids) => { presigned = ids; };
  const m = new Map(); const store = { get: (k) => m.get(k), set: (k, v) => m.set(k, v) };
  await w.recoverPurchasesByTxids('https://market/sold', [H], { fetchFn, store });
  assert.ok(presigned.includes('rid-recovered'), 'the engine matches its seal as a purchase');
  w.expectPurchases([...w.purchases, 'rid-other']); // another recovery sets the list again
  assert.ok(presigned.includes('rid-recovered'), 'still there after the list is set again');
  const e = m.get(`recovered:${H}`);
  assert.equal(e.role, 'buyer'); assert.equal(e.recipientId, 'rid-recovered'); // what the next open puts back in the list
});
