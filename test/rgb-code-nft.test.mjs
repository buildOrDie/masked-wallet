import test from 'node:test';
import assert from 'node:assert/strict';
import { WalletRgb, LAUNCHPADS } from '../src/rgb/WalletRgb.mjs';

test('RGB code NFT: runs on the launchpad\'s /api/nft-render page, the program in the fragment, never in the wallet', () => {
  const code = '<canvas id=c></canvas><script src="/content/1b9ce42bi0"></script><script>PC(c,"masked-1")</script>';
  const url = WalletRgb.prototype.nftCodeUrl.call({ profile: { id: 'public' } }, code);
  assert.ok(url.startsWith(`${LAUNCHPADS.public}/api/nft-render#`));
  const frag = url.split('#')[1];
  assert.ok(/^[A-Za-z0-9_-]+$/.test(frag), 'base64url, nothing to escape');
  assert.equal(Buffer.from(frag, 'base64url').toString(), code);
  assert.ok(WalletRgb.prototype.nftCodeUrl.call({ profile: { id: 'mainnet' } }, code).startsWith(`${LAUNCHPADS.mainnet}/api/nft-render#`));
  assert.equal(WalletRgb.prototype.nftCodeUrl.call({ profile: { id: 'regtest' } }, code), '', 'no launchpad: not shown');
  assert.equal(WalletRgb.prototype.nftCodeUrl.call({ profile: { id: 'public' } }, ''), '');
});

test('RGB NFT files: one not readable yet is asked again on a later screen, up to 10 times', async () => {
  const renders = [], timers = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { timers.push(fn); return 0; };
  try {
    let ready = false, asked = 0;
    const self = Object.assign(Object.create(WalletRgb.prototype), {
      codes: new Map(), fileTries: new Map(), app: { render: () => renders.push(1) },
      service: { nftCode: async () => { asked++; return ready ? '<canvas></canvas>' : null; } },
    });
    const nft = { files: [{ digest: 'a'.repeat(64), mime: 'text/html' }] };
    assert.equal(self.nftCode(nft), null);
    await new Promise((r) => real(r, 0));
    assert.equal(timers.length, 1, 'a redraw is planned');
    assert.equal(self.nftCode(nft), null, 'asked again');
    ready = true;
    await new Promise((r) => real(r, 0));
    assert.equal(asked, 2);
    assert.equal(self.nftCode(nft), '<canvas></canvas>', 'shown once ready');
    // never readable: stops after 10 tries
    const other = { files: [{ digest: 'b'.repeat(64), mime: 'text/html' }] };
    self.service.nftCode = async () => null;
    for (let i = 0; i < 15; i++) { self.nftCode(other); await new Promise((r) => real(r, 0)); }
    assert.equal(timers.length, 1 + 10);
  } finally { globalThis.setTimeout = real; }
});
