// The on-chain RGB engine adapter (LiteWallet) against a fake rgb-lib-wasm: the exact calls and shapes it uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LiteWallet, rgbNetwork, rpcEndpoint, nftTraits, NFT_CODE_MAX } from '../src/rgb/LiteWallet.mjs';
import { memoryMediaStore } from '../src/rgb/mediaStore.mjs';
import { RGB_PROFILES, RGB_MAINNET } from '../src/rgb/config.mjs';

const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

function fakeLib() {
  const calls = [];
  class WasmWallet {
    static async create(json) { calls.push(['create', JSON.parse(json)]); return new WasmWallet(); }
    async goOnline(skip, url) { calls.push(['goOnline', skip, url]); return { id: 1, indexerUrl: url }; }
    async sync(online) { calls.push(['sync', online.id]); }
    async fullScan(online) { calls.push(['fullScan', online.id]); }
    async refresh(online, a, f, skip) { calls.push(['refresh', a, f, skip]); return {}; }
    async flush() { calls.push(['flush']); }
    free() { calls.push(['free']); }
    getAddress() { return 'tb1qtest'; }
    getBtcBalance() { return { vanilla: { settled: 5000n, future: 7000n, spendable: 5000n }, colored: { settled: 2000n, future: 2000n, spendable: 2000n } }; }
    listAssets(f) { calls.push(['listAssets', f]); return { nia: [{ assetId: 'rgb:A', ticker: 'TUSDT', name: 'Test USD', precision: 2, issuedSupply: 100, balance: { settled: 100, future: 100, spendable: 100 } }], ifa: [], cfa: [] }; }
    listTransfers() { return [{ idx: 1n, createdAt: 1761400000n, updatedAt: 1761400100n, status: 'Settled', kind: 'Issuance', assignments: [{ Fungible: 100000n }] }]; }
    async createUtxosBegin(...a) { calls.push(['createUtxosBegin', ...a.slice(1)]); return 'psbt-u'; }
    async createUtxosEnd(o, signed, skip) { calls.push(['createUtxosEnd', signed, skip]); return 4; }
    signPsbt(p) { calls.push(['sign', p]); return 'signed-' + p; }
    issueAssetNia(...a) { calls.push(['issue', ...a]); return { assetId: 'rgb:NEW', ticker: a[0], name: a[1], precision: a[2], issuedSupply: a[3][0], balance: { settled: a[3][0] } }; }
    blindReceive(...a) { calls.push(['blindReceive', ...a]); return { invoice: 'rgb:~/~/utxob:xyz?endpoints=rpcs://p', recipientId: 'utxob:xyz', expirationTimestamp: 9 }; }
    witnessReceive(...a) { calls.push(['witnessReceive', ...a]); return { invoice: 'rgb:~/~/~/sb:wvout:xyz', recipientId: 'sb:wvout:xyz', expirationTimestamp: 9 }; }
    async sendBegin(o, map, donation, fee, minConf) { calls.push(['sendBegin', map, donation, fee, minConf]); return 'psbt-s'; }
    async sendEnd(o, signed, skip) { calls.push(['sendEnd', signed, skip]); return { txid: 'tx1', batchTransferIdx: 1 }; }
    backup(pw) { calls.push(['backup', pw]); return new Uint8Array([7, 8]); }
    restoreBackup(b, pw) { calls.push(['restore', [...b], pw]); }
  }
  class WasmInvoice {
    constructor(s) { this.s = s; }
    invoiceData() { if (this.s === 'rgb:w') return { recipientId: 'sb:wvout:w1', assignment: { Fungible: 300n }, network: 'Signet', transportEndpoints: [] }; return { recipientId: 'utxob:abc', assetId: null, network: 'Signet', expirationTimestamp: null, transportEndpoints: ['rpcs://proxy.iriswallet.com/0.2/json-rpc'] }; }
    free() {}
  }
  const restoreKeys = (net, m) => { calls.push(['restoreKeys', net, m]); return { accountXpubVanilla: 'xv', accountXpubColored: 'xc', masterFingerprint: 'ff' }; };
  return { lib: { WasmWallet, WasmInvoice, restoreKeys }, calls };
}

