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
