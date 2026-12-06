// 2.32.35: one device uses RGB at a time (a lease on the backup server), a newer backup that loses nothing here is
// loaded by itself, and the backup server client copes with slow connections (VPN).
import test from 'node:test';
import assert from 'node:assert/strict';
import { schnorr } from '@noble/curves/secp256k1';
import { WalletRgb, RGB_ELSEWHERE_MSG, RGB_SETTLED_MSG, RGB_CONFLICT_MSG } from '../src/rgb/WalletRgb.mjs';
import { cloudKeys, RgbCloud, _msg } from '../src/rgb/cloud.mjs';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() }; };

/** The backup server as the wallet sees it: versions and the lease (one device at a time, 150 s). */
function server() {
  let latest = 0, lease = { device: '', until: 0, since: 0 };
  return {
    get latest() { return latest; }, set latest(v) { latest = v; },
    get lease() { return lease; },
    api: {
      version: async () => latest,
      get: async () => null,
      put: async (id, body) => { latest = body.version; return { ok: true }; },
      leasePut: async (keys, device, mode) => {
        const t = Date.now(), live = lease.device && lease.until > t;
        if (live && lease.device !== device && mode === 'claim') return { mine: false, ...lease, took: '' };
        lease = { device, until: t + 150_000, since: t };
        return { mine: true, ...lease, took: '' };
      },
    },
  };
}
async function copy(api, device, extra = {}) {
  const keys = await cloudKeys({ words: WORDS }, 'mainnet');
  const r = Object.create(WalletRgb.prototype);
  for (const [k, v] of Object.entries({
    profile: { id: 'mainnet', vaultKey: 'masked.rgb.mainnet.v1' }, cloudApi: api, ready: true, cloudOn: true, deviceId: device,
    cloud: { error: '', conflict: 0, saving: false, last: 0 }, app: { render() {}, toast() {}, state: { view: 'home', f: {} }, lock: { secret: { words: WORDS } } },
    service: { backup: async () => ({ rgbBackup: 'state' }), backupGen: 1, lastBackupTimings: {}, backupRequired: true },
    ...extra,
  })) Object.defineProperty(r, k, { value: v, writable: true, configurable: true });
  r.cloudKeysNow = async () => keys;
  r.confirmBackup = () => {};
  r.vaultOwnNfts = async () => 0;
  r.underWay = () => false;
  return r;
}

test('lease: the first copy uses RGB; the second waits (no moves, no backups) until it takes RGB on purpose', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const a = await copy(s.api, 'a'.repeat(32)), b = await copy(s.api, 'b'.repeat(32));
  await a.leaseTick();
  assert.equal(a.elsewhere, false);
  await b.leaseTick();
  assert.equal(b.elsewhere, true, 'B sees A uses RGB');
  assert.equal(b.cloudStatus().tone, 'warn');
  await assert.rejects(b.requireLatest(), (e) => e.message === RGB_ELSEWHERE_MSG);
  b.scheduleCloud(0); assert.equal(b.cloudTimer, undefined, 'no backup from the waiting copy');
  // B takes it: A is told on its next tick, and stops
  await b.leaseTick('take');
  assert.equal(b.elsewhere, false);
  await b.requireLatest();
  a.lease.at = 0;
  await assert.rejects(a.requireLatest(), (e) => e.message === RGB_ELSEWHERE_MSG);
});

test('lease: a server that can\'t be reached changes nothing; one without leases counts as this copy\'s', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const a = await copy({ ...s.api, leasePut: async () => { throw new Error('offline'); } }, 'a'.repeat(32));
  await a.leaseTick();
  assert.equal(a.elsewhere, false);
  const old = new RgbCloud({ base: 'https://vault.test/v1/backup/', fetchFn: async () => new Response(JSON.stringify({ error: 'Not found.' }), { status: 404 }) });
  const r = await old.leasePut(await cloudKeys({ words: WORDS }, 'mainnet'), 'a'.repeat(32), 'claim');
  assert.equal(r.mine, true);
});

test('lease requests are signed for this wallet\'s ID, and go next to the backups', async () => {
  const keys = await cloudKeys({ words: WORDS }, 'mainnet');
  let seen = null;
  const api = new RgbCloud({ base: 'https://vault.test/v1/backup/', fetchFn: async (url, init) => { seen = { url: String(url), method: init.method, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ device: seen.body.device, until: 1, since: 1 }), { status: 200 }); } });
  const r = await api.leasePut(keys, 'c'.repeat(32), 'take');
  assert.equal(r.mine, true);
  assert.equal(seen.url, `https://vault.test/v1/lease/${keys.id}`);
  assert.ok(schnorr.verify(seen.body.sig, _msg.leaseMessage(keys.id, seen.body.device, seen.body.at, 'take'), keys.id));
  await api.leasePut(keys, 'c'.repeat(32), 'claim');
  const at1 = seen.body.at; await api.leasePut(keys, 'c'.repeat(32), 'claim');
  assert.ok(seen.body.at > at1, 'each request its own time: never refused as a replay');
});

function settleable(extra = {}) {
  const log = [];
  return {
    log,
    extra: {
      cloudFind: async () => ({ version: 7, backup: { rgbBackup: 'newer' } }),
      loadCheck: async () => ({ list: [], unknown: false, tokens: [] }),
      close: async () => { log.push('close'); },
      open: async (k, backup, o) => { log.push(`open:${backup.rgbBackup}:${o.replace}`); },
      walletKey: async () => 'k',
      keepReplacedNfts: async () => '',
      ...extra,
    },
  };
}
async function withConflict(s, extra) {
  const r = await copy(s.api, 'a'.repeat(32));
  for (const [k, v] of Object.entries(extra)) r[k] = v;
  r.service.backupSaved = () => {};
  r.cloud = { ...r.cloud, conflict: 7 };
  return r;
}

