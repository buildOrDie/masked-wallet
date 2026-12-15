import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WalletLog } from '../src/app/WalletLog.mjs';
import { RgbSettings } from '../src/ui/views/RgbViews.mjs';

const fakeConsole = () => {
  const seen = [];
  return { seen, log: (...a) => seen.push(['log', a]), info: (...a) => seen.push(['info', a]), warn: (...a) => seen.push(['warn', a]), error: (...a) => seen.push(['error', a]) };
};

test('wallet log: keeps only [MASKED] lines and still passes every call to the console', () => {
  const con = fakeConsole();
  const log = new WalletLog().install(con);
  con.info('[MASKED] gift accepted', 'abc123');
  con.warn('[MASKED] gift accept failed', 'abc123', 'not on chain yet');
  con.info('something else');
  con.info('[MASKED] mint post', { txid: 'abc', gift: true });
  assert.equal(con.seen.length, 4, 'console still gets every call');
  assert.equal(log.list.length, 3);
  assert.equal(log.lines()[0].text, 'mint post {"txid":"abc","gift":true}', 'newest first, objects as JSON, tag stripped');
  assert.equal(log.lines()[1].level, 'warn');
  assert.match(log.text(), /gift accepted abc123/);
});

test('wallet log: drops anything that looks like a secret, caps its size, installs once', () => {
  const con = fakeConsole();
  const log = new WalletLog(5).install(con);
  new WalletLog().install(con); // a second install is ignored
  con.info('[MASKED] restored from recovery phrase word list');
  con.info('[MASKED] key tprv8ZgxMBicQKsPd');
  assert.equal(log.list.length, 0);
  for (let i = 0; i < 9; i++) con.info(`[MASKED] line ${i}`);
  assert.equal(log.list.length, 5);
  assert.equal(log.lines()[0].text, 'line 8');
  assert.equal(con.seen.length, 11, 'wrapped once: no double calls');
  log.clear();
  assert.equal(log.list.length, 0);
});

test('wallet log panel: empty, then lines escaped with copy and clear', async () => {
  const { walletLog } = await import('../src/app/WalletLog.mjs');
  walletLog.clear();
  assert.match(RgbSettings.log(), /Nothing yet\./);
  walletLog.add('info', ['[MASKED] claim <b>x</b>']);
  const html = RgbSettings.log();
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/, 'log text is escaped');
  assert.match(html, /data-wlog="copy"/);
  assert.match(html, /data-wlog="clear"/);
  assert.match(html, /translate="no"/);
  walletLog.clear();
});
