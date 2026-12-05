// 2.32.26: a sweep (Move everything, freeing spare outputs) never spends an output the launchpad minted an NFT onto,
// even when this wallet lost the NFT's data (it sees the output as empty, and the sweep would destroy the NFT).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';
import { WalletRgb } from '../src/rgb/WalletRgb.mjs';

const T = 'ab'.repeat(32), U = 'cd'.repeat(32);
const utxo = (txid, vout, allocs = []) => ({ utxo: { outpoint: { txid, vout }, btcAmount: 330, colorable: true }, rgbAllocations: allocs });
function lite(unspents) {
  const lw = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  const calls = [];
  lw.w = {
    listUnspents: () => unspents,
    drainToBegin: async () => { calls.push('drain'); return 'psbt'; }, drainToEnd: async () => 'txid1',
    sendBtcBegin: async () => { calls.push('send'); return 'psbt'; }, sendBtcEnd: async () => 'txid2',
    spareUtxos: () => [], freeSpareUtxosBegin: async () => { calls.push('free'); return 'psbt'; }, emptyUtxos: () => '[]',
  };
  lw.requireOnline = () => ({}); lw.sign = (p) => p; lw.save = async () => {};
  return { lw, calls };
}

test('an NFT output the wallet sees as empty stops Move everything; one it knows, or a plain move, does not', async () => {
  // T:3 holds an NFT this wallet lost (no allocation known); T:4 holds one it knows; U:0 is plain
  const { lw, calls } = lite([utxo(T, 3), utxo(T, 4, [{ assetId: 'rgb:x', assignment: { NonFungible: 1 } }]), utxo(U, 0)]);
  assert.deepEqual(lw.burnRisk([`${T}:3`, `${T}:4`]), [`${T}:3`]);
  await assert.rejects(lw.sendBtcOut({ address: 'bc1p', all: true, feeRate: 1, protect: [`${T}:3`] }), /holds an NFT that this wallet.*destroy the NFT.*Recover missing NFTs/);
  assert.deepEqual(calls, [], 'nothing was built');
  // moving an amount only uses plain bitcoin: allowed
  assert.equal(await lw.sendBtcOut({ address: 'bc1p', sats: 1000, feeRate: 1, protect: [`${T}:3`] }), 'txid2');
  // nothing at risk: Move everything goes
  assert.equal(await lw.sendBtcOut({ address: 'bc1p', all: true, feeRate: 1, protect: [`${T}:4`] }), 'txid1');
  assert.deepEqual(calls, ['send', 'drain']);
});

test('freeing spare outputs stops the same way', async () => {
  const { lw, calls } = lite([utxo(T, 3), utxo(U, 0)]);
  lw.cancelUnpaidReceives = async () => 0;
  await assert.rejects(lw.freeSpare({ keep: 0, feeRate: 1, protect: [`${T}:3`, `${T}:4`] }), /one of your RGB outputs holds an NFT/);
  assert.deepEqual(calls, []);
});

test('the launchpad\'s list for this wallet\'s addresses; no answer stops the sweep', async () => {
  const r = Object.create(WalletRgb.prototype);
  const addrs = Array.from({ length: 31 }, (_, i) => `bc1p${String(i).padStart(58, 'q')}`);
  Object.defineProperty(r, 'profile', { value: { id: 'mainnet' } });
  r.myAddresses = () => addrs;
  const asked = [];
  const ok = async (url) => { asked.push(url); return new Response(JSON.stringify({ outputs: [`${T}:${asked.length + 2}`] })); };
  assert.deepEqual(await r.protectedOutputs({ fetchFn: ok }), [`${T}:3`, `${T}:4`]);
  assert.equal(asked.length, 2, '30 addresses per question');
  assert.match(asked[0], /^https:\/\/rgb\.maskedwallet\.com\/api\/claim-outputs\?address=bc1p/);
  await assert.rejects(r.protectedOutputs({ fetchFn: async () => new Response('down', { status: 502 }) }), /couldn't check with the launchpad.*stopped before moving anything/);
  await assert.rejects(r.protectedOutputs({ fetchFn: async () => { throw new Error('offline'); } }), /couldn't check/);
  // no launchpad (Utexo Signet): nothing to protect
  const u = Object.create(WalletRgb.prototype); Object.defineProperty(u, 'profile', { value: { id: 'utexo' } }); u.myAddresses = () => addrs;
  assert.deepEqual(await u.protectedOutputs({ fetchFn: ok }), []);
});

test('seal journal (M-01): an asset output this browser saw stays protected after the engine forgets it, until spent', async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const list = [utxo(T, 3, [{ assetId: 'rgb:x', assignment: { NonFungible: 1 } }]), utxo(U, 0)];
  const { lw, calls } = lite(list);
  lw.journalSeals(); // a save: T:3 holds an asset
  // the engine loses its data (an older backup loaded): T:3 now looks empty, and the launchpad doesn't know it
  list[0] = utxo(T, 3);
  await assert.rejects(lw.sendBtcOut({ address: 'bc1p', all: true, feeRate: 1, protect: [] }), /holds an NFT/);
  assert.deepEqual(calls, []);
  // a purchase's output is in the journal from the moment it's checked
  lw.journalAdd(`${'ef'.repeat(32)}:2`);
  assert.ok(lw.journal().has(`${'ef'.repeat(32)}:2`));
  // spent for real (no longer unspent, and not a new entry): dropped, and the sweep goes
  list.splice(0, 1);
  const m = lw.journalMap(); m[`${T}:3`] = Date.now() - 4 * 86400_000; lw.journalWrite(m);
  lw.journalSeals();
  assert.equal(lw.journal().has(`${T}:3`), false);
  assert.equal(await lw.sendBtcOut({ address: 'bc1p', all: true, feeRate: 1, protect: [] }), 'txid1');
});

test('outputs that can\'t be listed (M-01): nothing is swept', async () => {
  const { lw, calls } = lite([]);
  lw.w.listUnspents = () => { throw new Error('engine busy'); };
  await assert.rejects(lw.sendBtcOut({ address: 'bc1p', all: true, feeRate: 1, protect: [`${T}:3`] }), /couldn't list this wallet's RGB outputs/);
  assert.deepEqual(calls, []);
});
