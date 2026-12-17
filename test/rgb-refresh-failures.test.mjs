// 2.32.58: a transfer the refresh couldn't finish is logged with its reason, not dropped silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet } from '../src/rgb/LiteWallet.mjs';

test('refresh failures are kept and logged per transfer', async () => {
  const w = Object.create(LiteWallet.prototype);
  Object.defineProperty(w, 'wallet', { value: { refresh: async () => ({ 7: { updatedStatus: null, failure: { FailedBroadcast: { details: 'min relay fee not met' } } }, 8: { updatedStatus: 'Settled', failure: null } }) }, configurable: true });
  w.requireOnline = () => 'online'; w.save = async () => {};
  const warns = []; const orig = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  try { await w.refreshWallet(); } finally { console.warn = orig; }
  assert.equal(w.refreshFailures.size, 1);
  assert.match(w.refreshFailures.get(7).reason, /min relay fee/);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /RGB transfer not finished 7/);
});