const open = async () => {
  const f = fakeLib();
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: 'unused here' });
  await w.init(); await w.unlock();
  return { w, calls: f.calls };
};

test('networks and transport endpoints in rgb-lib form', () => {
  assert.equal(rgbNetwork('signet'), 'Signet');
  assert.equal(rgbNetwork('utexo'), 'Signet');
  assert.equal(rgbNetwork('mainnet'), 'Mainnet');
  assert.throws(() => rgbNetwork('nope'));
  assert.equal(rpcEndpoint('https://proxy.iriswallet.com/0.2/json-rpc'), 'rpcs://proxy.iriswallet.com/0.2/json-rpc');
  assert.equal(rpcEndpoint('http://127.0.0.1:3000/json-rpc'), 'rpc://127.0.0.1:3000/json-rpc');
});

test('opens with camelCase wallet data (11 fields) and goes online on mempool.space', async () => {
  const { calls } = await open();
  assert.deepEqual(calls[0], ['restoreKeys', 'Signet', mnemonic]);
  const data = calls[1][1];
  assert.deepEqual(Object.keys(data).sort(), ['accountXpubColored', 'accountXpubVanilla', 'bitcoinNetwork', 'dataDir', 'databaseType', 'masterFingerprint', 'maxAllocationsPerUtxo', 'mnemonic', 'reuseAddresses', 'supportedSchemas', 'vanillaKeychain']);
  assert.equal(data.bitcoinNetwork, 'Signet');
  assert.equal(data.dataDir, 'masked_rgb_public_signet_v2');
  assert.deepEqual(calls[2], ['goOnline', false, 'https://mempool.space/signet/api']);
});

test('balances and assets in the shapes the screens read', async () => {
  const { w } = await open();
  const b = await w.getBtcBalance();
  assert.deepEqual(b.vanilla, { settled: 5000, future: 7000, spendable: 5000 });
  const a = await w.listAssets();
  assert.equal(a.nia[0].assetId, 'rgb:A');
  assert.equal(a.nia[0].balance.settled, 100);
  assert.deepEqual(a.ifa, []);
});

test('prepare outputs, issue, receive: signs with its own keys and saves to IndexedDB', async () => {
  const { w, calls } = await open();
  assert.equal(await w.createUtxos({ upTo: true, num: 4, size: 1000, feeRate: 2 }), 4);
  assert.deepEqual(calls.find((c) => c[0] === 'createUtxosBegin'), ['createUtxosBegin', true, 4, 1000, 2n, false], 'an explicit size is kept');
  assert.deepEqual(calls.find((c) => c[0] === 'createUtxosEnd'), ['createUtxosEnd', 'signed-psbt-u', false]);
  // "up to 4" makes none when outputs with room already exist; a send may still need one for its change: make 2
  const real = w.w.createUtxosBegin.bind(w.w);
  w.w.createUtxosBegin = async (o, upTo, ...rest) => { if (upTo) throw new Error('AllocationsAlreadyAvailable'); return real(o, upTo, ...rest); };
  await w.createUtxos({ upTo: true, num: 4, size: 1000, feeRate: 2 });
  assert.deepEqual(calls.filter((c) => c[0] === 'createUtxosBegin').pop(), ['createUtxosBegin', false, 2, 1000, 2n, false]);
  w.w.createUtxosBegin = real;
  const a = await w.issueAssetNia({ ticker: 'MASKED', name: 'masket', precision: 2, amounts: [240000000] });
  assert.equal(a.assetId, 'rgb:NEW');
  assert.deepEqual(calls.find((c) => c[0] === 'issue'), ['issue', 'MASKED', 'masket', 2, [240000000]]);
  const r = await w.onchainReceive({ assetId: '' });
  assert.match(r.invoice, /^rgb:/);
  assert.deepEqual(calls.find((c) => c[0] === 'blindReceive'), ['blindReceive', null, 'Any', null, ['rpcs://scan.maskedwallet.com/rgb-proxy/json-rpc', 'rpcs://proxy.iriswallet.com/0.2/json-rpc'], 1]);
  assert.ok(calls.filter((c) => c[0] === 'flush').length >= 3);
});

