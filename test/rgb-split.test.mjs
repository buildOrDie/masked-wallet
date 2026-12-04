// 2.32.27: the RGB balance split into several coins, so a batch of NFTs can be bought in one go.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';

function lite({ spare = ['aa'.repeat(32) + ':1', 'bb'.repeat(32) + ':1', 'cc'.repeat(32) + ':1'], unspents = [] } = {}) {
  const lw = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  const calls = [];
  lw.w = {
    listUnspents: () => unspents, spareUtxos: () => spare, emptyUtxos: () => '[]',
    freeSpareUtxosBegin: async (online, keep, parts, rate) => { calls.push({ keep, parts, rate: Number(rate) }); return 'psbt'; },
    drainToEnd: async () => 'tx1',
  };
  lw.requireOnline = () => ({}); lw.sign = (p) => p; lw.save = async () => { calls.push('saved'); };
  return { lw, calls };
}

test('split: frees exactly one spare output and splits the bitcoin into N coins', async () => {
  const { lw, calls } = lite();
  assert.deepEqual(await lw.splitCoins({ parts: 4, feeRate: 3 }), { txid: 'tx1', parts: 4 });
  assert.deepEqual(calls, [{ keep: 2, parts: 4, rate: 3 }, 'saved'], 'keeps 2 of the 3 spare outputs');
  // parts kept between 2 and 8
  const { lw: l2, calls: c2 } = lite();
  await l2.splitCoins({ parts: 50 }); await l2.splitCoins({ parts: 1 });
  assert.deepEqual(c2.filter((x) => x.parts).map((x) => x.parts), [8, 2]);
});

test('split: no spare output: two are made first (one transaction), the split itself comes after a block', async () => {
  const { lw, calls } = lite({ spare: [] });
  const made = [];
  lw.w.createUtxosBegin = async (online, upTo, n, size, rate) => { made.push({ upTo, n, rate: Number(rate) }); return 'p0'; };
  lw.w.createUtxosEnd = async () => 2;
  assert.deepEqual(await lw.splitCoins({ parts: 3, feeRate: 4 }), { txid: '', parts: 0, prepared: 2 });
  assert.deepEqual(made, [{ upTo: false, n: 2, rate: 4 }]);
  assert.equal(calls.filter((x) => x.parts).length, 0, 'no split yet');
});

test('split: a launchpad NFT this wallet can\'t see: stopped, nothing built', async () => {
  const calls = [];
  const T = 'dd'.repeat(32);
  const { lw: l2, calls: c2 } = lite({ unspents: [{ utxo: { outpoint: { txid: T, vout: 3 } }, rgbAllocations: [] }] });
  await assert.rejects(l2.splitCoins({ parts: 3, protect: [`${T}:3`] }), /would destroy the NFT/);
  assert.deepEqual([...calls, ...c2], []);
});

test('buying several: the screen says before buying how many the RGB balance pays for right now', async () => {
  const { readyFor } = await import('../src/dapp/ApprovalController.mjs');
  const r = (settled, pending = 0) => ({ freeBtc: () => ({ settled, pending }) });
  const prices = [14300, 14334, 14346, 14361];
  // ~16,600 ready, ~293,700 pending (today's case): 1 of 4 now
  const a = readyFor(r(16630, 293690), prices, 1200);
  assert.equal(a.k, 1); assert.equal(a.n, 4); assert.equal(a.pending, 293690);
  assert.equal(a.missing, prices.reduce((t, p) => t + p + 1200, 0) - 16630 + 1000);
  // enough for all: nothing to say
  assert.equal(readyFor(r(100000), prices, 1200), null);
  // none
  assert.equal(readyFor(r(5000), prices, 1200).k, 0);
  // a combined purchase (tokens): not judged here
  assert.equal(readyFor(r(0), prices, 0), null);
});
