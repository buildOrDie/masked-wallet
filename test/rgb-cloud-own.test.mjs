// 2.32.32: a backup this browser uploaded from a window that closed before the server answered (the approval window
// right after a purchase) is recognised as this browser's own, not taken for another browser's newer backup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WalletRgb } from '../src/rgb/WalletRgb.mjs';
import { cloudKeys, CloudError } from '../src/rgb/cloud.mjs';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() }; };

function server() {
  const kept = new Map();
  let latest = 0;
  return {
    kept, get latest() { return latest; },
    api: {
      version: async () => latest,
      get: async (id, v) => kept.get(Number(v)) || null,
      put: async (id, body) => { if (body.version <= latest) throw new CloudError('newer', 409, latest); kept.set(body.version, body); latest = body.version; return { ok: true }; },
    },
  };
}
async function browserWindow(api) {
  const keys = await cloudKeys({ words: WORDS }, 'mainnet');
  const r = Object.create(WalletRgb.prototype);
  for (const [k, v] of Object.entries({
    profile: { id: 'mainnet', vaultKey: 'masked.rgb.mainnet.v1' }, cloudApi: api, ready: true, cloudOn: true,
    cloud: { error: '', conflict: 0, saving: false, last: 0 }, app: { render() {} },
    service: { backup: async () => ({ rgbBackup: 'state' }), backupGen: 1, lastBackupTimings: {} },
  })) Object.defineProperty(r, k, { value: v, writable: true });
  r.cloudKeysNow = async () => keys;
  r.confirmBackup = () => {};
  r.vaultOwnNfts = async () => 0;
  return r;
}

test('own upload: a window closed during its upload leaves no false "newer backup from another browser"', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const popup = await browserWindow(s.api);
  assert.equal(await popup.cloudSaveNow(), true);
  assert.equal(popup.cloudVersion, 1);
  // the approval window uploads version 2 and closes before the answer: the server has it, this browser's number doesn't
  const approval = await browserWindow(s.api);
  const realMark = approval.cloudMark;
  approval.cloudMark = () => {}; // closed: never got to write it
  await approval.cloudSaveNow();
  approval.cloudMark = realMark;
  assert.equal(s.latest, 2); assert.equal(popup.cloudVersion, 1);
  // the popup checks: it's this browser's own backup, so no conflict, and the number catches up
  assert.equal(await popup.checkCloudNewer(), false);
  assert.equal(popup.cloud.conflict, 0); assert.equal(popup.cloudVersion, 2);
});

test('own upload: a save that meets this browser\'s own newer upload saves above it; another browser\'s is still a conflict', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const a = await browserWindow(s.api);
  await a.cloudSaveNow();
  const closing = await browserWindow(s.api);
  closing.cloudMark = () => {};
  await closing.cloudSaveNow(); // server 2, browser still says 1
  assert.equal(await a.cloudSaveNow(), true, 'saved as 3, not refused');
  assert.equal(s.latest, 3); assert.equal(a.cloud.conflict, 0); assert.equal(a.cloudVersion, 3);
  // another browser (its own storage) saves 4: this one sees a real conflict
  const mine = globalThis.localStorage;
  globalThis.localStorage = mem(); globalThis.localStorage.setItem('masked.rgb.mainnet.v1.cloud-version', '3');
  const other = await browserWindow(s.api);
  await other.cloudSaveNow();
  globalThis.localStorage = mine;
  assert.equal(s.latest, 4);
  assert.equal(await a.checkCloudNewer(), true);
  assert.ok(a.cloud.conflict >= 4);
  assert.equal(await a.cloudSaveNow(), false, 'and its save is refused as before');
});

test('freshness (M-02): the highest version seen never goes down, and no ordinary load is older than it', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const w = await browserWindow(s.api);
  await w.cloudSaveNow(); await w.cloudSaveNow(); await w.cloudSaveNow();
  assert.equal(w.cloudMaxSeen, 3);
  w.cloudMark(1); // an earlier version loaded on purpose
  assert.equal(w.cloudVersion, 1); assert.equal(w.cloudMaxSeen, 3, 'not lowered');
  // a server that hands back version 2 as its "latest": refused
  const stale = s.kept.get(2);
  w.cloudApi = { ...s.api, latest: async () => stale };
  await assert.rejects(w.cloudFind(), /older RGB backup/);
  // making this browser the backup numbers above everything seen
  w.cloudApi = s.api;
  await w.cloudSaveNow({ replace: true });
  assert.equal(s.latest, 4);
});

test('freshness (M-02): a backup server out of reach for over 10 minutes pauses token moves; a recent answer does not', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const w = await browserWindow(s.api);
  await w.cloudSaveNow();
  await w.requireLatest();
  w.cloudApi = { ...s.api, version: async () => { throw new Error('offline'); } };
  await w.requireLatest(); // answered a moment ago: goes on
  w.cloudCheck.at = Date.now() - 11 * 60_000;
  await assert.rejects(w.requireLatest(), /can't reach the RGB backup server/);
  w.cloudApi = s.api;
  await w.requireLatest();
});

test('the "make this browser the backup" retry notes its upload too (2.32.32 follow-up)', async () => {
  globalThis.localStorage = mem();
  const s = server();
  const w = await browserWindow(s.api);
  await w.cloudSaveNow();
  // another copy saves twice meanwhile
  s.api.put('x', { version: 2, sig: 'o2' }); s.api.put('x', { version: 3, sig: 'o3' });
  const puts = [];
  const put = s.api.put;
  w.cloudApi = { ...s.api, put: async (id, b) => { puts.push(b.version); if (puts.length === 1) throw new CloudError('newer', 409, 3); return put(id, b); } };
  assert.equal(await w.cloudSaveNow({ replace: true }), true);
  assert.deepEqual(puts, [4, 5], 'refused at 4 (the other copy is at 3 and more may come), saved above at 5');
  assert.equal(w.cloudVersion, 5);
  assert.equal(globalThis.localStorage.getItem('masked.rgb.mainnet.v1.cloud-pending'), null, 'cleared once marked');
});