test('send: the invoice recipient, Fungible amount, its transport endpoints, signed then broadcast', async () => {
  const { w, calls } = await open();
  const d = await w.decodeRGBInvoice({ invoice: 'rgb:x' });
  assert.equal(d.network, 'signet');
  assert.equal(d.recipientId, 'utxob:abc');
  const r = await w.onchainSend({ invoice: 'rgb:x', assetId: 'rgb:A', amount: 150, feeRate: 2 });
  assert.equal(r.txid, 'tx1');
  const [, map, donation, fee, minConf] = calls.find((c) => c[0] === 'sendBegin');
  assert.deepEqual(map, { 'rgb:A': [{ recipientId: 'utxob:abc', witnessData: null, assignment: { Fungible: 150 }, transportEndpoints: ['rpcs://proxy.iriswallet.com/0.2/json-rpc'] }] });
  assert.equal(donation, false); assert.equal(fee, 2n); assert.equal(minConf, 1);
  assert.deepEqual(calls.find((c) => c[0] === 'sendEnd'), ['sendEnd', 'signed-psbt-s', false]);
});

test('backup bytes, restore, and closing frees the engine after saving', async () => {
  const { w, calls } = await open();
  await w.createBackup({ password: 'pw-123456789' });
  assert.deepEqual([...w.getLastBackupBytes()], [7, 8]);
  await w.restoreFromBackupBytes(new Uint8Array([1]), 'pw-123456789');
  assert.deepEqual(calls.find((c) => c[0] === 'restore'), ['restore', [1], 'pw-123456789']);
  await w.dispose();
  assert.deepEqual(calls.slice(-2), [['flush'], ['free']]);
  assert.equal(w.isOnline(), false);
  await assert.rejects(() => w.getAddress(), /not open/);
});

test('Refresh can scan addresses ahead, so coins sent to an older address are found', async () => {
  const { w, calls } = await open();
  await w.syncWallet();
  assert.equal(calls.some((c) => c[0] === 'fullScan'), false, 'the minute-by-minute sync stays light');
  await w.syncWallet({ full: true });
  const i = calls.findIndex((c) => c[0] === 'fullScan');
  assert.ok(i > 0 && calls[i + 1][0] === 'sync', 'full scan, then sync');
});

test('BigInt from the engine becomes plain numbers (the screens sort and date them)', async () => {
  const { plain } = await import('../src/rgb/LiteWallet.mjs');
  assert.deepEqual(plain({ a: 5n, b: [1n, { c: 2n }], d: 'x', e: null }), { a: 5, b: [1, { c: 2 }], d: 'x', e: null });
  assert.equal(plain(2n ** 60n), '1152921504606846976', 'too big for a number: kept exact as text');
  const { w } = await open();
  const [t] = await w.listTransfers('rgb:A');
  assert.equal(typeof t.createdAt, 'number');
  assert.equal(t.createdAt * 1000 - 0, 1761400000000);
  assert.equal(t.assignments[0].Fungible, 100000);
});

