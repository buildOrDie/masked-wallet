// 2.32.23: the contract vault. Every NFT contract a wallet mints (and the ones it already holds) is saved on its own,
// encrypted, in an add-only store next to the cloud backups, before a claim goes out. A later state of the wallet
// (another browser, an older backup loaded) can't make one disappear, and Recover missing NFTs reads them back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { RgbCloud, cloudKeys, sealContract, openContract } from '../src/rgb/cloud.mjs';
import { WalletRgb } from '../src/rgb/WalletRgb.mjs';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';
import { keepMinted } from '../src/dapp/ApprovalController.mjs';
import { b64, unb64 } from '../src/rgb/bytes.mjs';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() }; };

/** An add-only vault like the server's: the name of each upload is the SHA-256 of iv + data. */
function fakeVault({ down = () => false } = {}) {
  const store = new Map(); // id -> Map(key -> body)
  const fetchFn = async (url, init = {}) => {
    if (down()) throw new Error('offline');
    const m = /\/contracts\/([0-9a-f]{64})(?:\/([0-9a-f]{64}))?$/.exec(url);
    const reply = (status, json) => ({ status, json: async () => json });
    if (!m) return reply(404, {});
    const [, id, key] = m;
    const mine = store.get(id) || new Map();
    if (init.method === 'PUT') {
      const b = JSON.parse(init.body);
      const k = bytesToHex(sha256(new Uint8Array([...unb64(b.iv), ...unb64(b.data)])));
      if (mine.has(k)) return reply(200, { ok: true, key: k, existed: true });
      mine.set(k, b); store.set(id, mine);
      return reply(201, { ok: true, key: k });
    }
    if (key) return mine.has(key) ? reply(200, mine.get(key)) : reply(404, {});
    return reply(200, { items: [...mine.keys()].map((k) => ({ key: k, at: 1, bytes: 1 })) });
  };
  return { store, api: new RgbCloud({ fetchFn, base: 'https://vault.test/v1/backup/' }) };
}

/** A WalletRgb with only what the vault uses. */
async function walletRgb({ api, cloudOn = true, service = {} }) {
  globalThis.localStorage = mem();
  const keys = await cloudKeys({ words: WORDS }, 'mainnet');
  const r = Object.create(WalletRgb.prototype);
  for (const [k, v] of Object.entries({ profile: { id: 'mainnet', vaultKey: 'masked.rgb.mainnet.v1' }, cloudApi: api, service, app: { render() {} }, cloudOn })) Object.defineProperty(r, k, { value: v, writable: true });
  r.cloudKeysNow = async () => keys;
  return { r, keys };
}
const NFT = (id, n) => ({ kind: 'uda-genesis', assetId: id, name: `SecretWiz #${n}`, txid: 'ab'.repeat(32), vout: 3, genesis: b64(new TextEncoder().encode(`genesis of ${id}`)), files: [b64(new Uint8Array([n]))] });

test('vault: a contract is sealed for this wallet only, and a changed one is refused', async () => {
  const keys = await cloudKeys({ words: WORDS }, 'mainnet');
  const other = await cloudKeys({ words: WORDS, passphrase: 'x' }, 'mainnet');
  const s = await sealContract(keys, NFT('rgb:a', 1));
  assert.match(s.key, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(s).includes('genesis of'), false, 'nothing readable leaves the browser');
  assert.deepEqual((await openContract(keys, s)).assetId, 'rgb:a');
  await assert.rejects(openContract(other, s), /does not match this wallet/);
  const changed = { ...s, data: b64(unb64(s.data).map((x, i) => (i === 0 ? x ^ 1 : x))) };
  await assert.rejects(openContract(keys, changed), /does not match/);
  // signet keeps its own vault
  assert.notEqual((await cloudKeys({ words: WORDS }, 'public')).id, keys.id);
});

test('vault: a minted claim\'s NFTs are saved before it is sent; not saved, the claim stops and nothing goes out', async () => {
  const v = fakeVault();
  const { r, keys } = await walletRgb({ api: v.api });
  const steps = [];
  const out = { txid: 'ab'.repeat(32), mint: { tx: '00' }, contracts: [NFT('rgb:a', 1), NFT('rgb:b', 2)] };
  await keepMinted(r, out, (t) => steps.push(t));
  assert.equal(out.contracts, undefined, 'the contracts never go to the site');
  assert.deepEqual(steps, ['Backing up your 2 NFTs…']);
  assert.equal(v.store.get(keys.id).size, 2);
  assert.deepEqual([...r.vaulted()].sort(), ['rgb:a', 'rgb:b']);
  // the same again (a retried claim): stored once
  await keepMinted(r, { contracts: [NFT('rgb:a', 1)] });
  assert.equal(v.store.get(keys.id).size, 3, 'a new upload of the same NFT is a new record (never a replacement)');
  // the server can't be reached: the claim is stopped with a clear message
  let down = true;
  const v2 = fakeVault({ down: () => down });
  const { r: r2 } = await walletRgb({ api: v2.api });
  await assert.rejects(keepMinted(r2, { contracts: [NFT('rgb:c', 3)] }), /couldn't be backed up.*claim wasn't sent\. Nothing was paid/);
  down = false;
  await keepMinted(r2, { contracts: [NFT('rgb:c', 3)] });
  // cloud backup switched off (the person's choice): nothing sent, the claim goes on
  const v3 = fakeVault();
  const { r: r3 } = await walletRgb({ api: v3.api, cloudOn: false });
  await keepMinted(r3, { contracts: [NFT('rgb:d', 4)] });
  assert.equal(v3.store.size, 0);
  // not a mint: nothing to do
  await keepMinted(r, { txid: 'x' });
});

