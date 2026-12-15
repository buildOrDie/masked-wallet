// 2.32.51: a gift claim before this put its extra NFTs on plain bitcoin outputs, which the engine can never take in:
// such a claim stops being retried on every refresh (a day on); a new one, or one still young, keeps waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';
import { b64 } from '../src/rgb/bytes.mjs';

function lite() {
  const adopted = [];
  const w = {
    sync: async () => {},
    adoptUdaGenesis: (bytes) => {
      const id = Buffer.from(bytes).toString();
      if (id !== 'g1') throw new Error("the claim's output isn't in this wallet yet: try again after the next refresh");
      adopted.push(id); return {};
    },
  };
  const lw = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  lw.w = w; lw.requireOnline = () => ({}); lw.knowsTx = async () => true; lw.save = async () => {}; lw.keepMedia = async () => {};
  return { lw, adopted };
}
const entry = (o) => ({ role: 'buyer', mint: true, gift: true, txid: 'ab'.repeat(32), giftDone: true, posted: false,
  batch: [{ genesis: b64(Buffer.from('g1')), files: [] }, { genesis: b64(Buffer.from('g2')), files: [] }], ...o });

test('an old gift claim whose extra NFT sits on a plain output: given up after a day, the first NFT kept', async () => {
  const { lw, adopted } = lite();
  const store = new Map([['o1', entry({ at: Date.now() - 2 * 86400_000 })]]);
  assert.equal(await lw.instantPost('o1', store), true);
  const e = store.get('o1');
  assert.equal(e.posted, true); assert.equal(e.stranded, 1); assert.equal(e.adopted, 1); assert.deepEqual(adopted, ['g1']);
  assert.equal(await lw.instantPost('o1', store), false, 'not tried again');
});

test('a young claim, or one made since 2.32.51 (extras on the RGB side), keeps waiting for its output', async () => {
  for (const o of [{ at: Date.now() - 3600_000 }, { at: Date.now() - 2 * 86400_000, extrasColored: true }]) {
    const { lw } = lite();
    const store = new Map([['o1', entry(o)]]);
    assert.equal(await lw.instantPost('o1', store), false);
    assert.equal(store.get('o1').posted, false); assert.equal(store.get('o1').stranded, undefined);
  }
});