test('witness invoices: made with no RGB output of ours; paying one adds 330 sats (Taproot dust) for the new output', async () => {
  const { w, calls } = await open();
  await w.onchainReceive({ assetId: 'rgb:A', amount: 300, durationSeconds: 3600, witness: true });
  assert.deepEqual(calls.find((c) => c[0] === 'witnessReceive'), ['witnessReceive', 'rgb:A', { Fungible: 300 }, 3600, ['rpcs://scan.maskedwallet.com/rgb-proxy/json-rpc', 'rpcs://proxy.iriswallet.com/0.2/json-rpc'], 1]);
  const d = await w.decodeRGBInvoice({ invoice: 'rgb:w' });
  assert.equal(d.witness, true); assert.equal(d.amount, 300);
  await w.onchainSend({ invoice: 'rgb:w', assetId: 'rgb:A', amount: 300, feeRate: 2 });
  const [, map] = calls.find((c) => c[0] === 'sendBegin');
  assert.deepEqual(map['rgb:A'][0].witnessData, { amountSat: '330', blinding: null }, 'a string: the real engine refuses a number here');
  assert.equal(typeof map['rgb:A'][0].assignment.Fungible, 'number', 'and refuses a string for the token amount');
  assert.equal(map['rgb:A'][0].transportEndpoints[0], 'rpcs://scan.maskedwallet.com/rgb-proxy/json-rpc', 'falls back to our proxy');
});

test('each witness invoice gets a fresh receive address; one an earlier transfer used is cancelled, never shown', async () => {
  const f = fakeLib();
  let pinned = 0; const rotated = [], failed = [];
  const W = f.lib.WasmWallet.prototype;
  W.rotateAddress = function (k) { rotated.push(k); pinned++; return 'bc1p' + pinned; };
  W.witnessReceive = function () { return { invoice: `rgb:~/~/~/bc:wvout:S${pinned}`, recipientId: `bc:wvout:S${pinned}`, batchTransferIdx: 10 + pinned, expirationTimestamp: 9 }; };
  W.failTransfers = async function (o, idx) { failed.push(idx); return true; };
  // S1 was already paid once (the old pinned address): the first try lands on it, the second is fresh
  W.listTransfers = function () { return [{ idx: 1, status: 'Settled', kind: 'ReceiveWitness', recipientId: 'bc:wvout:S1', txid: 't1', assignments: [{ Fungible: 1000 }] }]; };
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: 'x' });
  await w.init(); await w.unlock();
  const a = await w.onchainReceive({ witness: true });
  assert.equal(a.recipientId, 'bc:wvout:S2');
  assert.deepEqual(rotated, [0, 0], 'the receive keychain (0) rotates; the funding address (1) stays');
  assert.deepEqual(failed, [11], 'the reused one is cancelled so it can never match a payment');
  const b = await w.onchainReceive({ witness: true });
  assert.notEqual(b.recipientId, a.recipientId);
  await w.onchainReceive({ witness: false });
  assert.equal(rotated.length, 3, 'blind invoices don\'t rotate');
});

test('locked coins: a coin with an unsettled allocation or a pending private invoice', async () => {
  const f = fakeLib();
  f.lib.WasmWallet.prototype.listUnspents = () => [
    { utxo: { outpoint: { txid: 'a', vout: 0 } }, rgbAllocations: [{ settled: true }, { settled: false }], pendingBlinded: 0 },
    { utxo: { outpoint: { txid: 'b', vout: 1 } }, rgbAllocations: [{ settled: true }], pendingBlinded: 0 },
    { utxo: { outpoint: { txid: 'c', vout: 2 } }, rgbAllocations: [], pendingBlinded: 1 },
  ];
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: 'x' });
  await w.init(); await w.unlock();
  assert.deepEqual(await w.lockedCoins(), ['a:0', 'c:2']);
});

test('block server fallback: a server that does not answer is skipped, and a failing one is swapped later', async () => {
  const f = fakeLib();
  const down = new Set(['https://mempool.space/api']);
  const tried = [];
  f.lib.WasmWallet.prototype.goOnline = async function (_skip, url) { tried.push(url); if (down.has(url)) throw new Error('Invalid indexer: not a valid esplora server'); return { id: 1, indexerUrl: url }; };
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, indexerUrl: 'https://mempool.space/api', indexerUrls: ['https://mempool.space/api/', 'https://blockstream.info/api/'], mnemonic, password: 'x' });
  await w.init(); await w.unlock();
  assert.equal(w.indexer, 'https://blockstream.info/api', 'opened on the second server');
  assert.deepEqual(tried, ['https://mempool.space/api', 'https://blockstream.info/api']);
  // blockstream starts failing, mempool is back: switch
  down.clear(); down.add('https://blockstream.info/api');
  assert.equal(await w.switchIndexer(), true);
  assert.equal(w.indexer, 'https://mempool.space/api');
  // nothing answers: the engine's error comes through
  down.add('https://mempool.space/api');
  w.online = null;
  await assert.rejects(w.goOnline(), /Invalid indexer/);
});

