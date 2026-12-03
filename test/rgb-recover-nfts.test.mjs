// 2.32.19: NFTs a wallet lost (another copy of it loaded over its state) are added back from backups that still have
// them: read, never loaded; only NFTs it doesn't have, on outputs that are its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';
import { SignetWallet } from '../src/rgb/SignetWallet.mjs';
import { encryptRgb } from '../src/rgb/backup.mjs';
import { b64 } from '../src/rgb/bytes.mjs';

const N = (id, name, txid = 'aa'.repeat(32), vout = 3) => ({ assetId: id, name, txid, vout, consignment: Buffer.from(`genesis of ${id}`).toString('hex') });

/** A LiteWallet on a fake engine: `backups` maps a backup's first byte to what it holds; `known` the outputs synced. */
function lite({ backups, have = [], known = () => true }) {
  const adopted = [], syncs = [];
  const w = {
    listAssets: () => ({ uda: [...have, ...adopted].map((assetId) => ({ assetId })) }),
    adoptUdaGenesis: (bytes, media) => {
      const id = Buffer.from(bytes).toString().replace('genesis of ', '');
      if (!known(id, syncs.length)) throw new Error("the claim's output isn't in this wallet yet: try again after the next refresh");
      if (id === 'bad') throw new Error('the NFT\'s contract is not valid');
      adopted.push(id);
      return { assetId: id, media: media.length };
    },
  };
  const lib = { WasmWallet: { udaGenesesInBackup: (bytes, pw) => { if (pw !== 'pw') throw new Error('wrong password'); return backups[bytes[0]]; } } };
  const lw = new LiteWallet(lib, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  lw.w = w; lw.syncWallet = async (o = {}) => { syncs.push(o.full ? 'full' : 'light'); }; lw.save = async () => { lw.saved = (lw.saved || 0) + 1; };
  return { lw, adopted, syncs };
}

test('recoverUdaFrom: only NFTs the wallet lacks are added, with their files; nothing when all are there', async () => {
  const { lw, adopted } = lite({ backups: { 1: { nfts: [N('a', '#1'), N('b', '#2'), N('c', '#3')], media: [['d1', b64(new Uint8Array([7]))]] } }, have: ['a'] });
  const r = await lw.recoverUdaFrom(new Uint8Array([1]), 'pw');
  assert.equal(r.found, 3);
  assert.deepEqual(r.added.map((x) => x.assetId), ['b', 'c']); assert.deepEqual(adopted, ['b', 'c']);
  assert.equal(lw.saved, 1);
  const again = await lw.recoverUdaFrom(new Uint8Array([1]), 'pw');
  assert.equal(again.added.length, 0); assert.equal(lw.saved, 1, 'nothing new: not saved again');
  await assert.rejects(lw.recoverUdaFrom(new Uint8Array([1]), 'nope'), /wrong password/);
});

test('recoverUdaFrom: an output this wallet never saw is found by a full scan; one it never sees waits', async () => {
  // b shows up after the full scan; z is another wallet's
  const { lw, adopted, syncs } = lite({ backups: { 1: { nfts: [N('b', '#2'), N('z', '#9')], media: [] } }, known: (id, n) => (id === 'b' ? n >= 2 : id !== 'z') });
  const r = await lw.recoverUdaFrom(new Uint8Array([1]), 'pw');
  assert.deepEqual(syncs, ['light', 'full']);
  assert.deepEqual(adopted, ['b']); assert.deepEqual(r.waiting.map((x) => x.assetId), ['z']);
});

test('recoverUdaFrom: an engine without it says to update; a broken contract doesn\'t stop the others', async () => {
  const lw = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  lw.w = { adoptUdaGenesis() {} };
  assert.equal(lw.canRecoverNfts, false);
  await assert.rejects(lw.recoverUdaFrom(new Uint8Array([1]), 'pw'), /update MASKED/);
  const { lw: l2, adopted } = lite({ backups: { 1: { nfts: [N('bad', '#0'), N('b', '#2')], media: [] } } });
  const r = await l2.recoverUdaFrom(new Uint8Array([1]), 'pw');
  assert.deepEqual(adopted, ['b'], 'the others still come back');
  assert.equal(r.broken.length, 1); assert.match(r.broken[0].error, /not valid/);
});

test('recoverNfts: every backup is read (never loaded), NFTs gathered across them; unreadable ones counted', async () => {
  const pw = 'a wallet key long enough', net = 'utexo';
  const env = (byte) => encryptRgb({ mnemonic: 'm', rgbBackup: b64(new Uint8Array([byte])) }, pw, net);
  const service = new SignetWallet({ loadSdk: async () => ({}), storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  service.password = pw; service.mnemonic = 'm';
  const seen = [];
  service.wallet = { async recoverUdaFrom(bytes, p) {
    assert.equal(p, pw); seen.push(bytes[0]);
    return { 1: { added: [{ assetId: 'a', name: '#1' }], waiting: [{ assetId: 'z', name: '#9' }] }, 2: { added: [{ assetId: 'b', name: '#2' }, { assetId: 'z', name: '#9' }], waiting: [] } }[bytes[0]];
  } };
  const steps = [];
  const r = await service.recoverNfts([await env(1), async () => env(2), async () => null, { format: 'junk' }], (i, n) => steps.push(`${i}/${n}`));
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(r.added.map((x) => x.assetId).sort(), ['a', 'b', 'z']);
  assert.equal(r.waiting.length, 0, 'found later: not waiting any more');
  assert.equal(r.read, 2); assert.equal(r.failed, 1);
  assert.deepEqual(steps, ['1/4', '2/4', '3/4', '4/4']);
});

test('recoverUdaFromContracts: the launchpad\'s kept contracts, taken in when missing, their files with them', async () => {
  const adopted = [];
  const lw = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  lw.w = { listAssets: () => ({ uda: [{ assetId: 'have' }] }), adoptUdaGenesis: (bytes, media) => { adopted.push([Buffer.from(bytes).toString(), media.length]); return {}; } };
  lw.syncWallet = async () => {}; lw.save = async () => {};
  const r = await lw.recoverUdaFromContracts([
    { assetId: 'have', name: '#1', genesis: b64(Buffer.from('g1')), files: [] },
    { assetId: 'new', name: '#2', genesis: b64(Buffer.from('g2')), files: [b64(Buffer.from('pic')), b64(Buffer.from('meta'))] },
    { assetId: 'junk' },
  ]);
  assert.deepEqual(r.added.map((x) => x.assetId), ['new']);
  assert.deepEqual(adopted, [['g2', 2]]);
});

test('WalletRgb: the launchpad is asked for this phrase\'s addresses (its accounts and the first ten), on Mainnet', async () => {
  const { WalletRgb, LAUNCHPADS } = await import('../src/rgb/WalletRgb.mjs');
  const { Keyring } = await import('../src/wallet/Keyring.mjs');
  const keys = Keyring.fromMnemonic('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', '', 'main', 0);
  const r = Object.create(WalletRgb.prototype);
  r.app = { state: { net: 'main' }, account: { keys }, accounts: { list: () => [{ i: 0 }, { i: 14 }] }, render() {} };
  const given = [];
  r.service = { recoverFromLaunchpad: async (nfts) => { given.push(...nfts); return { added: nfts.map((n) => ({ assetId: n.assetId, name: n.name })), waiting: [] }; } };
  const addrs = r.myAddresses();
  assert.equal(addrs.length, 11, 'accounts 1 to 10, and account 15');
  assert.ok(addrs.every((a) => /^bc1p/.test(a)));
  assert.equal(addrs[0], keys.funding('main').address);
  let url = '';
  const out = await r.recoverFromLaunchpad({ fetchFn: async (u) => { url = u; return { ok: true, json: async () => ({ nfts: [{ assetId: 'a1', name: 'SecretWiz #3856', genesis: 'Zw==', files: [] }] }) }; } });
  assert.ok(url.startsWith(`${LAUNCHPADS.mainnet}/api/nft-geneses?address=bc1p`));
  assert.equal(url.split('address=').length - 1, 11);
  assert.deepEqual(out.added.map((a) => a.name), ['SecretWiz #3856']); assert.equal(given.length, 1);
  // a network without a launchpad: not asked
  r.app.state.net = 'testnet';
  assert.equal(await r.recoverFromLaunchpad({ fetchFn: async () => { throw new Error('asked'); } }), null);
});
