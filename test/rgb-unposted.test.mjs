// 2.32.37: Instant purchases whose transfer never reached the wallet (paid, on its output 2, invoice still waiting):
// found on the chain, completed from the market's sold listing, posted to the wallet's own invoice again.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as btc from '@scure/btc-signer';
import { hex } from '@scure/base';
import { sha256 } from '@noble/hashes/sha256';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';

const SCRIPT = `5120${'ab'.repeat(32)}`, OTHER = `5120${'cd'.repeat(32)}`;
const TXID = 'f'.repeat(64);
const PIC = Buffer.from('a picture').toString('base64');
const PIC_DIGEST = hex.encode(sha256(Buffer.from('a picture')));
const mapStore = () => { const m = new Map(); return { all: () => Object.fromEntries(m), get: (k) => m.get(k), set: (k, v) => m.set(k, v), m }; };

function wallet({ transfers, txs, sold = { txid: TXID, assetId: 'rgb:nft', templateTxid: 'e'.repeat(64), consignment: Buffer.from('listing').toString('base64'), media: [{ digest: PIC_DIGEST, data: PIC }] }, post = async () => {} }) {
  const w = Object.create(LiteWallet.prototype);
  const posted = [], asked = [];
  const own = (k, value) => Object.defineProperty(w, k, { value, writable: true, configurable: true });
  own('engineV1', true);
  own('wallet', { setPresignedReceives: (l) => { w.presigned = l; } });
  own('net', 'Mainnet');
  own('lib', { WasmWallet: { witnessSealScript: (inv) => (inv === 'inv-a' ? SCRIPT : OTHER), completePresignedConsignment: (c, tpl, full) => Uint8Array.from(Buffer.from(`done:${full}`)) } });
  Object.assign(w, {
    engineTransfers: () => transfers,
    esplora: async (path) => {
      asked.push(path);
      if (path.endsWith('/hex')) return { text: async () => 'fullhex' };
      return { json: async () => txs };
    },
    postOwnV1: async (e) => { posted.push(e); await post(e); },
    save: async () => {},
  });
  const fetchFn = async (url) => { asked.push(url); return sold ? { ok: true, json: async () => sold } : { ok: false }; };
  return { w, posted, asked, fetchFn };
}
const OLD = Math.floor((Date.now() - 3600_000) / 1000);
const recv = (recipientId, invoiceString, extra = {}) => ({ kind: 'ReceiveWitness', status: 'WaitingCounterparty', recipientId, invoiceString, createdAt: OLD, ...extra });
const addr = btc.Address(btc.NETWORK).encode(btc.OutScript.decode(hex.decode(SCRIPT)));

test('a purchase that never arrived is found by its seal, completed from the sold listing and posted to its invoice', async () => {
  const store = mapStore();
  const { w, posted, asked, fetchFn } = wallet({ transfers: [recv('rid-a', 'inv-a')], txs: [{ txid: TXID, status: { confirmed: true }, vout: [{}, {}, { scriptpubkey: SCRIPT }] }] });
  const got = await w.recoverUnpostedPurchases(store, 'https://market/sold', { fetchFn });
  assert.deepEqual(got, [{ txid: TXID, assetId: 'rgb:nft' }]);
  assert.ok(asked.includes(`/address/${addr}/txs`));
  assert.ok(asked.includes(`https://market/sold/${TXID}`));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].invoice, 'inv-a');
  assert.equal(Buffer.from(posted[0].completed, 'base64').toString(), 'done:fullhex', 'completed with the purchase TX');
  assert.deepEqual(w.presigned, ['rid-a'], 'matched as a purchase (no derived blinding)');
  const kept = store.get(`recovered:${TXID}`);
  assert.equal(kept.posted, true); assert.equal(kept.role, 'buyer'); assert.equal(kept.recipientId, 'rid-a');
  // done once: the next pass leaves it
  posted.length = 0;
  assert.deepEqual(await w.recoverUnpostedPurchases(store, 'https://market/sold', { fetchFn }), []);
  assert.equal(posted.length, 0);
});

test('left alone: a TX paying another output, no sold listing, a new invoice, a paid or failed one, an already-posted reply', async () => {
  // the seal paid at output 1, not the Instant output 2
  let t = wallet({ transfers: [recv('rid-a', 'inv-a')], txs: [{ txid: TXID, vout: [{}, { scriptpubkey: SCRIPT }] }] });
  assert.deepEqual(await t.w.recoverUnpostedPurchases(mapStore(), 'https://m', { fetchFn: t.fetchFn }), []);
  // the market has no sold listing for it (a P2P trade, another market)
  t = wallet({ transfers: [recv('rid-a', 'inv-a')], txs: [{ txid: TXID, vout: [{}, {}, { scriptpubkey: SCRIPT }] }], sold: null });
  assert.deepEqual(await t.w.recoverUnpostedPurchases(mapStore(), 'https://m', { fetchFn: t.fetchFn }), []);
  assert.equal(t.posted.length, 0);
  // a new invoice (minutes old), a settled or failed receive, a blinded one: not looked at
  t = wallet({ transfers: [recv('n', 'inv-a', { createdAt: Math.floor(Date.now() / 1000) }), recv('s', 'inv-a', { status: 'Settled' }), recv('f', 'inv-a', { status: 'Failed' }), recv('b', 'inv-a', { kind: 'ReceiveBlind' })], txs: [] });
  assert.deepEqual(await t.w.recoverUnpostedPurchases(mapStore(), 'https://m', { fetchFn: t.fetchFn }), []);
  assert.equal(t.asked.length, 0);
  // the server says it was posted already: the wallet only lost its record; kept as posted
  const store = mapStore();
  t = wallet({ transfers: [recv('rid-a', 'inv-a')], txs: [{ txid: TXID, vout: [{}, {}, { scriptpubkey: SCRIPT }] }], post: async () => { throw new Error('invoice already used'); } });
  assert.equal((await t.w.recoverUnpostedPurchases(store, 'https://m', { fetchFn: t.fetchFn })).length, 1);
  assert.equal(store.get(`recovered:${TXID}`).posted, true);
  // a listing whose files don't match their fingerprint: refused, nothing posted
  t = wallet({ transfers: [recv('rid-a', 'inv-a')], txs: [{ txid: TXID, vout: [{}, {}, { scriptpubkey: SCRIPT }] }], sold: { txid: TXID, assetId: 'x', templateTxid: 'e'.repeat(64), consignment: 'AA==', media: [{ digest: 'a'.repeat(64), data: PIC }] } });
  assert.deepEqual(await t.w.recoverUnpostedPurchases(mapStore(), 'https://m', { fetchFn: t.fetchFn }), []);
  assert.equal(t.posted.length, 0);
});