test('your own block server: RGB switches to it from Settings, and returns to it once it answers again', async () => {
  const f = fakeLib();
  const down = new Set();
  f.lib.WasmWallet.prototype.goOnline = async function (_skip, url) { if (down.has(url)) throw new Error('Invalid indexer'); return { id: 1, indexerUrl: url }; };
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, indexerUrl: 'https://mempool.space/signet/api', indexerUrls: ['https://mempool.space/signet/api'], mnemonic, password: 'x' });
  await w.init(); await w.unlock();
  assert.equal(w.indexer, 'https://mempool.space/signet/api');
  // Settings saves your server: the next sync moves to it, no reload
  const mine = 'https://signet-api.example.com/api';
  w.setIndexers([mine, 'https://mempool.space/signet/api']);
  await w.preferFirst();
  assert.equal(w.indexer, mine);
  // your server goes down: failover to the public one
  down.add(mine);
  assert.equal(await w.switchIndexer(), true);
  assert.equal(w.indexer, 'https://mempool.space/signet/api');
  // still down: stay on the public one, and don't retry for 2 minutes
  await w.preferFirst();
  assert.equal(w.indexer, 'https://mempool.space/signet/api');
  assert.ok(w.retryFirstAt > Date.now());
  // back up: return to it once the wait is over
  down.clear(); w.retryFirstAt = 0;
  await w.preferFirst();
  assert.equal(w.indexer, mine);
});

test('a signed transaction a busy server dropped is sent to the next one, and "already known" counts as sent', async () => {
  const f = fakeLib();
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, indexerUrl: 'https://a.example/api', indexerUrls: ['https://a.example/api', 'https://b.example/api'], mnemonic, password: 'x' });
  const real = globalThis.fetch, seen = [];
  let bKnows = false;
  globalThis.fetch = async (u, init = {}) => {
    u = String(u); seen.push(`${init.method || 'GET'} ${u}`);
    if (u.endsWith('/status')) return Response.json({ confirmed: false }); // electrs says this even for unknown transactions
    if (u.endsWith('/hex')) return new Response('Transaction not found', { status: 404 });
    if (u.startsWith('https://a.example')) return new Response('busy', { status: 503 });
    return bKnows ? new Response('sendrawtransaction RPC error: {"code":-27,"message":"Transaction already in block chain"}', { status: 400 }) : new Response('txid1');
  };
  try {
    assert.equal(await w.ensureBroadcast('02beef', 'txid1'), true);
    assert.deepEqual(seen, ['GET https://a.example/api/tx/txid1/hex', 'POST https://a.example/api/tx', 'POST https://b.example/api/tx']);
    bKnows = true;
    assert.equal(await w.ensureBroadcast('02beef', 'txid1'), true);
    // rejected as invalid: the reason comes through
    globalThis.fetch = async (u) => String(u).endsWith('/hex') ? new Response('Transaction not found', { status: 404 }) : new Response('bad-txns-inputs-missingorspent', { status: 400 });
    await assert.rejects(w.ensureBroadcast('02beef', 'txid1'), /no block server accepted it: bad-txns-inputs-missingorspent/);
  } finally { globalThis.fetch = real; }
});

