// 2.32.31: loading another copy's RGB backup never hides NFTs this browser holds without saying so first.
// (A buyer's purchases, made in one copy, disappeared when he loaded the other copy's "newer" backup.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { WalletRgb } from '../src/rgb/WalletRgb.mjs';
import { RgbSettings } from '../src/ui/views/RgbViews.mjs';

const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() }; };
const nft = (id, name) => ({ assetId: id, name, balance: { settled: 1, future: 1 } });

function wallet({ inBackup }) {
  globalThis.localStorage = mem();
  const r = Object.create(WalletRgb.prototype);
  const did = [];
  const toasts = [];
  for (const [k, v] of Object.entries({
    available: true, isMain: false, profile: { id: 'mainnet', vaultKey: 'masked.rgb.mainnet.v1' }, cloud: { error: '', conflict: 5, saving: false, last: 0 },
    app: { render() {}, toast: (t) => toasts.push(t), state: { f: {} } },
    data: { groups: { uda: [nft('rgb:a', 'SecretWiz #485'), nft('rgb:b', 'SecretWiz #1842'), { assetId: 'rgb:sold', name: 'gone', balance: { settled: 0, future: 0 } }] } },
    service: { nftIdsIn: async () => inBackup, backupSaved() {} },
  })) Object.defineProperty(r, k, { value: v, writable: true });
  r.cloudFind = async () => ({ version: 9, backup: { v: 1 } });
  r.close = async () => { did.push('close'); };
  r.open = async () => { did.push('open'); };
  r.walletKey = async () => 'k';
  r.cloudMark = () => {};
  r.keepReplacedNfts = async () => '';
  r.cloudSave = async () => { did.push('save'); return true; };
  return { r, did, toasts };
}

test('load guard: a newer backup without some of this browser\'s NFTs is not loaded; the screen names them', async () => {
  const { r, did } = wallet({ inBackup: ['rgb:a', 'rgb:other'] });
  await r.action('cloudLoad');
  assert.deepEqual(did, [], 'nothing closed, nothing replaced');
  assert.deepEqual(r.loadLoses.list.map((a) => a.name), ['SecretWiz #1842']);
  const html = RgbSettings.loadLoses(r);
  assert.match(html, /doesn't have 1 of your NFTs/); assert.match(html, /SecretWiz #1842/);
  assert.match(html, /data-rgb="cloudReplace"/); assert.match(html, /data-rgb="cloudLoad" data-rgb-arg="anyway"/);
  // keep this browser's: it becomes the backup
  await r.action('cloudReplace');
  assert.equal(r.loadLoses, null); assert.deepEqual(did, ['save']);
});

test('load guard: "Load anyway" loads; a backup with every NFT loads at once; an engine that can\'t tell loads as before', async () => {
  const a = wallet({ inBackup: ['rgb:a'] });
  await a.r.action('cloudLoad', 'anyway');
  assert.deepEqual(a.did, ['close', 'open']);
  const b = wallet({ inBackup: ['rgb:a', 'rgb:b'] });
  await b.r.action('cloudLoad');
  assert.deepEqual(b.did, ['close', 'open']); assert.equal(b.r.loadLoses, null);
  const c = wallet({ inBackup: null });
  await c.r.action('cloudLoad');
  assert.deepEqual(c.did, [], 'M-03: a backup that can\'t be inspected is not loaded without asking');
  assert.equal(c.r.loadLoses.unknown, true);
  assert.match(RgbSettings.loadLoses(c.r), /couldn't check that backup/);
  await c.r.action('cloudLoad', 'anyway');
  assert.deepEqual(c.did, ['close', 'open']);
});

test('load guard (M-03): fungible tokens can\'t be checked, so a load says so and asks', async () => {
  const t = wallet({ inBackup: ['rgb:a', 'rgb:b'] });
  t.r.data.groups.nia = [{ assetId: 'rgb:tok', ticker: 'SWIZ', balance: { settled: 100, future: 100 } }];
  await t.r.action('cloudLoad');
  assert.deepEqual(t.did, []);
  assert.deepEqual(t.r.loadLoses.tokens.map((a) => a.name), ['SWIZ']);
  assert.match(RgbSettings.loadLoses(t.r), /can't check token balances/);
  // nothing held: nothing to ask
  const e = wallet({ inBackup: null });
  e.r.data.groups.uda = [];
  await e.r.action('cloudLoad');
  assert.deepEqual(e.did, ['close', 'open']);
});

test('udaIdsIn: the NFTs a backup knows, read only; an engine without it: null', async () => {
  const { LiteWallet } = await import('../src/rgb/LiteWallet.mjs');
  const lib = { WasmWallet: { udaGenesesInBackup: () => ({ nfts: [{ assetId: 'rgb:a' }, { assetId: 'rgb:b' }], media: [] }) } };
  const lw = new LiteWallet(lib, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  lw.w = { adoptUdaGenesis() {} };
  assert.deepEqual(lw.udaIdsIn(new Uint8Array(1), 'pw'), ['rgb:a', 'rgb:b']);
  const old = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  old.w = {};
  assert.equal(old.udaIdsIn(new Uint8Array(1), 'pw'), null);
});

test('cloud light and one-choice conflict (2.32.34): the light says the state; the conflict box recommends one button', async () => {
  const { r } = wallet({ inBackup: ['rgb:a'] });
  Object.defineProperty(r, 'cloudAt', { value: 1, writable: true }); r.cloud = { ...r.cloud, conflict: 0, error: '' };
  assert.equal(r.cloudStatus().tone, 'ok');
  r.cloud = { ...r.cloud, conflict: 7, error: 'newer' };
  assert.equal(r.cloudStatus().tone, 'warn');
  Object.defineProperty(r, 'cloudOn', { value: false, writable: true, configurable: true }); assert.equal(r.cloudStatus().tone, 'off'); r.cloudOn = true;
  // the other copy lacks SecretWiz #1842: keep this browser's, first
  r.cloudFind = async () => ({ version: 7, backup: {} });
  await r.adviseConflict();
  assert.equal(r.advice.pick, 'keep');
  let html = RgbSettings.conflict(r);
  assert.match(html, /Recommended: keep this browser's RGB/); assert.match(html, /SecretWiz #1842/);
  assert.ok(html.indexOf('cloudReplace') < html.indexOf('cloudLoad'), 'keep comes first');
  assert.match(html, /btn primary wide" data-rgb="cloudReplace"/);
  // it has them all: load it, first
  r.service.nftIdsIn = async () => ['rgb:a', 'rgb:b'];
  r.cloud = { ...r.cloud, conflict: 8 };
  await r.adviseConflict();
  html = RgbSettings.conflict(r);
  assert.equal(r.advice.pick, 'load'); assert.match(html, /Recommended: load the newer backup/);
  assert.ok(html.indexOf('cloudLoad') < html.indexOf('cloudReplace'));
});