test('settle: a newer backup that has everything this browser holds is loaded without asking', async () => {
  globalThis.localStorage = mem();
  const s = server(); const t = settleable();
  const r = await withConflict(s, t.extra);
  assert.equal(await r.settleNow(), true);
  assert.deepEqual(t.log, ['close', 'open:newer:true']);
  assert.equal(r.cloud.conflict, 0);
  assert.equal(r.cloudVersion, 7);
  assert.equal(await r.settleNow(), false, 'nothing left to settle');
});

test('settle: anything that could be lost keeps the choice (NFTs only here, tokens, can\'t tell, under way, approval window)', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const cases = [
    { loadCheck: async () => ({ list: [{ assetId: 'x', name: '#1' }], unknown: false, tokens: [] }) },
    { loadCheck: async () => ({ list: [], unknown: false, tokens: [{ assetId: 't', name: 'TOK' }] }) },
    { loadCheck: async () => ({ list: [], unknown: true, tokens: [] }) },
    { underWay: () => true },
  ];
  for (const c of cases) {
    const t = settleable(c);
    const r = await withConflict(s, t.extra);
    assert.equal(await r.settleNow(), false);
    assert.deepEqual(t.log, [], 'nothing replaced');
  }
  const t = settleable();
  const r = await withConflict(s, t.extra);
  r.app.state.view = 'approve';
  assert.equal(await r.settleNow(), false, 'not in an approval window');
});

test('settle inside a step: the step stops once (updated, tap again); a choice left: the conflict message', async () => {
  globalThis.localStorage = mem();
  const s = server();
  let t = settleable();
  let r = await withConflict(s, t.extra);
  r.adviseConflict = async () => {};
  await assert.rejects(r.requireLatest(), (e) => e.message === RGB_SETTLED_MSG);
  await r.requireLatest();
  t = settleable({ loadCheck: async () => ({ list: [{ assetId: 'x', name: '#1' }], unknown: false, tokens: [] }) });
  r = await withConflict(s, t.extra);
  r.adviseConflict = async () => {};
  await assert.rejects(r.requireLatest(), (e) => e.message === RGB_CONFLICT_MSG);
});

test('backup server client: a big upload gets time for its size; a failed read is tried once more; an upload is not', async () => {
  const waits = [];
  const realSet = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { waits.push(ms); return realSet(fn, ms === 1500 ? 0 : ms); };
  try {
    let n = 0;
    const api = new RgbCloud({ base: 'https://vault.test/v1/backup/', fetchFn: async (url, init) => { n++; if (init.method === 'GET' && n === 1) throw new Error('reset'); if (init.method === 'PUT') throw new Error('reset'); return new Response(JSON.stringify({ version: 3 }), { status: 200 }); } });
    assert.equal(await api.version('a'.repeat(64)), 3, 'read again after a dropped connection');
    n = 0;
    await assert.rejects(api.put('a'.repeat(64), { v: 1, data: 'x'.repeat(5 * 1048576) }), /Could not reach/);
    assert.equal(n, 1, 'an upload is sent once');
    assert.ok(waits.includes(20_000 + 6 * 15_000), `upload timeout for 5 MB: ${waits.join(',')}`);
  } finally { globalThis.setTimeout = realSet; }
});

test('RGB balance line (2.32.35): says what it is ready for and which button helps next', async () => {
  const { RgbHome } = await import('../src/ui/views/RgbViews.mjs');
  const h = (o) => RgbHome.balanceHint({ per: 16000, pending: 0, ...o });
  assert.equal(h({ settled: 0, ready: 0, could: 0 }).next, 'add');
  assert.match(h({ settled: 0, pending: 30000, ready: 0, could: 0 }).text, /next block/);
  assert.equal(h({ settled: 9000, ready: 0, could: 0 }).next, 'add');
  assert.equal(h({ settled: 60000, ready: 0, could: 3 }).next, 'split');
  assert.equal(h({ settled: 20000, ready: 0, could: 1 }).next, 'add', 'small coins: splitting would not help');
  const one = h({ settled: 263849, ready: 1, could: 16 });
  assert.equal(one.next, 'split'); assert.equal(one.text, 'Ready to buy 1 NFT now.'); assert.match(one.more, /up to 16 at once/);
  assert.deepEqual(h({ settled: 48000, ready: 3, could: 3 }), { tone: 'ok', next: '', text: 'Ready to buy up to 3 NFTs at once.' });
  assert.equal(h({ settled: 5000, ready: null, could: 0 }).tone, '', 'older saved balances: no claim');
  assert.equal(RgbHome.readyCoins({ data: { coins: [{ sats: 20000, confirmed: true }, { sats: 20000, confirmed: false }, { sats: 9000, confirmed: true }, { sats: 30000, confirmed: true, justSpent: true }] } }, 16000), 1);
  assert.equal(RgbHome.readyCoins({ data: {} }, 16000), null);
});

test('open invoices here (2.32.37): never loaded over by themselves; the advice is to keep this browser', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const t = settleable({ loadCheck: async () => ({ list: [], unknown: false, tokens: [], waiting: 2 }) });
  const r = await withConflict(s, t.extra);
  assert.equal(await r.settleNow(), false);
  assert.deepEqual(t.log, []);
  assert.equal(WalletRgb.asks({ list: [], unknown: false, tokens: [], waiting: 1 }), true);
  r.adviseConflict = WalletRgb.prototype.adviseConflict;
  r.service.wallet = { canRecoverNfts: true };
  await r.adviseConflict();
  assert.equal(r.advice.pick, 'keep');
  assert.equal(r.advice.waiting, 2);
});