test('an invoice for a token this wallet has never held: names no token, keeps the amount (or any amount)', async () => {
  const { w, calls } = await open();
  const proto = Object.getPrototypeOf(w.wallet);
  const real = w.wallet.blindReceive;
  w.wallet.blindReceive = function (...a) { calls.push(['blindReceive', ...a]); if (a[0]) throw new Error('Asset with id rgb:new not found'); return real.apply(this, a); };
  await w.onchainReceive({ assetId: 'rgb:new', amount: 30700, durationSeconds: 3600 });
  const bl = calls.filter((c) => c[0] === 'blindReceive' && c[2]?.Fungible === 30700).map((c) => c[1]);
  assert.equal(bl[0], 'rgb:new'); assert.ok(bl.slice(1).every((x) => x === null) && bl.length > 1);
  // other errors still come through
  w.wallet.blindReceive = () => { throw new Error('InsufficientAllocationSlots'); };
  await assert.rejects(w.onchainReceive({ assetId: 'rgb:new', amount: 1 }), /InsufficientAllocationSlots/);
  assert.ok(proto);
});

test('NFTs (RGB21 / UDA): only with an engine that has them; listed with their image digest; sent as NonFungible; images checked', async () => {
  // the npm engine (no engineFeatures): the wallet never names the UDA schema (that engine would refuse to open)
  const plainLib = await open();
  assert.deepEqual(plainLib.calls.find((c) => c[0] === 'create')[1].supportedSchemas, ['Nia', 'Ifa']);
  assert.equal(plainLib.w.canNft, false);
  assert.deepEqual(await plainLib.w.nfts(), []);

  const f = fakeLib();
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', png)).toString('hex');
  f.lib.engineFeatures = () => ['swap', 'presign', 'uda'];
  const base = f.lib.WasmWallet.prototype.listAssets;
  f.lib.WasmWallet.prototype.listAssets = function (x) {
    return { ...base.call(this, x), uda: [{ assetId: 'rgb:N1', ticker: 'MSKD', name: 'Masked Signet #7', details: 'test', precision: 0, balance: { settled: 1, future: 1, spendable: 1 }, media: { filePath: 'x', digest, mime: 'image/png' } }] };
  };
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: '' });
  await w.init(); await w.unlock();
  assert.deepEqual(f.calls.find((c) => c[0] === 'create')[1].supportedSchemas, ['Nia', 'Ifa', 'Uda']);
  const [n] = await w.nfts();
  assert.equal(n.name, 'Masked Signet #7'); assert.deepEqual(n.media, { digest, mime: 'image/png' });
  assert.equal((await w.listAssets()).nia.length, 1); // tokens stay apart

  // the image: the right file is shown, a swapped one is not
  const b64 = Buffer.from(png).toString('base64');
  const asked = [];
  const good = async (url, o) => { asked.push([url, JSON.parse(o.body).method, JSON.parse(o.body).params]); return { json: async () => ({ result: b64 }) }; };
  assert.equal(await w.nftImage(n.media, good), `data:image/png;base64,${b64}`);
  assert.equal(asked[0][1], 'media.get'); assert.deepEqual(asked[0][2], { attachment_id: digest }); assert.match(asked[0][0], /^https:\/\//);
  const bad = async () => ({ json: async () => ({ result: Buffer.from([1, 2, 3]).toString('base64') }) });
  assert.equal(await w.nftImage(n.media, bad), null);
  assert.equal(await w.nftImage({ digest, mime: 'text/html' }, good), null); // only pictures
  // 2.32 engine: the picture the NFT came with, no server asked; a wrong copy is not shown
  const none = async () => { throw new Error('no server should be asked'); };
  w.wallet.mediaFile = (d) => (d === digest ? png : undefined);
  assert.equal(await w.nftImage(n.media, none), `data:image/png;base64,${b64}`);
  w.wallet.mediaFile = () => new Uint8Array([9, 9]);
  assert.equal(await w.nftImage(n.media, bad), null);
  delete w.wallet.mediaFile;
  // 2.32.14: the picture inside the NFT's own contract, no server asked; only when it is the NFT's picture
  w.wallet.udaPreview = (id) => (id === 'rgb:N1' ? { mime: 'image/png', data: png } : undefined);
  assert.equal(await w.nftImage(n.media, none, { assetId: 'rgb:N1' }), `data:image/png;base64,${b64}`);
  w.wallet.udaPreview = () => ({ mime: 'image/png', data: new Uint8Array([9, 9]) });
  assert.equal(await w.nftImage(n.media, bad, { assetId: 'rgb:N1' }), null);
  delete w.wallet.udaPreview;

  // sending: the token itself, to an invoice for any asset
  await w.onchainSend({ invoice: 'rgb:any', assetId: 'rgb:N1', amount: 1, feeRate: 2, nft: true });
  const [, map] = f.calls.find((c) => c[0] === 'sendBegin');
  assert.equal(map['rgb:N1'][0].assignment, 'NonFungible');
  // mainnet: NFTs too since 2.32.12, with the engine
  const m = new LiteWallet(f.lib, { ...RGB_MAINNET.sdk, mnemonic, password: '' });
  assert.equal(m.canNft, true);
});

