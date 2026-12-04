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

test('split: no spare output, or a launchpad NFT this wallet can\'t see: stopped, nothing built', async () => {
  const { lw, calls } = lite({ spare: [] });
  await assert.rejects(lw.splitCoins({ parts: 3 }), /needs one spare RGB output/);
  const T = 'dd'.repeat(32);
  const { lw: l2, calls: c2 } = lite({ unspents: [{ utxo: { outpoint: { txid: T, vout: 3 } }, rgbAllocations: [] }] });
  await assert.rejects(l2.splitCoins({ parts: 3, protect: [`${T}:3`] }), /would destroy the NFT/);
  assert.deepEqual([...calls, ...c2], []);
});
