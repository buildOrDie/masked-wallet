// A collection's royalty on resale (2.32.17): the seller signs the price less it, the buyer pays it in one more output.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as btc from '@scure/btc-signer';
import { hex, base64 } from '@scure/base';
import { schnorr } from '@noble/curves/secp256k1';
import { royaltyOf, instantBuyVbytes, P2TR_SCRIPT } from '../src/rgb/swap.mjs';
import { swapParams } from '../src/dapp/requests.mjs';
import { withOutput } from '../src/rgb/LiteWallet.mjs';

const TR = `5120${'ab'.repeat(32)}`;

test('royaltyOf: up to 10% of the price, 330 sats at least, a segwit output', () => {
  assert.equal(royaltyOf(null, 100000), null);
  assert.equal(royaltyOf({ sats: '0' }, 100000), null);
  const r = royaltyOf({ sats: '5000', script: TR, address: 'bc1pexample' }, 100000);
  assert.equal(r.sats, 5000n); assert.equal(r.script, TR);
  assert.throws(() => royaltyOf({ sats: '10001', script: TR }, 100000), /above 10%/);
  assert.throws(() => royaltyOf({ sats: '300', script: TR }, 100000), /below 330/);
  assert.throws(() => royaltyOf({ sats: '5000', script: '76a914' + '00'.repeat(20) + '88ac' }, 100000), /address is not valid/);
  assert.throws(() => royaltyOf({ sats: '5000' }, 100000), /address is not valid/);
  // the seller only needs the amount
  assert.equal(royaltyOf({ sats: '5000' }, 100000, { needScript: false }).sats, 5000n);
  assert.throws(() => royaltyOf({ sats: '5k' }, 100000), /not valid/);
});

test('requests: a listing\'s and a purchase\'s royalty reach the wallet, checked', () => {
  const offer = { assetId: 'rgb:abcdefghijklmnop', amount: '1', priceSats: '100000' };
  const list = swapParams('rgbInstantList', { offerId: 'sw1', offer, market: 'https://rgb.maskedwallet.com', token: 'ab'.repeat(24), royalty: { sats: '5000' } });
  assert.deepEqual(list.royalty, { sats: '5000' });
  assert.throws(() => swapParams('rgbInstantList', { offerId: 'sw1', offer, market: 'https://rgb.maskedwallet.com', token: 'ab'.repeat(24), royalty: { sats: '20000' } }), /above 10%/);
  const listing = { psbt: 'cHNidP8=', consignment: 'AA==', templateTxid: 'aa'.repeat(32), royalty: { sats: '5000', script: TR, address: 'bc1p<b>x' } };
  const buy = swapParams('rgbInstantBuy', { offerId: 'sw1', offer, listing });
  assert.deepEqual(buy.listing.royalty, { sats: '5000', script: TR, address: 'bc1pbx' });
  assert.throws(() => swapParams('rgbInstantBuy', { offerId: 'sw1', offer, listing: { ...listing, royalty: { sats: '5000' } } }), /address is not valid/);
  // a listing without one: unchanged
  assert.equal(swapParams('rgbInstantBuy', { offerId: 'sw1', offer, listing: { ...listing, royalty: undefined } }).listing.royalty, undefined);
});

test('the royalty\'s output joins the purchase and the seller\'s SIGHASH_SINGLE signature stays valid', () => {
  const sk = btc.utils.randomPrivateKeyBytes(), sp = btc.p2tr(btc.utils.pubSchnorr(sk), undefined, btc.TEST_NETWORK);
  const bk = btc.utils.randomPrivateKeyBytes(), bp = btc.p2tr(btc.utils.pubSchnorr(bk), undefined, btc.TEST_NETWORK);
  const t = new btc.Transaction({ allowUnknownOutputs: true });
  t.addInput({ txid: 'aa'.repeat(32), index: 0, witnessUtxo: { script: bp.script, amount: 120000n }, tapInternalKey: bp.tapInternalKey });
  t.addInput({ txid: 'bb'.repeat(32), index: 1, witnessUtxo: { script: sp.script, amount: 330n }, tapInternalKey: sp.tapInternalKey, sighashType: btc.SigHash.SINGLE_ANYONECANPAY });
  t.addOutput({ script: hex.decode(`6a20${'11'.repeat(32)}`), amount: 0n });
  t.addOutput({ script: sp.script, amount: 95000n + 330n }); // the price less the royalty, plus the seller's coin
  t.addOutput({ script: bp.script, amount: 330n });
  t.addOutput({ script: bp.script, amount: 19000n });
  t.signIdx(sk, 1, [btc.SigHash.SINGLE_ANYONECANPAY]); t.finalizeIdx(1);
  const out = btc.Transaction.fromPSBT(base64.decode(withOutput(base64.encode(t.toPSBT()), TR, 5000n)), { allowUnknownOutputs: true });
  assert.equal(out.outputsLength, 5);
  assert.equal(hex.encode(out.getOutput(4).script), TR); assert.equal(out.getOutput(4).amount, 5000n);
  assert.deepEqual(out.getInput(1).finalScriptWitness, t.getInput(1).finalScriptWitness);
  out.signIdx(bk, 0); out.finalizeIdx(0);
  const v = btc.Transaction.fromRaw(out.extract(), { allowUnknownOutputs: true });
  const msg = v.preimageWitnessV1(1, [bp.script, sp.script], btc.SigHash.SINGLE_ANYONECANPAY, [120000n, 330n]);
  assert.ok(schnorr.verify(out.getInput(1).finalScriptWitness[0].slice(0, 64), msg, sp.tweakedPubkey));
  // sized with its output
  assert.ok(instantBuyVbytes(1, true, P2TR_SCRIPT, TR) - instantBuyVbytes(1, true) >= 43);
});