test('NFT files (pictures, metadata.json): kept apart from the engine state, given back on open, traits read and checked', async () => {
  const f = fakeLib();
  const files = new Map();
  const sha = async (b) => Buffer.from(await crypto.subtle.digest('SHA-256', b)).toString('hex');
  const P = f.lib.WasmWallet.prototype;
  P.mediaDigests = () => [...files.keys()];
  P.mediaFile = (d) => files.get(d);
  P.addMediaFile = function (b) { const d = createHash('sha256').update(b).digest('hex'); files.set(d, new Uint8Array(b)); return d; };
  const meta = new TextEncoder().encode(JSON.stringify({ traits: { Eyes: 'Laser', Mask: 'Gold' }, rarity: 'Rare', description: 'test' }));
  const png = new Uint8Array([137, 80, 78, 71, 9]);
  const metaD = await sha(meta), pngD = await sha(png);
  const store = memoryMediaStore();
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: '', mediaStore: store });
  await w.init();
  // an NFT arrived (the engine holds its files): the next save stores them first, once
  files.set(pngD, png); files.set(metaD, meta);
  const order = [];
  const put = store.put; store.put = async (d, b) => { order.push(['put', d]); return put(d, b); };
  const flush = P.flush; P.flush = async function () { order.push(['flush']); return flush.call(this); };
  await w.save();
  assert.deepEqual(order.map((x) => x[0]), ['put', 'put', 'flush']);
  await w.save();
  assert.equal(order.filter((x) => x[0] === 'put').length, 2, 'stored once');
  assert.deepEqual((await store.keys()).sort(), [metaD, pngD].sort());
  // a new window: the engine starts without them, the store gives them back
  files.clear();
  const w2 = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: '', mediaStore: store });
  await w2.init();
  assert.deepEqual([...files.keys()].sort(), [metaD, pngD].sort());
  // traits from metadata.json, only if the file matches the NFT
  const m = await w2.nftMeta([{ digest: metaD, mime: 'application/json' }]);
  assert.deepEqual(m, { traits: [['Eyes', 'Laser'], ['Mask', 'Gold']], rarity: 'Rare', description: 'test' });
  files.set(metaD, new TextEncoder().encode('{"traits":{"Eyes":"Fake"}}'));
  assert.equal(await w2.nftMeta([{ digest: metaD, mime: 'application/json' }]), null);
  assert.equal(await w2.nftMeta([{ digest: pngD, mime: 'image/png' }]), null);
  // a code NFT's program: its text/html file, only if it matches the NFT, and small
  const prog = new TextEncoder().encode('<canvas id=c></canvas><script src="/content/abci0"></script><script>PC(c,"s1")</script>');
  const progD = await sha(prog);
  files.set(progD, prog);
  assert.equal(await w2.nftCode([{ digest: pngD, mime: 'image/png' }, { digest: progD, mime: 'text/html' }]), new TextDecoder().decode(prog));
  assert.equal(await w2.nftCode([{ digest: pngD, mime: 'image/png' }]), null, 'an ordinary NFT has none');
  files.set(progD, new TextEncoder().encode('<script>steal()</script>'));
  assert.equal(await w2.nftCode([{ digest: progD, mime: 'text/html' }]), null, 'a swapped file is refused');
  const big = new Uint8Array(NFT_CODE_MAX + 1).fill(32), bigD = await sha(big);
  files.set(bigD, big);
  assert.equal(await w2.nftCode([{ digest: bigD, mime: 'text/html' }]), null, 'too big');
  // the common shapes
  assert.deepEqual(nftTraits({ attributes: [{ trait_type: 'Eyes', value: 'Laser' }, { value: 'no name' }] }).traits, [['Eyes', 'Laser']]);
  assert.equal(nftTraits([1, 2]), null);
  assert.equal(nftTraits({}), null);
  P.flush = flush;
});