test('vault: Recover missing NFTs reads every contract back, packs included, each NFT once', async () => {
  const v = fakeVault();
  const taken = [];
  const { r } = await walletRgb({ api: v.api, service: { recoverFromVault: async (nfts) => { taken.push(...nfts); return { added: nfts.filter((n) => n.assetId !== 'rgb:z').map((n) => ({ assetId: n.assetId, name: n.name })), waiting: [{ assetId: 'rgb:z', name: '' }] }; } } });
  await r.keepContracts([NFT('rgb:a', 1)]);
  await r.keepContracts([{ kind: 'uda-pack', nfts: [{ ...NFT('rgb:b', 2), files: undefined }, { ...NFT('rgb:a', 1), files: undefined }, { ...NFT('rgb:z', 9), files: undefined }], files: ['AQ==', 'Ag=='] }]);
  const out = await r.recoverFromVault();
  assert.equal(out.found, 3);
  assert.deepEqual(taken.map((n) => n.assetId), ['rgb:a', 'rgb:b', 'rgb:z']);
  assert.deepEqual(taken[1].files, ['AQ==', 'Ag=='], 'a pack\'s pictures go with its first NFT');
  assert.deepEqual(out.waiting.map((x) => x.assetId), ['rgb:z']);
  // a record that isn't this wallet's (or is damaged) is skipped
  v.store.get((await r.cloudKeysNow()).id).set('ff'.repeat(32), { v: 1, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAA', sig: '00'.repeat(64) });
  assert.equal((await r.recoverFromVault()).found, 3);
});

test('vault: NFTs the wallet already holds are added once (once an hour), in packs', async () => {
  const v = fakeVault();
  let asked = 0;
  const nfts = [NFT('rgb:a', 1), NFT('rgb:b', 2)].map(({ files, ...n }) => n);
  const { r, keys } = await walletRgb({ api: v.api, service: { ownUdaContracts: async () => { asked++; return { nfts, files: ['AQ=='] }; } } });
  assert.equal(await r.vaultOwnNfts(), 2);
  assert.equal(v.store.get(keys.id).size, 1, 'one pack');
  assert.equal(await r.vaultOwnNfts(), 0, 'within the hour: not asked again');
  assert.equal(asked, 1);
  assert.equal(await r.vaultOwnNfts({ force: true }), 0, 'already in the vault: nothing uploaded');
  nfts.push({ ...NFT('rgb:c', 3), files: undefined });
  assert.equal(await r.vaultOwnNfts({ force: true }), 1);
  const packs = await Promise.all([...v.store.get(keys.id).values()].map((b) => openContract(keys, b)));
  assert.deepEqual(packs.flatMap((p) => p.nfts.map((n) => n.assetId)).sort(), ['rgb:a', 'rgb:b', 'rgb:c']);
});

test('ownUdaContracts: the NFTs read out of the wallet\'s own state, with their files', () => {
  const lib = { WasmWallet: { udaGenesesInBackup: (bytes, pw) => { assert.equal(new TextDecoder().decode(bytes), `backup:${pw}`); return { nfts: [{ assetId: 'rgb:a', name: '#1', txid: 'ab'.repeat(32), vout: 3, consignment: '6869' }], media: [['d', 'AQ==']] }; } } };
  const lw = new LiteWallet(lib, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  lw.w = { adoptUdaGenesis() {}, backup: (pw) => new TextEncoder().encode(`backup:${pw}`) };
  const r = lw.ownUdaContracts();
  assert.deepEqual(r.nfts, [{ kind: 'uda-genesis', assetId: 'rgb:a', name: '#1', txid: 'ab'.repeat(32), vout: 3, genesis: b64(new Uint8Array([0x68, 0x69])) }]);
  assert.deepEqual(r.files, ['AQ==']);
  // an engine without it: nothing
  const old = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  old.w = {};
  assert.deepEqual(old.ownUdaContracts(), { nfts: [], files: [] });
});
