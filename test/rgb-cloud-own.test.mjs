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
  globalThis.localStorage = mem(); localStorage.setItem('masked.rgb.mainnet.v1.cloud-version', '3');
  const other = await browserWindow(s.api);
  await other.cloudSaveNow();
  globalThis.localStorage = mine;
  assert.equal(s.latest, 4);
  assert.equal(await a.checkCloudNewer(), true);
  assert.ok(a.cloud.conflict >= 4);
  assert.equal(await a.cloudSaveNow(), false, 'and its save is refused as before');
});