test('bridged tokens (BFA, a test USDT): test networks only, listed with the tokens, EVM chains added after opening', async () => {
  const f = fakeLib();
  const online = [];
  // the new engine: goOnline takes one options object, and it has BFA
  f.lib.WasmWallet.prototype.goOnline = async function (o) { online.push(o); if (o.evmChains && f.evmDown) throw new Error('InvalidEvmRpcUrl'); return { id: 1, indexerUrl: o.indexerConfig.Esplora.url }; };
  f.lib.WasmWallet.prototype.issueAssetBfa = function () {};
  f.lib.migrateLegacyWallet = async () => 'none';
  const base = f.lib.WasmWallet.prototype.listAssets;
  f.lib.WasmWallet.prototype.listAssets = function (x) { return { ...base.call(this, x), bfa: [{ assetId: 'rgb:U', ticker: 'USDT', name: 'Test USDT', precision: 6, initialSupply: 0, balance: { settled: 5000000, future: 5000000, spendable: 5000000 } }] }; };
  const w = new LiteWallet(f.lib, { ...RGB_PROFILES.public.sdk, mnemonic, password: '' });
  await w.init(); await w.unlock();
  assert.ok(f.calls.find((c) => c[0] === 'create')[1].supportedSchemas.includes('Bfa'));
  assert.ok(!online[0].evmChains); // opening never waits on the EVM server
  const { bfa } = await w.listAssets();
  assert.equal(bfa[0].ticker, 'USDT'); assert.equal(bfa[0].bridged, true);
  f.evmDown = true; await w.bridgeChains();
  assert.ok(w.online && !w.evmOn); // a down EVM server leaves RGB online
  await w.bridgeChains(); assert.equal(online.length, 2); // and waits 10 minutes before trying again
  f.evmDown = false; w.evmRetryAt = 0; await w.bridgeChains();
  assert.deepEqual(Object.keys(online.at(-1).evmChains), ['42161']); assert.equal(w.evmOn, w.indexer);
  await w.bridgeChains(); assert.equal(online.length, 3); // once per block server

  const m = fakeLib();
  m.lib.WasmWallet.prototype.goOnline = f.lib.WasmWallet.prototype.goOnline; m.lib.WasmWallet.prototype.issueAssetBfa = () => {}; m.lib.migrateLegacyWallet = async () => 'none';
  const mw = new LiteWallet(m.lib, { ...RGB_MAINNET.sdk, mnemonic, password: '' });
  await mw.init();
  assert.deepEqual(m.calls.find((c) => c[0] === 'create')[1].supportedSchemas, ['Nia']); // the engine refuses BFA on mainnet
});

test('mainnet NFTs (2.32.12): with an engine that has them, a mainnet wallet names NFTs too, never IFA or BFA', async () => {
  const f = fakeLib();
  f.lib.engineFeatures = () => ['swap', 'presign', 'uda'];
  const w = new LiteWallet(f.lib, { ...RGB_MAINNET.sdk, mnemonic, password: '' });
  await w.init();
  assert.deepEqual(f.calls.find((c) => c[0] === 'create')[1].supportedSchemas, ['Nia', 'Uda']);
  assert.equal(w.canNft, true);
  assert.ok(RGB_MAINNET.nftVerified.endsWith('/mainnet.json') && RGB_MAINNET.nftMedia.endsWith('/mainnet'));
});
