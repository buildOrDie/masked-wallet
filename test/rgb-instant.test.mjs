// Instant (pre-signed) RGB listings: the seller signs once, a buyer completes it with the seller offline. Stand-in
// engine and block server; the signature and PSBT checks themselves are Rust (engine/masked-swap.patch).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiteWallet, outspendCacheClear } from '../src/rgb/LiteWallet.mjs';
import { exactCoinFor, freeSellerCoinFor, b64, unb64 } from '../src/rgb/swap.mjs';
import { giftSatsOf } from '../src/dapp/ApprovalController.mjs';

const ASSET = 'rgb:2dkSTbr-jFhznbPmo-TQ3Kdm9-SWcFsJA-bFZa5Ef-Q8Fy8oo';
const T = (c) => c.repeat(64);
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
const unspent = (c, vout, allocs, sats = 1000) => ({ utxo: { colorable: true, outpoint: { txid: T(c), vout }, btcAmount: sats }, rgbAllocations: allocs });
const tok = (n, assetId = ASSET, settled = true) => ({ assetId, settled, assignment: { Fungible: n } });

test('exactCoinFor: only an output holding exactly the amount of this one asset, settled', () => {
  const list = [
    unspent('a', 0, [tok(600)]),
    unspent('b', 0, [tok(500), tok(5, 'rgb:otherAsset000000000')]),
    unspent('c', 0, [tok(500, ASSET, false)]),
    unspent('d', 1, [tok(300), tok(200)]),
  ];
  assert.equal(exactCoinFor(list, ASSET, 500)?.outpoint, `${T('d')}:1`, 'two allocations of the same asset adding up count');
  assert.equal(exactCoinFor(list, ASSET, 500, new Set([`${T('d')}:1`])), null, 'a reserved output is skipped');
  assert.equal(exactCoinFor(list, ASSET, 600)?.outpoint, `${T('a')}:0`);
  assert.equal(freeSellerCoinFor(list, ASSET, 550, new Set([`${T('a')}:0`])), null, 'normal swaps never take an Instant output');
});

function fakeLib(net) {
  const WasmWallet = {
    newSwapPsbt: (ins, outs) => JSON.stringify({ ins: ins.map((i) => i.outpoint), outs }),
    psbtTxid: () => T('7'),
    witnessSealScript: (inv) => `5120seal${inv.slice(-4)}`,
    presignedListingInfo: (p) => { if (String(p).startsWith('signed:')) return {}; if (String(p).startsWith('old:')) throw new Error('old layout'); const j = JSON.parse(p); if (!j.sig) throw new Error('the seller\'s signature is not valid'); return j.info; },
    presignedBuyPsbt: (tpl, ins, seal, change, sellerTx) => JSON.stringify({ tpl: JSON.parse(tpl), ins, seal, change, sellerTx }),
    checkPresignedFinal: (tpl, hexTx, seal) => { const j = JSON.parse(hexTx); if (j.seal !== seal) throw new Error('the seal does not pay the buyer'); return T('f'); },
    completePresignedConsignment: (bytes, tt, hexTx) => enc({ ...JSON.parse(new TextDecoder().decode(bytes)), final: true, tx: String(hexTx).slice(0, 40) }),
    // co-signed claims: the template comes without the seller's signature, the claimer's transaction too
    cosignedListingInfo: (p) => { const j = JSON.parse(p); if (j.sig) throw new Error('a co-signed claim comes without the seller\'s signature'); return j.info; },
    psbtExtractHexCosigned: (p) => JSON.stringify({ seal: JSON.parse(p).seal, partial: true }),
    checkCosignedPartial: (tpl, hexTx, seal) => { const j = JSON.parse(hexTx); if (!j.partial || j.seal !== seal) throw new Error('the seal does not pay the buyer'); return T('f'); },
  };
  class WasmInvoice { constructor(i) { this.i = i; } invoiceData() { return { recipientId: 'rid', network: 'signet', transportEndpoints: [] }; } free() {} }
  return { WasmWallet, WasmInvoice, inspectSwapConsignment: (bytes, txid, network, vout) => ({ ...JSON.parse(new TextDecoder().decode(bytes)), vout, txid }), net };
}

function wallet({ name, rgb = [], coins = [], lib, chain }) {
  const w = new LiteWallet(lib, { network: 'signet', indexerUrl: 'https://esplora.test', transportEndpoint: 'https://proxy.iriswallet.com/0.2/json-rpc', mnemonic: 'x', dataDir: name });
  const log = [];
  let n = 0;
  w.w = {
    listUnspents: () => rgb, listUnspentsVanilla: async () => coins, sync: async () => {}, flush: async () => {}, getAddress: async () => 'tb1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsxv7y8h',
    witnessReceive: () => ({ invoice: `rgb:inv-${name}-${++n}abcd`, recipientId: `rid${n}`, expirationTimestamp: 1, batchTransferIdx: n }),
    listAssets: () => ({}), listTransfers: () => [], rotateAddress: () => {},
    colorSwap: async (online, psbt, assetId, amount, rid, vout) => { log.push(['colorSwap', JSON.parse(psbt).ins, String(amount), vout]); return psbt; },
    signPsbt: (p) => p,
    sendEnd: async () => { log.push(['sendEnd']); return { txid: T('5') }; },
    presignSale: async (online, assetId, amount, outpoint, payout, price) => { log.push(['presign', outpoint, String(amount), String(price)]); log.push(['payout', payout]); return { psbt: `signed:${outpoint}`, consignment: [1, 2, 3], templateTxid: T('6'), sellerOutpoint: outpoint, sellerSats: 1000 }; },
    setReservedOutpoints: (l) => { log.push(['reserve', [...l].sort()]); },
    markOutpointSpent: (op) => { log.push(['spent', op]); return true; },
    postOwnConsignment: async (url, rid, bytes, txid, vout) => { log.push(['post', rid, txid, vout, JSON.parse(new TextDecoder().decode(bytes)).final]); },
  };
  w.online = { id: 1 };
  w.outpointInfo = async (op) => chain.outs[op] || (() => { throw new Error(`no ${op}`); })();
  w.ownScript = async () => '5120own';
  w.coloredScript = () => '5120rgb'; // the RGB side's script (NFTs go there)
  w.extractHex = (p) => JSON.stringify({ seal: JSON.parse(p).seal });
  const mem = {};
  const store = { get: (k) => mem[k] || null, set: (k, v) => { mem[k] = v; }, del: (k) => { delete mem[k]; }, all: () => mem };
  w.ownOutputWaitMs = 30; // the fake engine never lists a move's change: don't wait 45 s for it
  w.spendCheckMs = 0; outspendCacheClear(); // each test asks the fake chain afresh
  return { w, store, mem, log };
}
function fakeChain() {
  const chain = { outs: {}, spends: {}, posted: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url).replace('https://esplora.test', '');
    let q;
    if (init.method === 'POST' && u === '/tx') {
      if (chain.reject) return new Response(chain.reject, { status: 400 });
      chain.posted.push(init.body); return new Response(T('f'));
    }
    // a transaction is known once something was broadcast (enough for these tests)
    // electrs: /status says {"confirmed":false} even for an unknown transaction; /hex is 404 until it has it
    if (/^\/tx\/[^/]+\/status$/.test(u)) return Response.json({ confirmed: false });
    if (/^\/tx\/[^/]+\/hex$/.test(u)) return chain.posted.length ? new Response('0200000001abcdef0123456789') : new Response('Transaction not found', { status: 404 });
    if ((q = /^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(u))) return Response.json(chain.spends[`${q[1]}:${q[2]}`] || { spent: false });
    return new Response('not found', { status: 404 });
  };
  return chain;
}

test('seller: an exact output is signed at once and reserved; a sale on chain is noticed', async () => {
  const chain = fakeChain();
  const coin = `${T('a')}:0`;
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('a', 0, [tok(500)])] });
  const v = await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2, market: 'https://maskedwallet.com', token: 'ab'.repeat(24) }, s.store);
  assert.equal(v.stage, 'ready');
  assert.equal(v.sellerOutpoint, coin);
  assert.equal(v.consignment, b64(Uint8Array.from([1, 2, 3])));
  assert.deepEqual(s.log.find((x) => x[0] === 'presign'), ['presign', coin, '500', '20000']);
  assert.deepEqual(s.log.findLast((x) => x[0] === 'reserve'), ['reserve', [coin]]);
  assert.equal(s.mem.sw0123456789ab.market, 'https://maskedwallet.com', 'kept to publish later');
  // listing again returns the same signed listing
  assert.equal((await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000' }, s.store)).psbt, v.psbt);
  assert.equal(s.log.filter((x) => x[0] === 'presign').length, 1);

  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), [], 'not bought yet');
  chain.spends[coin] = { spent: true, txid: T('f') };
  const ch = await s.w.instantProgress(s.store, s.store.all());
  assert.deepEqual(ch, [{ offerId: 'sw0123456789ab', stage: 'sold', txid: T('f') }]);
  assert.deepEqual(s.log.find((x) => x[0] === 'spent'), ['spent', coin], 'the sold output leaves the balance');
  assert.deepEqual(s.log.findLast((x) => x[0] === 'reserve'), ['reserve', []]);
  assert.equal(s.mem.sw0123456789ab.psbt, undefined, 'the signed listing is forgotten once sold');
});

test('seller: tokens sharing an output move first, then the listing is signed; cancel moves it again', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('b', 0, [tok(800)])];
  const coins = [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb, coins });
  const v = await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 }, s.store);
  assert.equal(v.stage, 'moving'); assert.equal(v.txid, T('5'));
  const [, ins, amount, vout] = s.log.find((x) => x[0] === 'colorSwap');
  assert.deepEqual(ins, [from, fee]); assert.equal(amount, '500'); assert.equal(vout, 1);
  const moved = `${T('5')}:1`;
  assert.deepEqual(s.log.findLast((x) => x[0] === 'reserve'), ['reserve', [moved]], 'the new output is promised before it settles');
  // not settled yet: nothing to sign
  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), []);
  // settled: the moved output holds exactly 500, the rest went back elsewhere
  rgb.splice(0, 1, unspent('5', 1, [tok(500)]), unspent('9', 0, [tok(300)]));
  const ch = await s.w.instantProgress(s.store, s.store.all());
  assert.equal(ch[0].stage, 'ready'); assert.equal(ch[0].sellerOutpoint, moved);
  // cancel: moves the signed output to a fresh one (a transaction), then the cancel is noticed on chain
  chain.outs[moved] = { sats: 1000, script: '5120rgb', tx: 'cc' };
  // the move spent the first fee coin: the cancel pays from another one (never the one just spent)
  const fee2 = `${T('e')}:2`;
  chain.outs[fee2] = { sats: 5000, script: '5120btc', tx: 'ee' };
  coins.push({ outpoint: fee2, txout: { value: 5000 }, is_spent: false });
  const c = await s.w.instantCancel({ offerId: 'sw0123456789ab', feeRate: 2 }, s.store);
  assert.equal(c.stage, 'cancelling');
  assert.deepEqual(s.log.filter((x) => x[0] === 'colorSwap').at(-1)[1], [moved, fee2]);
  assert.deepEqual(s.log.findLast((x) => x[0] === 'reserve'), ['reserve', []]);
  chain.spends[moved] = { spent: true, txid: T('5') };
  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), [{ offerId: 'sw0123456789ab', stage: 'cancelled', txid: T('5') }]);
});

test('buyer: checks price, signature, output, tokens; pays, broadcasts, hands the transfer to the wallet', async () => {
  const chain = fakeChain();
  const seller = `${T('a')}:0`, coin = `${T('d')}:1`;
  chain.outs[seller] = { sats: 1000, script: '5120sell' };
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: true, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 500 })), templateTxid: T('6') };
  const offer = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', state: 'OPEN' };
  const mk = () => wallet({ name: 'buyer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });

  const b = mk();
  const r = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.equal(r.txid, T('f'));
  assert.equal(chain.posted.length, 1, 'broadcast once');
  assert.deepEqual(b.log.find((x) => x[0] === 'post'), ['post', 'rid1', T('f'), 2, true], 'the completed transfer, for its own invoice, seal output 2');
  assert.equal(b.mem[offer.offerId].posted, true);
  assert.equal((await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing }, b.store)).txid, T('f'));
  assert.equal(chain.posted.length, 1, 'a retry never pays twice');

  // refusals: nothing is paid
  const cases = [
    [{ ...listing, psbt: JSON.stringify({ sig: false, info }) }, offer, /signature is not valid/],
    [listing, { ...offer, priceSats: '19000' }, /signed price/],
    [{ ...listing, consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 499 })) }, offer, /gives you 499/],
    [{ ...listing, consignment: b64(enc({ valid: true, contractId: 'rgb:otherAsset000000000', sealAmount: 500 })) }, offer, /another token/],
    [{ ...listing, templateTxid: T('0') }, offer, /does not match/],
  ];
  for (const [l, o, msg] of cases) {
    const x = mk(); const before = chain.posted.length;
    await assert.rejects(x.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer: o, listing: l, feeRate: 2 }, x.store), msg);
    assert.equal(chain.posted.length, before);
  }
  // bought or cancelled already
  chain.spends[seller] = { spent: true, txid: T('e') };
  const y = mk();
  await assert.rejects(y.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, y.store), /just bought/);
});

test('co-signed claim: signed without the seller, nothing broadcast; once the launchpad sent it, the transfer is handed over', async () => {
  const chain = fakeChain();
  const seller = `${T('a')}:0`, coin = `${T('d')}:1`;
  chain.outs[seller] = { sats: 1000, script: '5120sell' };
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: false, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 1 })), templateTxid: T('6'), cosign: true };
  const offer = { offerId: 'c0123456789ab', assetId: ASSET, amount: '1', priceSats: '20000', state: 'OPEN' };
  const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
  const r = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.equal(r.txid, T('f'));
  assert.equal(JSON.parse(r.cosign.tx).partial, true, 'the claimer\'s part, for the launchpad');
  assert.equal(chain.posted.length, 0, 'the claimer never broadcasts it: only the launchpad can complete it');
  assert.equal(b.mem[offer.offerId].cosign, true);
  // a second tap: the same signed claim, nothing new
  assert.equal((await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing }, b.store)).cosign.tx, r.cosign.tx);
  // not sent yet: nothing handed over
  assert.equal(await b.w.instantPost(offer.offerId, b.store), false);
  assert.equal(b.log.filter((x) => x[0] === 'post').length, 0);
  // the launchpad co-signed and sent it: the transfer goes with the whole transaction, from the block server
  chain.posted.push('the launchpad\'s broadcast');
  assert.equal(await b.w.instantPost(offer.offerId, b.store), true);
  const post = b.log.find((x) => x[0] === 'post');
  assert.deepEqual(post.slice(0, 4), ['post', 'rid1', T('f'), 2]);
  assert.equal(b.mem[offer.offerId].posted, true);
  // a plain market listing can't come unsigned, and a claim's template can't come signed
  const x = wallet({ name: 'x', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
  await assert.rejects(x.w.instantBuy({ offerId: 'other', network: 'Signet', offer: { ...offer, offerId: 'other' }, listing: { ...listing, cosign: undefined }, feeRate: 2 }, x.store), /signature is not valid/);
  await assert.rejects(x.w.instantBuy({ offerId: 'other2', network: 'Signet', offer: { ...offer, offerId: 'other2' }, listing: { ...listing, psbt: JSON.stringify({ sig: true, info }) }, feeRate: 2 }, x.store), /without the seller/);
});

test('co-signed claim never sent by the launchpad: given up after 30 minutes, nothing paid', async () => {
  const chain = fakeChain();
  const seller = `${T('a')}:0`, coin = `${T('d')}:1`;
  chain.outs[seller] = { sats: 1000, script: '5120sell' };
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: false, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 1 })), templateTxid: T('6'), cosign: true };
  const offer = { offerId: 'c0123456789ac', assetId: ASSET, amount: '1', priceSats: '20000', state: 'OPEN' };
  const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
  await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  b.mem[offer.offerId].at -= 31 * 60_000;
  assert.equal(await b.w.instantPost(offer.offerId, b.store), false);
  assert.match(b.mem[offer.offerId].failed, /never completed this claim: nothing was paid/);
});

test('a launchpad claim minted by this wallet: built, minted and signed here, nothing broadcast; the NFT taken in once the launchpad sent it', async () => {
  const chain = fakeChain();
  const coin = `${T('d')}:1`, claimCoin = `${T('e')}:1`;
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  chain.outs[claimCoin] = { sats: 1000, script: '5120' + 'cc'.repeat(32), tx: 'ee' };
  const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
  let built = null; const adopted = [];
  const make = b.w.lib.WasmWallet.newSwapPsbt;
  b.w.lib.WasmWallet.newSwapPsbt = (ins, outs) => { built = { ins, outs }; return make(ins, outs); };
  Object.assign(b.w.w, {
    coloredAddress: () => 'tb1pdt26ymk4j6qf0lmhhsvcfru4ma83kefwecqqay3hmzsvuyfc3feq3efjan',
    udaGenesisFor: (ticker, name, details, precision, media, mime, atts, txid, vout) => { assert.equal(vout, 3); assert.equal(txid, T('7')); return { assetId: 'rgb:minted-here-aaaaaaaaaaaaa', consignment: new TextEncoder().encode(`genesis:${name}:${media.length}:${atts.length}`) }; },
    adoptUdaGenesis: (g, files) => { if (!chain.synced) throw new Error('the claim\'s output isn\'t in this wallet yet: try again after the next refresh'); adopted.push([new TextDecoder().decode(g), files.length]); return {}; },
  });
  const listing = { mint: {
    recipe: { ticker: 'FROG', name: 'Frogs #4', details: 'Hat: Cap', precision: 0 },
    media: { mime: 'image/png', data: b64(new Uint8Array([137, 80, 78, 71, 1])) },
    attachments: [{ mime: 'application/json', data: b64(new TextEncoder().encode('{"traits":{"Hat":"Cap"}}')) }],
    coin: { outpoint: claimCoin, sats: 1000, script: '5120' + 'cc'.repeat(32) },
    payout: { script: '5120' + 'aa'.repeat(32), sats: 2000 }, back: { script: '5120' + 'cc'.repeat(32), sats: 1000 }, sealVout: 3, sealSats: 330,
  } };
  const offer = { offerId: 'c0123456789aa', amount: '1', priceSats: '2000', state: 'OPEN' };
  const r = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.equal(r.txid, T('7'));
  assert.equal(r.assetId, 'rgb:minted-here-aaaaaaaaaaaaa');
  assert.equal(new TextDecoder().decode(unb64(r.mint.genesis)), 'genesis:Frogs #4:5:1');
  // the claim: this wallet's coin first, the launchpad's claim coin second; the price, the coin back, the NFT's output
  assert.deepEqual(built.ins.map((i) => i.outpoint), [coin, claimCoin]);
  assert.deepEqual(built.outs.slice(0, 3).map((o) => [o.script, o.sats]), [['5120' + 'aa'.repeat(32), 2000], ['5120' + 'cc'.repeat(32), 1000], [built.outs[2].script, 330]]);
  assert.match(built.outs[2].script, /^5120/);
  assert.equal(chain.posted.length, 0, 'nothing goes out from the wallet: the launchpad signs last');
  // asked again (a reload): the same claim
  assert.equal((await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing }, b.store)).mint.tx, r.mint.tx);
  // a claim that pays another price is refused
  await assert.rejects(b.w.instantBuy({ offerId: 'c0123456789ab', network: 'Signet', offer: { ...offer, offerId: 'c0123456789ab', priceSats: '1500' }, listing }, b.store), /another amount than its price/);
  // not sent yet: nothing taken in
  assert.equal(await b.w.instantPost(offer.offerId, b.store), false);
  // sent by the launchpad, the output not synced yet: later
  chain.posted.push('the launchpad\'s broadcast');
  assert.equal(await b.w.instantPost(offer.offerId, b.store), false);
  chain.synced = true;
  assert.equal(await b.w.instantPost(offer.offerId, b.store), true);
  assert.deepEqual(adopted, [['genesis:Frogs #4:5:1', 2]]);
  assert.equal(b.mem[offer.offerId].posted, true);
  assert.equal(b.mem[offer.offerId].genesis, undefined, 'its files and contract aren\'t kept twice');
});

test('a collection whose NFTs carry their picture inside: minted with it by an engine that can; an older one is stopped before signing', async () => {
  const setupClaim = (engine) => {
    const chain = fakeChain();
    const coin = `${T('d')}:1`, claimCoin = `${T('e')}:1`;
    chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
    chain.outs[claimCoin] = { sats: 1000, script: '5120' + 'cc'.repeat(32), tx: 'ee' };
    const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
    Object.assign(b.w.w, { coloredAddress: () => 'tb1pdt26ymk4j6qf0lmhhsvcfru4ma83kefwecqqay3hmzsvuyfc3feq3efjan', adoptUdaGenesis: () => ({}) }, engine);
    const listing = { mint: {
      recipe: { ticker: 'WIZ', name: 'SecretWiz #2813', details: 'Hat: Lunar Antennae', precision: 0, preview: true },
      media: { mime: 'image/png', data: b64(new Uint8Array([137, 80, 78, 71, 9])) }, attachments: [],
      coin: { outpoint: claimCoin, sats: 1000, script: '5120' + 'cc'.repeat(32) },
      payout: { script: '5120' + 'aa'.repeat(32), sats: 2000 }, back: { script: '5120' + 'cc'.repeat(32), sats: 1000 }, sealVout: 3, sealSats: 330,
    } };
    return { b, chain, listing, offer: { offerId: 'c0123456789ac', amount: '1', priceSats: '2000', state: 'OPEN' } };
  };
  // an engine from before 2.32.14: told to update, nothing signed or posted
  const old = setupClaim({ udaGenesisFor: () => { throw new Error('must not mint'); } });
  await assert.rejects(old.b.w.instantBuy({ offerId: old.offer.offerId, network: 'Signet', offer: old.offer, listing: old.listing, feeRate: 2 }, old.b.store), /carry their picture inside: update MASKED/);
  assert.equal(old.chain.posted.length, 0);
  // an engine that can: asked to put the picture inside
  const calls = [];
  const now = setupClaim({ udaPreview: () => undefined, udaGenesisFor: (...a) => { calls.push(a); return { assetId: 'rgb:wiz-2813-aaaaaaaaaaaaaaa', consignment: new Uint8Array([1]) }; } });
  await now.b.w.instantBuy({ offerId: now.offer.offerId, network: 'Signet', offer: now.offer, listing: now.listing, feeRate: 2 }, now.b.store);
  assert.equal(calls.length, 1); assert.equal(calls[0].length, 10); assert.equal(calls[0][9], true);
  // and a plain collection's NFT is minted as before (no tenth argument)
  const plain = setupClaim({ udaPreview: () => undefined, udaGenesisFor: (...a) => { calls.push(a); return { assetId: 'rgb:wiz-1-aaaaaaaaaaaaaaaaaa', consignment: new Uint8Array([1]) }; } });
  delete plain.listing.mint.recipe.preview;
  await plain.b.w.instantBuy({ offerId: plain.offer.offerId, network: 'Signet', offer: plain.offer, listing: plain.listing, feeRate: 2 }, plain.b.store);
  assert.equal(calls[1].length, 9);
});

test('a batch mint: several NFTs minted by this wallet in one claim, each on its own output; taken in one by one, going on after a refresh halfway', async () => {
  const chain = fakeChain();
  const coin = `${T('d')}:1`, claimCoin = `${T('e')}:1`;
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  chain.outs[claimCoin] = { sats: 1000, script: '5120' + 'cc'.repeat(32), tx: 'ee' };
  const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
  let built = null; const minted = [], adopted = []; let failOnce = true;
  const make = b.w.lib.WasmWallet.newSwapPsbt;
  b.w.lib.WasmWallet.newSwapPsbt = (ins, outs) => { built = { ins, outs }; return make(ins, outs); };
  Object.assign(b.w.w, {
    coloredAddress: () => 'tb1pdt26ymk4j6qf0lmhhsvcfru4ma83kefwecqqay3hmzsvuyfc3feq3efjan',
    udaGenesisFor: (ticker, name, details, precision, media, mime, atts, txid, vout) => { minted.push([name, vout]); return { assetId: `rgb:${name.replace(/\W/g, '')}-aaaaaaaaaaaa`, consignment: new TextEncoder().encode(`genesis:${name}:${vout}`) }; },
    adoptUdaGenesis: (g) => {
      const t = new TextDecoder().decode(g);
      // the second one isn't known yet the first time: a refresh goes on from there, without the first one again
      if (t.endsWith(':4') && failOnce) { failOnce = false; throw new Error('the claim\'s output isn\'t in this wallet yet: try again after the next refresh'); }
      adopted.push(t); return {};
    },
  });
  const nft = (n, i) => ({ recipe: { ticker: 'NOGS', name: `Noggles #${n}`, details: null, precision: 0 }, media: { mime: 'image/png', data: b64(new Uint8Array([137, 80, 78, 71, n])) }, attachments: [], sealVout: 3 + i });
  const nfts = [7, 21, 300].map(nft);
  const listing = { mint: {
    recipe: nfts[0].recipe, media: nfts[0].media, attachments: [], nfts,
    coin: { outpoint: claimCoin, sats: 1000, script: '5120' + 'cc'.repeat(32) },
    payout: { script: '5120' + 'aa'.repeat(32), sats: 6000 }, back: { script: '5120' + 'cc'.repeat(32), sats: 1000 }, sealVout: 3, sealSats: 330,
  } };
  const offer = { offerId: 'c0123456789ba', amount: '3', priceSats: '6000', state: 'OPEN' };
  const r = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.deepEqual(minted, [['Noggles #7', 3], ['Noggles #21', 4], ['Noggles #300', 5]]);
  assert.equal(r.mint.geneses.length, 3); assert.equal(r.assetIds.length, 3);
  assert.equal(r.mint.genesis, r.mint.geneses[0]);
  // the price once, the coin back, three NFT outputs
  assert.deepEqual(built.outs.slice(0, 5).map((o) => o.sats), [6000, 1000, 330, 330, 330]);
  assert.equal(chain.posted.length, 0);
  // the same NFT twice, or an output out of order: refused
  await assert.rejects(b.w.instantBuy({ offerId: 'c0123456789bb', network: 'Signet', offer: { ...offer, offerId: 'c0123456789bb' }, listing: { mint: { ...listing.mint, nfts: [nfts[0], { ...nfts[0], sealVout: 4 }] } } }, b.store), /same NFT twice/);
  await assert.rejects(b.w.instantBuy({ offerId: 'c0123456789bc', network: 'Signet', offer: { ...offer, offerId: 'c0123456789bc' }, listing: { mint: { ...listing.mint, nfts: [nfts[1], nfts[0]] } } }, b.store), /output MASKED doesn't make/);
  chain.posted.push('the launchpad\'s broadcast'); chain.synced = true;
  assert.equal(await b.w.instantPost(offer.offerId, b.store), false, 'the second NFT not known yet');
  assert.equal(b.mem[offer.offerId].adopted, 1);
  assert.equal(await b.w.instantPost(offer.offerId, b.store), true);
  assert.deepEqual(adopted, ['genesis:Noggles #7:3', 'genesis:Noggles #21:4', 'genesis:Noggles #300:5']);
  assert.equal(b.mem[offer.offerId].batch, undefined);
});

test('without the listing engine, Instant calls say MASKED needs an update', async () => {
  const w = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  w.w = {}; w.online = {};
  await assert.rejects(w.instantList({ offerId: 'a', assetId: ASSET, amount: '1', priceSats: '1000' }, {}), /Instant listings/);
  await assert.rejects(w.instantBuy({ offerId: 'a', offer: {} }, {}), /Instant listings/);
});

test('extractHex: a finalized PSBT with an OP_RETURN and a SIGHASH_SINGLE|ANYONECANPAY input becomes the raw transaction', async () => {
  const btc = await import('@scure/btc-signer');
  const { base64, hex } = await import('@scure/base');
  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
  const p2tr = new Uint8Array([0x51, 0x20, ...hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')]);
  tx.addInput({ txid: T('a'), index: 0, witnessUtxo: { script: p2tr, amount: 1000n } });
  tx.addInput({ txid: T('b'), index: 1, witnessUtxo: { script: p2tr, amount: 30000n } });
  tx.addOutput({ script: p2tr, amount: 21000n });
  tx.addOutput({ script: new Uint8Array([0x6a, 0x20, ...new Uint8Array(32).fill(9)]), amount: 0n });
  tx.addOutput({ script: p2tr, amount: 1000n });
  tx.updateInput(0, { finalScriptWitness: [new Uint8Array(65).fill(0x83)] }, true);
  tx.updateInput(1, { finalScriptWitness: [new Uint8Array(64).fill(1)] }, true);
  const w = new LiteWallet({ WasmWallet: {} }, { network: 'signet', indexerUrl: 'x', transportEndpoint: 'https://p', mnemonic: 'x', dataDir: 'd' });
  const out = w.extractHex(base64.encode(tx.toPSBT()));
  const back = btc.Transaction.fromRaw(hex.decode(out), { allowUnknownOutputs: true });
  assert.equal(back.inputsLength, 2); assert.equal(back.outputsLength, 3);
  assert.equal(hex.encode(back.getInput(0).finalScriptWitness[0]).slice(-2), '83');
});

test('Instant purchases and moves put 330 sats on the seal (taproot dust), the four-step swaps keep 1,000', async () => {
  const { INSTANT_SEAL_SATS, SEAL_SATS } = await import('../src/rgb/swap.mjs');
  assert.equal(INSTANT_SEAL_SATS, 330);
  assert.equal(SEAL_SATS, 1000);
});

test('assetList: every token held, with the most one offer can sell, leaving out outputs promised to Instant listings', async () => {
  const lib = fakeLib();
  const s = wallet({ name: 'seller', lib, chain: fakeChain(), rgb: [unspent('a', 0, [tok(500)]), unspent('b', 0, [tok(200)]), unspent('c', 0, [tok(9, 'rgb:otherAsset000000000')])] });
  s.w.listAssets = async () => ({ nia: [{ assetId: ASSET, ticker: 'PIZZA', name: 'Pizza', precision: 0, balance: { spendable: 700 } }, { assetId: 'rgb:otherAsset000000000', ticker: 'X', name: 'X', precision: 2, balance: { spendable: 9 } }, { assetId: 'rgb:emptyAsset000000000', ticker: 'E', name: 'E', precision: 0, balance: { spendable: 0 } }], ifa: [] });
  s.w.reserve([`${T('a')}:0`]);
  const list = await s.w.assetList();
  assert.deepEqual(list.map((x) => [x.ticker, x.spendable, x.max]), [['PIZZA', '700', '200'], ['X', '9', '9']]);
});

test('a listing signed in an older layout is flagged once, so the seller cancels and lists again', async () => {
  const s = wallet({ name: 'seller', lib: fakeLib(), chain: fakeChain() });
  s.store.set('sw0123456789ab', { role: 'seller', stage: 'ready', psbt: 'old:x', coin: `${T('a')}:0`, assetId: ASSET, amount: '1', priceSats: '1000' });
  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), [{ offerId: 'sw0123456789ab', stage: 'outdated' }]);
  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), [], 'said once');
});

test('payCoinsFor: a confirmed coin first, else unconfirmed change, else several coins with their extra fee', async () => {
  const { payCoinsFor } = await import('../src/rgb/swap.mjs');
  const c = (ch, sats) => ({ outpoint: `${T(ch)}:0`, txout: { value: sats }, is_spent: false });
  const confirmed = [c('1', 3000)], all = [c('1', 3000), c('2', 9000), c('3', 4000)];
  assert.deepEqual(payCoinsFor(confirmed, all, 2000n).coins.map((x) => x.outpoint), [`${T('1')}:0`], 'the confirmed one is enough');
  assert.deepEqual(payCoinsFor(confirmed, all, 5000n).coins.map((x) => x.outpoint), [`${T('2')}:0`], 'unconfirmed change, one coin');
  const two = payCoinsFor(confirmed, all, 11000n, 100n);
  assert.deepEqual(two.coins.map((x) => x.outpoint), [`${T('2')}:0`, `${T('3')}:0`]); assert.equal(two.total, 13000n);
  assert.equal(payCoinsFor(confirmed, all, 15700n, 100n).coins.length, 3, 'all three, counting two extra inputs');
  assert.equal(payCoinsFor(confirmed, all, 15800n, 100n), null, 'not enough once the extra inputs pay their fee');
});

test('buyer: pays with two coins when one is not enough', async () => {
  const chain = fakeChain();
  const seller = `${T('a')}:0`, c1 = `${T('d')}:1`, c2 = `${T('e')}:0`;
  chain.outs[seller] = { sats: 1000, script: '5120sell', tx: 'a0' };
  chain.outs[c1] = { sats: 15000, script: '5120buy', tx: 'dd' };
  chain.outs[c2] = { sats: 9000, script: '5120buy', tx: 'ee' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: true, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 500 })), templateTxid: T('6') };
  const offer = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', state: 'OPEN' };
  const b = wallet({ name: 'buyer', lib: fakeLib(), chain, coins: [{ outpoint: c1, txout: { value: 15000 }, is_spent: false }, { outpoint: c2, txout: { value: 9000 }, is_spent: false }] });
  let built;
  b.w.lib.WasmWallet.presignedBuyPsbt = (tpl, ins, seal, change, sellerTx) => { built = { ins, change, sellerTx }; return JSON.stringify({ seal }); };
  await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.deepEqual(built.ins.map((i) => i.outpoint), [c1, c2]);
  assert.equal(built.sellerTx, 'a0', 'the seller\'s transaction goes with it: the engine signs only with it');
  // 24000 in − 20000 price − 330 seal − the fee for the real size (3 inputs, 4 outputs) at 2 sat/vB
  const { txVbytes, OPRET_SCRIPT, P2TR_SCRIPT } = await import('../src/rgb/swap.mjs');
  const vb = txVbytes(['5120sell', '5120buy', '5120buy'], [OPRET_SCRIPT, info.payoutScript || P2TR_SCRIPT, P2TR_SCRIPT, P2TR_SCRIPT]);
  assert.equal(built.change.sats, 24000 - 20000 - 330 - Math.ceil(2 * vb));
});

test('the consignment check is read whichever way the engine names its fields', async () => {
  const { inspected } = await import('../src/rgb/LiteWallet.mjs');
  assert.deepEqual(inspected({ valid: true, contract_id: ASSET, seal_amount: 500 }), { contractId: ASSET, sealAmount: 500, assetSchema: '' });
  assert.deepEqual(inspected({ valid: true, contractId: ASSET, sealAmount: 500 }), { contractId: ASSET, sealAmount: 500, assetSchema: '' });
  assert.deepEqual(inspected({ valid: true }), { contractId: '', sealAmount: null, assetSchema: '' });
  // 2.32 engine: the asset's schema (an NFT is "Uda")
  assert.equal(inspected({ valid: true, contractId: ASSET, sealAmount: 1, assetSchema: 'Uda' }).assetSchema, 'Uda');
});

test('NFTs in Instant listings: an output holding only the NFT is listed as 1, an NFT next to other assets needs a move', async () => {
  const { unitsOf, exactCoinFor, freeSellerCoinFor, heldBreakdown } = await import('../src/rgb/swap.mjs');
  assert.equal(unitsOf('NonFungible'), 1n); assert.equal(unitsOf({ NonFungible: null }), 1n);
  assert.equal(unitsOf({ Fungible: 25 }), 25n); assert.equal(unitsOf('LinkRight'), null); assert.equal(unitsOf({ InflationRight: 3 }), null);
  const NFT = 'rgb:NFTaaaaaaaaaaaaaaaaaaaa', OTHER = 'rgb:OTHERaaaaaaaaaaaaaaaaaa';
  const out = (txid, allocs) => ({ utxo: { outpoint: { txid, vout: 0 }, btcAmount: 600, colorable: true, exists: true }, rgbAllocations: allocs });
  const alone = out('aa'.repeat(32), [{ assetId: NFT, settled: true, assignment: 'NonFungible' }]);
  const shared = out('bb'.repeat(32), [{ assetId: NFT, settled: true, assignment: 'NonFungible' }, { assetId: OTHER, settled: true, assignment: { Fungible: 10 } }]);
  assert.equal(exactCoinFor([alone], NFT, 1).outpoint, `${'aa'.repeat(32)}:0`);
  assert.equal(exactCoinFor([alone], NFT, 2), null);
  assert.equal(exactCoinFor([shared], NFT, 1), null);
  assert.equal(freeSellerCoinFor([shared], NFT, 1).outpoint, `${'bb'.repeat(32)}:0`);
  assert.equal(heldBreakdown([alone, shared], NFT).free, '2');
});

test('transaction sizes: an Instant purchase with one coin is about 298 vB, not the 320 vB budget', async () => {
  const { instantBuyVbytes, instantMoveVbytes, txVbytes, P2TR_SCRIPT, OPRET_SCRIPT } = await import('../src/rgb/swap.mjs');
  assert.equal(instantBuyVbytes(1, true), 298);   // 10.5 + 2 × 57.5 + 4 × 43
  assert.equal(instantBuyVbytes(1, false), 255);  // no change output
  assert.equal(instantBuyVbytes(2, true), 355);   // one more coin: + 57.5
  assert.equal(instantMoveVbytes(1), 255);
  assert.equal(txVbytes(['0014' + '00'.repeat(20)], [OPRET_SCRIPT, P2TR_SCRIPT]), Math.ceil(10.5 + 68 + 43 + 43), 'a P2WPKH input is bigger');
});

test('buyer: a purchase the network refuses is not paid and never shows as incoming tokens', async () => {
  const chain = fakeChain();
  chain.reject = 'sendrawtransaction RPC error: {"code":-25,"message":"bad-txns-inputs-missingorspent"}';
  const seller = `${T('a')}:0`, coin = `${T('d')}:1`;
  chain.outs[seller] = { sats: 1000, script: '5120sell' };
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: true, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 500 })), templateTxid: T('6') };
  const offer = { offerId: 'sw0123456789cd', assetId: ASSET, amount: '500', priceSats: '20000', state: 'OPEN' };
  const b = wallet({ name: 'buyer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] });
  await assert.rejects(b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store), /can't be bought any more.*missingorspent.*Nothing was paid/);
  assert.ok(b.mem[offer.offerId].failed);
  // a refresh doesn't hand the wallet a transfer for it
  assert.equal(await b.w.instantPost(offer.offerId, b.store), false);
  assert.equal(b.log.filter((x) => x[0] === 'post').length, 0);
});

test('seller: "Finish listing" while the tokens move refreshes, signs if they arrived, else says why', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('b', 0, [tok(800)])];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb, coins: [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }] });
  let refreshed = 0; s.w.w.refresh = async () => { refreshed++; return {}; };
  const args = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 };
  assert.equal((await s.w.instantList(args, s.store)).stage, 'moving');
  // asked again before a block: not ready, and it says the move waits for its block
  const prev = globalThis.fetch;
  let confirmed = false;
  globalThis.fetch = async (url, init) => /\/tx\/[0-9a-f]{64}$/.test(String(url)) ? Response.json({ status: { confirmed } }) : prev(url, init);
  let v = await s.w.instantList(args, s.store);
  assert.equal(v.stage, 'moving'); assert.match(v.waiting, /first block/); assert.equal(refreshed, 1);
  // in a block, proof taken in but not settled yet
  confirmed = true;
  rgb.splice(0, 1, unspent('5', 1, [{ ...tok(500), settled: false }]));
  v = await s.w.instantList(args, s.store);
  assert.match(v.waiting, /settle on the next refresh/);
  // settled: signed now, no second move
  rgb.splice(0, 1, unspent('5', 1, [tok(500)]));
  v = await s.w.instantList(args, s.store);
  assert.equal(v.stage, 'ready'); assert.equal(v.sellerOutpoint, `${T('5')}:1`);
  assert.equal(s.log.filter((x) => x[0] === 'colorSwap').length, 1);
  globalThis.fetch = prev;
});

test('instantAmounts: the amounts alone on a settled output of this asset, largest first; promised outputs left out', async () => {
  const { instantAmounts } = await import('../src/rgb/swap.mjs');
  const us = [unspent('a', 0, [tok(508)]), unspent('b', 0, [tok(191)]), unspent('c', 0, [tok(508)]), unspent('d', 0, [{ ...tok(40), settled: false }]), unspent('e', 0, [tok(70), { ...tok(5), assetId: 'rgb:other' }]), unspent('f', 1, [tok(900)])];
  assert.deepEqual(instantAmounts(us, ASSET, new Set([`${T('f')}:1`])), ['508', '191']);
});

test('seller: a listing the engine refuses to sign after the move says why, instead of waiting in silence', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('b', 0, [tok(800)])];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb, coins: [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }] });
  await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 }, s.store);
  rgb.splice(0, 1, unspent('5', 1, [tok(500)]), unspent('9', 0, [tok(300)]));
  s.w.wallet.presignSale = async () => { throw new Error('that output can\'t be listed: it isn\'t a settled RGB output of this wallet'); };
  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), []);
  assert.match(s.store.get('sw0123456789ab').waiting, /couldn't sign this listing: that output can't be listed/);
  assert.equal(s.store.get('sw0123456789ab').stage, 'moving');
});

test('a listing whose transfer is in the old RGB format (signed before 2.29): the buyer is told, nothing paid; the seller is told to list again', async () => {
  const lib = fakeLib();
  lib.inspectSwapConsignment = () => { throw new Error('Internal error: Failed to load consignment: unsupported value `0` for enum `ConsignmentVersion`'); };
  const chain = fakeChain();
  const seller = `${T('a')}:0`;
  chain.outs[seller] = { sats: 1000, script: '5120sell', tx: 'a0' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: true, info }), consignment: b64(new Uint8Array([0, 1, 2])), templateTxid: T('6') };
  const offer = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', state: 'OPEN' };
  const b = wallet({ name: 'buyer', lib, chain });
  await assert.rejects(b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store), /older than 2\.29.*Nothing was paid/);
  assert.equal(b.log.some((x) => x[0] === 'sendEnd' || x[0] === 'broadcast'), false);
  // the seller's own copy: flagged once, so the market says to cancel and list again
  const s = wallet({ name: 'seller', lib, chain });
  s.store.set('sw0123456789ab', { role: 'seller', stage: 'ready', psbt: listing.psbt, consignment: listing.consignment, templateTxid: T('6'), coin: seller, assetId: ASSET, amount: '500', priceSats: '20000' });
  assert.deepEqual(await s.w.instantProgress(s.store, s.store.all()), [{ offerId: 'sw0123456789ab', stage: 'outdated' }]);
});

test('a sale pays the Public address when it is set; without it, the RGB wallet (its bitcoin is for fees)', async () => {
  const pub = '5120' + 'ab'.repeat(32);
  const s = wallet({ name: 'seller', lib: fakeLib(), chain: fakeChain(), rgb: [unspent('a', 0, [tok(500)])] });
  s.w.setPayoutScript(pub);
  await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 }, s.store);
  assert.deepEqual(s.log.findLast((x) => x[0] === 'payout'), ['payout', pub]);
  assert.equal(s.store.get('sw0123456789ab').payoutPublic, true);
  // not a taproot script: ignored, the RGB wallet's own address is used
  const t = wallet({ name: 'seller', lib: fakeLib(), chain: fakeChain(), rgb: [unspent('a', 0, [tok(500)])] });
  t.w.setPayoutScript('0014' + 'cd'.repeat(20));
  await t.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 }, t.store);
  assert.notEqual(t.log.findLast((x) => x[0] === 'payout')[1], '0014' + 'cd'.repeat(20));
  assert.equal(t.store.get('sw0123456789ab').payoutPublic, false);
});

function buySetup() {
  const chain = fakeChain();
  const seller = `${T('a')}:0`, c1 = `${T('d')}:1`;
  chain.outs[seller] = { sats: 1000, script: '5120sell', tx: 'a0' };
  chain.outs[c1] = { sats: 30000, script: '5120buy', tx: 'dd' };
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 21000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: true, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 500 })), templateTxid: T('6') };
  const offer = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', state: 'OPEN' };
  const b = wallet({ name: 'buyer', lib: fakeLib(), chain, coins: [{ outpoint: c1, txout: { value: 30000 }, is_spent: false }] });
  b.w.recheckMs = 1;
  return { chain, b, offer, listing };
}

test('buyer: a purchase a server takes but none keeps is not reported as bought; nothing paid', async () => {
  const { chain, b, offer, listing } = buySetup();
  const prev = globalThis.fetch;
  // the server answers its txid, but the transaction is gone at once (for example it conflicts with its mempool)
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url).replace('https://esplora.test', '');
    if (init.method === 'POST' && u === '/tx') return new Response(T('f'));
    if (/\/hex$/.test(u)) return new Response('Transaction not found', { status: 404 });
    return prev(url, init);
  };
  await assert.rejects(b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store), /can't be bought any more.*Nothing was paid/);
  assert.match(b.store.get(offer.offerId).failed, /none kept it/);
  assert.ok(!b.store.get(offer.offerId).posted, 'the tokens are not expected');
  globalThis.fetch = prev; void chain;
});

test('buyer: a sent purchase is kept until it confirms; dropped, it is sent again; refused, it fails and says so', async () => {
  const { chain, b, offer, listing } = buySetup();
  b.w.postOwnV1 = async () => {}; // the transfer server
  const r = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.ok(r.txid);
  const e = b.store.get(offer.offerId);
  assert.equal(e.posted, true); assert.ok(e.txHex, 'kept until it confirms');
  // the network dropped it: the next check sends it again
  chain.posted.length = 0;
  assert.equal(await b.w.purchaseProgress(offer.offerId, b.store.get(offer.offerId), b.store), null);
  assert.equal(chain.posted.length, 1, 'sent again');
  // dropped again, and now refused (its coin was spent by something else): failed, said once
  chain.posted.length = 0; chain.reject = 'sendrawtransaction RPC error: {"code":-25,"message":"bad-txns-inputs-missingorspent"}';
  b.store.set(offer.offerId, { ...b.store.get(offer.offerId), checkedAt: 0 });
  const c = await b.w.purchaseProgress(offer.offerId, b.store.get(offer.offerId), b.store);
  assert.equal(c.stage, 'purchase-failed'); assert.match(c.why, /missingorspent/);
  assert.equal(b.store.get(offer.offerId).txHex, undefined);
  assert.equal(await b.w.purchaseProgress(offer.offerId, b.store.get(offer.offerId), b.store), null, 'said once');
});

test('buyer: buying again after a purchase that never reached the network makes a new one (not the old txid)', async () => {
  const { chain, b, offer, listing } = buySetup();
  b.w.postOwnV1 = async () => {};
  // an earlier attempt: delivered to MASKED, its transaction gone and not kept (as MASKED before 2.29.9 left it)
  b.store.set(offer.offerId, { role: 'buyer', txid: 'e'.repeat(64), posted: true, at: 1 });
  const r = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.notEqual(r.txid, 'e'.repeat(64), 'a new purchase');
  assert.equal(chain.posted.length, 1, 'and it was broadcast');
  // asked again while that one is on the network: the same purchase, nothing new
  const again = await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.equal(again.txid, r.txid); assert.equal(chain.posted.length, 1);
});

test('seller: list in lots: one split to invoices of this wallet, then each lot signed on its own output', async () => {
  const chain = fakeChain();
  const rgb = [unspent('b', 0, [tok(1000)])];
  const lib = fakeLib();
  lib.WasmInvoice = class { constructor(i) { this.i = i; } invoiceData() { return { recipientId: `rid-${this.i}`, network: 'signet', transportEndpoints: [] }; } free() {} };
  const s = wallet({ name: 'seller', lib, chain, rgb });
  s.w.lotsStepByStep = false; // the one-transaction split, where an engine can do it
  const sent = [];
  s.w.w.sendBegin = async (online, map, donation, fee, minConf) => { sent.push({ map, donation, fee: String(fee), minConf }); return 'psbt-split'; };
  const failed = [];
  s.w.w.failTransfers = async (o, idx) => { failed.push(idx); };
  const lots = [0, 1, 2, 3].map((i) => ({ offerId: `swlot${i}0123456`, token: 'ab'.repeat(24), amount: '250', priceSats: '5000' }));
  const v = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 3, market: 'https://maskedwallet.com' }, s.store);
  assert.equal(v.stage, 'moving'); assert.equal(v.lots.length, 4);
  assert.equal(sent.length, 1, 'one transaction for all the lots');
  const recips = sent[0].map[ASSET];
  assert.equal(recips.length, 4);
  assert.ok(recips.every((r) => r.assignment.Fungible === 250 && r.witnessData.amountSat === '330'));
  assert.equal(sent[0].donation, true, 'broadcast at once, no waiting for its own acceptance');
  assert.equal(new Set(recips.map((r) => r.recipientId)).size, 4, 'a fresh invoice per lot');
  for (const l of lots) { const e = s.mem[l.offerId]; assert.equal(e.stage, 'moving'); assert.equal(e.lotOf, T('5')); assert.equal(e.token, l.token); }
  // asked again (Finish listing) before the split settled: no second split
  s.w.w.refresh = async () => ({});
  assert.equal((await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 3, market: 'https://maskedwallet.com' }, s.store)).stage, 'moving');
  assert.equal(sent.length, 1);
  // the split settled: four outputs of 250 (and the change of nothing): each lot takes its own
  rgb.splice(0, rgb.length, unspent('5', 1, [tok(250)]), unspent('5', 2, [tok(250)]), unspent('5', 3, [tok(250)]), unspent('5', 4, [tok(250)]), unspent('9', 0, [tok(250)]));
  const changes = await s.w.instantProgress(s.store, s.store.all());
  assert.equal(changes.filter((c) => c.stage === 'ready').length, 4);
  const coins = lots.map((l) => s.mem[l.offerId].coin);
  assert.equal(new Set(coins).size, 4, 'four different outputs');
  assert.ok(coins.every((c) => c.startsWith(`${T('5')}:`)), 'only outputs of the split, never another output holding the same amount');
  assert.equal(failed.length, 0);
});

test('seller: a split into lots that fails cancels the invoices it made', async () => {
  const chain = fakeChain();
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(1000)])] });
  s.w.lotsStepByStep = false; // the one-transaction split, where an engine can do it
  s.w.w.sendBegin = async () => { throw new Error('the block server is down'); };
  const failed = [];
  s.w.w.failTransfers = async (o, idx) => { failed.push(idx); };
  const lots = [0, 1].map((i) => ({ offerId: `swlot${i}0123456`, token: 'ab'.repeat(24), amount: '500', priceSats: '5000' }));
  await assert.rejects(s.w.instantListLots({ assetId: ASSET, lots, feeRate: 3, market: 'https://maskedwallet.com' }, s.store), /block server is down/);
  assert.deepEqual(failed, [1, 2]);
  assert.equal(Object.keys(s.mem).length, 0, 'nothing listed');
  await assert.rejects(s.w.instantListLots({ assetId: ASSET, lots: lots.map((l) => ({ ...l, amount: '600' })), feeRate: 3 }, s.store), /settled and free/);
});

test('requests: list in lots: 2 to 10 lots of one token, each with its market token', async () => {
  const { lotsParams, MAX_LOTS } = await import('../src/dapp/requests.mjs');
  const lot = (i) => ({ offerId: `swlot${i}`, token: 'ab'.repeat(24), amount: '100', priceSats: '1000' });
  const ok = lotsParams({ assetId: ASSET, lots: [lot(1), lot(2)], market: 'https://maskedwallet.com/', feeRate: 2 });
  assert.equal(ok.lots.length, 2); assert.equal(ok.market, 'https://maskedwallet.com'); assert.equal(ok.feeRate, 2);
  assert.throws(() => lotsParams({ assetId: ASSET, lots: [lot(1)], market: 'https://m.com' }), /2 to/);
  assert.throws(() => lotsParams({ assetId: ASSET, lots: Array.from({ length: MAX_LOTS + 1 }, (_, i) => lot(i)), market: 'https://m.com' }), /2 to/);
  assert.throws(() => lotsParams({ assetId: ASSET, lots: [lot(1), lot(1)], market: 'https://m.com' }), /twice/);
  assert.throws(() => lotsParams({ assetId: ASSET, lots: [lot(1), { ...lot(2), amount: '0' }], market: 'https://m.com' }), /above 0/);
  assert.throws(() => lotsParams({ assetId: ASSET, lots: [lot(1), lot(2)], market: 'http://evil.example' }), /https/);
});

test('seller: lots: a token output the bitcoin side doesn\'t know yet gets a full scan, then the split goes', async () => {
  const chain = fakeChain();
  const lib = fakeLib();
  lib.WasmInvoice = class { constructor(i) { this.i = i; } invoiceData() { return { recipientId: `rid-${this.i}`, network: 'signet', transportEndpoints: [] }; } free() {} };
  const s = wallet({ name: 'seller', lib, chain, rgb: [unspent('b', 0, [tok(1000)])] });
  s.w.lotsStepByStep = false; // the one-transaction split, where an engine can do it
  let tries = 0, scans = 0;
  s.w.w.fullScan = async () => { scans++; };
  s.w.w.sendBegin = async () => { if (++tries === 1) throw new Error('Internal error: Error from bdk adding UTXOs: UTXO not found in the internal database for txid: bf88'); return 'psbt-split'; };
  const lots = [0, 1].map((i) => ({ offerId: `swlot${i}0123456`, token: 'ab'.repeat(24), amount: '500', priceSats: '5000' }));
  const v = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2, market: 'https://maskedwallet.com' }, s.store);
  assert.equal(v.stage, 'moving'); assert.equal(scans, 1); assert.equal(tries, 2);
});

test('seller: a wallet behind the chain (an output it counts is spent) refreshes, then stops before signing', async () => {
  const chain = fakeChain();
  const rgb = [unspent('b', 0, [tok(1000)])];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb });
  chain.spends[`${T('b')}:0`] = { spent: true, txid: T('e') };
  let refreshed = 0; s.w.w.refresh = async () => { refreshed++; return {}; };
  const lots = [0, 1].map((i) => ({ offerId: `swlot${i}0123456`, token: 'ab'.repeat(24), amount: '500', priceSats: '5000' }));
  await assert.rejects(s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2, market: 'https://maskedwallet.com' }, s.store), /behind the chain.*Nothing was sent/);
  assert.equal(refreshed, 1);
  assert.equal(Object.keys(s.mem).length, 0);
  await assert.rejects(s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 }, s.store), /behind the chain/);
  // the refresh caught up (the engine dropped the spent output): it goes on
  s.w.w.refresh = async () => { rgb.splice(0, 1, unspent('d', 1, [tok(1000)])); return {}; };
  s.w.w.sendBegin = async () => 'psbt';
  const lib2 = s.w.lib; lib2.WasmInvoice = class { constructor(i) { this.i = i; } invoiceData() { return { recipientId: `rid-${this.i}`, network: 'signet', transportEndpoints: [] }; } free() {} };
  assert.equal((await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2, market: 'https://maskedwallet.com' }, s.store)).stage, 'moving');
});

test('seller: lots on outputs the engine\'s send can\'t spend: split step by step, one move per block, each lot then signed', async () => {
  const chain = fakeChain();
  const src = `${T('b')}:0`, fee = `${T('c')}:2`, fee2 = `${T('c')}:3`;
  chain.outs[src] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  chain.outs[fee2] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('b', 0, [tok(1000)])];
  const coins = [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }, { outpoint: fee2, txout: { value: 5000 }, is_spent: false }];
  const lib = fakeLib();
  let txn = 0; lib.WasmWallet.psbtTxid = () => T(String(++txn % 10));
  const s = wallet({ name: 'seller', lib, chain, rgb, coins });
  s.w.w.fullScan = async () => {};
  s.w.w.refresh = async () => ({});
  s.w.w.failTransfers = async () => {};
  s.w.w.sendBegin = async () => { throw new Error('Internal error: Error from bdk adding UTXOs: UTXO not found in the internal database for txid: bf88'); };
  s.w.w.sendEnd = async () => ({ txid: '' });
  const lots = [0, 1].map((i) => ({ offerId: `swlot${i}0123456`, token: 'ab'.repeat(24), amount: '400', priceSats: '5000' }));
  const v = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2, market: 'https://maskedwallet.com' }, s.store);
  assert.equal(v.stage, 'moving'); assert.equal(v.stepByStep, true);
  const [a, b] = lots.map((l) => s.mem[l.offerId]);
  assert.equal(a.stage, 'moving'); assert.ok(a.coin, 'the first lot moved at once, to an output of its own');
  assert.equal(b.stage, 'queued', 'the second waits for the tokens\' change');
  assert.equal(s.log.filter((x) => x[0] === 'colorSwap').length, 1);
  // a refresh before the block: the source is spent, the change not settled: nothing moves
  rgb.splice(0, rgb.length, unspent(a.coin.split(':')[0].slice(0, 1), 1, [{ ...tok(400), settled: false }]));
  await s.w.instantProgress(s.store, s.store.all());
  assert.equal(s.mem[lots[1].offerId].stage, 'queued');
  assert.match(s.mem[lots[1].offerId].waiting, /previous lot/);
  // after the block: lot 1 settled on its output, the change (600) settled elsewhere: lot 2 moves, lot 1 is signed
  rgb.splice(0, rgb.length, { utxo: { colorable: true, outpoint: { txid: a.coin.split(':')[0], vout: 1 }, btcAmount: 330 }, rgbAllocations: [tok(400)] }, unspent('9', 0, [tok(600)]));
  chain.outs[`${T('9')}:0`] = { sats: 330, script: '5120rgb', tx: 'cc' };
  const changes = await s.w.instantProgress(s.store, s.store.all());
  assert.equal(s.mem[lots[0].offerId].stage, 'ready');
  assert.equal(s.mem[lots[1].offerId].stage, 'moving'); assert.ok(s.mem[lots[1].offerId].coin);
  assert.equal(s.log.filter((x) => x[0] === 'colorSwap').length, 2);
  assert.ok(changes.some((c) => c.offerId === lots[0].offerId && c.stage === 'ready'));
});

test('seller: an Instant listing bigger than any one output joins several outputs in its move', async () => {
  const chain = fakeChain();
  const fee = `${T('c')}:2`;
  for (const c of ['a', 'b', 'd']) chain.outs[`${T(c)}:0`] = { sats: 330, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('a', 0, [tok(1000)]), unspent('b', 0, [tok(1000)]), unspent('d', 0, [tok(1000)])];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb, coins: [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }] });
  const v = await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '2500', priceSats: '20000', feeRate: 2 }, s.store);
  assert.equal(v.stage, 'moving');
  const cs = s.log.find((x) => x[0] === 'colorSwap');
  assert.equal(cs[1].filter((op) => op.endsWith(':0') && !op.startsWith(T('c'))).length, 3, 'all three token outputs go in, with the fee coin');
  assert.equal(cs[2], '2500');
  const { offerable } = await import('../src/rgb/swap.mjs');
  assert.deepEqual(offerable(rgb, ASSET), { total: '3000', max: '1000' }, 'Instant can list the total; a four-step swap one output');
});

test('seller: cancel a listing another copy of this wallet made, from its output, only if this wallet holds it', async () => {
  const chain = fakeChain();
  const coin = `${T('a')}:0`, fee = `${T('c')}:2`;
  chain.outs[coin] = { sats: 330, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('a', 0, [tok(500)])], coins: [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }] });
  const offer = { assetId: ASSET, amount: '500', priceSats: '20000' };
  await assert.rejects(s.w.instantCancel({ offerId: 'swother1234567', feeRate: 2 }, s.store), /no Instant listing/);
  await assert.rejects(s.w.instantCancel({ offerId: 'swother1234567', feeRate: 2, sellerOutpoint: `${T('d')}:0`, offer }, s.store), /doesn't hold that listing's tokens/);
  await assert.rejects(s.w.instantCancel({ offerId: 'swother1234567', feeRate: 2, sellerOutpoint: coin, offer: { ...offer, amount: '400' } }, s.store), /doesn't hold/);
  const v = await s.w.instantCancel({ offerId: 'swother1234567', feeRate: 2, sellerOutpoint: coin, offer }, s.store);
  assert.equal(v.stage, 'cancelling');
  assert.ok(s.log.some((x) => x[0] === 'colorSwap' && x[1].includes(coin)), 'the tokens moved off the listed output');
});

test('backup: Instant listings go with the RGB backup; loading it adds the other copy\'s, a newer entry wins', async () => {
  const { SignetWallet } = await import('../src/rgb/SignetWallet.mjs');
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const w = new SignetWallet({ storage, profile: { id: 'public-signet', vaultKey: 'v', sdk: {} }, loadSdk: async () => ({}) });
  const store = w.instantStore();
  store.set('mine', { role: 'seller', stage: 'ready', at: 100, coin: 'x:0' });
  store.set('old', { role: 'seller', stage: 'sold', at: 1 });
  store.set('pub', { role: 'seller', stage: 'ready', at: 50, published: true, consignment: 'BIG' });
  const b = w.instantForBackup();
  assert.ok(b.mine && !b.old, 'finished ones older than a week are left out');
  assert.equal(b.pub.consignment, undefined, "a published listing's proof stays with the market");
  w.mergeInstant({ mine: { role: 'seller', stage: 'ready', at: 50 }, theirs: { role: 'seller', stage: 'moving', at: 200 }, bad: { role: 'x' } });
  assert.equal(store.get('mine').at, 100, 'the newer entry here stays');
  assert.equal(store.get('theirs').stage, 'moving');
  assert.equal(store.get('bad'), null);
});

test('repair from the chain: outputs another copy spent are found, and marked spent only when asked', async () => {
  const chain = fakeChain();
  const rgb = [unspent('a', 0, [tok(1000)]), unspent('b', 1, [tok(500)])];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb });
  s.w.w.refresh = async () => ({});
  chain.spends[`${T('b')}:1`] = { spent: true, txid: T('e') };
  const found = await s.w.repairFromChain();
  assert.deepEqual(found, [{ outpoint: `${T('b')}:1`, assets: [{ assetId: ASSET, amount: '500' }] }]);
  assert.equal(s.log.filter((x) => x[0] === 'spent').length, 0, 'only looked');
  await s.w.repairFromChain({ fix: true });
  assert.deepEqual(s.log.filter((x) => x[0] === 'spent'), [['spent', `${T('b')}:1`]]);
});

test('seller: the previous lot\'s own move (waiting for its block) isn\'t "behind the chain": the next lot goes ahead without its spent output', async () => {
  const chain = fakeChain();
  // the engine still counts the output lot 1's move spent (b:0, 500) next to the rest (c:2, 250, alone: lot 2)
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(500)]), unspent('c', 2, [tok(250)])] });
  s.w.w.refresh = async () => ({});
  s.store.set('lot1', { role: 'seller', assetId: ASSET, amount: '250', priceSats: '5000', stage: 'moving', lotGroup: 'g1', lotNo: 0, lots: 2, at: 1, moveTxid: T('m'), coin: `${T('m')}:1` });
  s.store.set('lot2', { role: 'seller', assetId: ASSET, amount: '250', priceSats: '5000', stage: 'queued', lotGroup: 'g1', lotNo: 1, lots: 2, at: Date.now() });
  chain.spends[`${T('b')}:0`] = { spent: true, txid: T('m') }; // spent by this wallet's own lot move
  assert.deepEqual(await s.w.lotsAdvance(s.store, 'g1', 2), []);
  assert.equal(s.mem.lot2.stage, 'moving', 'not stopped as "behind the chain"');
  assert.equal(s.mem.lot2.coin, `${T('c')}:2`, 'the free output holding exactly the lot, never the spent one');
  assert.doesNotMatch(String(s.mem.lot2.waiting || ''), /behind the chain/);
  // a send (the engine picks the outputs): waits for that block instead of building on the spent output
  await assert.rejects(s.w.requireInSync(ASSET, undefined, { own: [T('m')] }), (e) => e.code === 'OWN_MOVE_PENDING');
});

test('seller: a lot never moves while the wallet is behind the chain; it waits and says why', async () => {
  const chain = fakeChain();
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(1000)])] });
  s.w.w.refresh = async () => ({});
  s.store.set('lot1', { role: 'seller', assetId: ASSET, amount: '500', priceSats: '5000', stage: 'queued', lotGroup: 'g1', lotNo: 0, lots: 2, at: Date.now() });
  chain.spends[`${T('b')}:0`] = { spent: true, txid: T('e') };
  assert.deepEqual(await s.w.lotsAdvance(s.store, 'g1', 2), []);
  assert.equal(s.mem.lot1.stage, 'queued');
  assert.match(s.mem.lot1.waiting, /behind the chain/);
  assert.equal(s.log.filter((x) => x[0] === 'colorSwap').length, 0);
});

test('receive: a blind invoice is never made on an output the chain shows spent (a sale this copy missed): marked spent, made again on another', async () => {
  const chain = fakeChain();
  const s = wallet({ name: 'r', lib: fakeLib(), chain });
  let n = 0;
  const utxos = [`${T('4')}:0`, `${T('7')}:1`];
  const failed = [];
  s.w.w.blindReceive = () => ({ invoice: `rgb:blind-${++n}`, recipientId: `utxob:${n}`, expirationTimestamp: 1, batchTransferIdx: n });
  s.w.w.listTransfers = () => Array.from({ length: n }, (_, k) => ({ idx: k + 1, batchTransferIdx: k + 1, receiveUtxo: { txid: utxos[k].split(':')[0], vout: Number(utxos[k].split(':')[1]) } }));
  s.w.w.failTransfers = async (_o, idx) => { failed.push(idx); return true; };
  chain.spends[utxos[0]] = { spent: true, txid: T('2') }; // the first output the engine picks was sold already
  const r = await s.w.onchainReceive({ assetId: ASSET, amount: 1000 });
  assert.equal(r.invoice, 'rgb:blind-2');
  assert.deepEqual(failed, [1], 'the invoice on the spent output is cancelled');
  assert.deepEqual(s.log.filter((x) => x[0] === 'spent'), [['spent', utxos[0]]]);
});

test('lots all at once: each lot moves in a chain (the next from the previous change), then every lot is signed in the same approval', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 20000, script: '5120btc', tx: 'bb' };
  chain.outs[`${T('5')}:2`] = { sats: 18000, script: '5120own', tx: 'cc' }; // lot 1's move: the rest of the tokens and sats
  chain.outs[`${T('8')}:2`] = { sats: 16000, script: '5120own', tx: 'dd' };
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(1500)])], coins: [{ outpoint: fee, txout: { value: 20000 }, is_spent: false }] });
  const moves = [T('5'), T('8'), T('9')];
  s.w.w.sendEnd = async () => { const txid = moves.shift(); s.log.push(['sendEnd', txid]); return { txid }; };
  let own = [];
  s.w.w.setOwnUnconfirmed = (l) => { own = [...l]; };
  s.w.w.setSwapChangeVout = (v) => { s.log.push(['changeVout', v]); };
  s.w.w.refresh = async () => { s.log.push(['refresh']); };
  const lots = ['a', 'b', 'c'].map((c) => ({ offerId: `sw${c.repeat(12)}`, token: 'ab'.repeat(24), amount: '500', priceSats: '5000' }));
  const r = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2, market: 'https://maskedwallet.com' }, s.store);

  const swaps = s.log.filter((x) => x[0] === 'colorSwap');
  assert.equal(swaps.length, 3, 'one move per lot, all now');
  assert.deepEqual(swaps[0][1], [from, fee], 'lot 1 from the tokens\' output, its fee from a bitcoin coin');
  assert.deepEqual(swaps[1][1], [`${T('5')}:2`], 'lot 2 from lot 1\'s change, which pays its own fee: no block to wait for');
  assert.deepEqual(swaps[2][1], [`${T('8')}:2`]);
  assert.deepEqual(own.sort(), [T('5'), T('8'), T('9')].sort(), 'the engine is told these unconfirmed moves are this wallet\'s own');
  assert.ok(s.log.some((x) => x[0] === 'refresh'), 'it takes in its own moves before signing');
  assert.deepEqual(s.log.filter((x) => x[0] === 'changeVout').map((x) => x[1]), [2, 2, 2], 'each move keeps the rest of the tokens on its own change output (where the next lot moves from)');
  assert.deepEqual(s.log.filter((x) => x[0] === 'presign').map((x) => x[1]), [`${T('5')}:1`, `${T('8')}:1`, `${T('9')}:1`], 'every lot signed on its own output');
  assert.equal(r.stage, 'ready');
  assert.deepEqual(r.lots.map((v) => v.stage), ['ready', 'ready', 'ready']);
  assert.deepEqual(r.lots.map((v) => v.sellerOutpoint), [`${T('5')}:1`, `${T('8')}:1`, `${T('9')}:1`]);
  assert.deepEqual(s.log.findLast((x) => x[0] === 'reserve')[1], [`${T('5')}:1`, `${T('8')}:1`, `${T('9')}:1`].sort(), 'every lot\'s output is promised');
});

test('lots all at once: a lot whose move fails is reported, the lots already moved stay listed', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 20000, script: '5120btc', tx: 'bb' };
  chain.outs[`${T('5')}:2`] = { sats: 18000, script: '5120own', tx: 'cc' };
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(1000)])], coins: [{ outpoint: fee, txout: { value: 20000 }, is_spent: false }] });
  let n = 0;
  const color = s.w.w.colorSwap;
  s.w.w.colorSwap = async (...a) => { if (++n === 2) throw new Error('mempool chain too long'); return color(...a); };
  s.w.w.setOwnUnconfirmed = () => {};
  s.w.w.setSwapChangeVout = () => {};
  const lots = ['a', 'b'].map((c) => ({ offerId: `sw${c.repeat(12)}`, token: 'ab'.repeat(24), amount: '500', priceSats: '5000' }));
  const r = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2 }, s.store);
  assert.deepEqual(r.lots.map((v) => v.stage), ['ready', 'failed']);
  assert.match(r.lots[1].waiting, /Not listed: mempool chain too long/);
  assert.ok(!s.mem[lots[1].offerId], 'nothing kept for the lot that never moved');
});

test('a single listing that needs a move is signed right after it, when the engine lists its own unconfirmed moves', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(800)])], coins: [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }] });
  let own = [];
  s.w.w.setOwnUnconfirmed = (l) => { own = [...l]; };
  s.w.w.setSwapChangeVout = () => {};
  s.w.w.refresh = async () => {};
  const v = await s.w.instantList({ offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 }, s.store);
  assert.equal(v.stage, 'ready', 'on sale at once, no block to wait for');
  assert.equal(v.sellerOutpoint, `${T('5')}:1`);
  assert.ok(own.includes(T('5')), 'the move is named as this wallet\'s own');
});

test('a move keeps a small RGB output for the rest of the tokens and sends the rest of the bitcoin back; an RGB output with enough sats pays its own fee', async () => {
  const chain = fakeChain();
  // 60 tokens on an RGB output that also holds 49,000 sats (an earlier move's change), and no other bitcoin at all
  const from = `${T('b')}:2`;
  chain.outs[from] = { sats: 49000, script: '5120rgb', tx: 'aa' };
  const lib = fakeLib();
  let outs;
  const make = lib.WasmWallet.newSwapPsbt;
  lib.WasmWallet.newSwapPsbt = (ins, o) => { outs = o; return make(ins, o); };
  const s = wallet({ name: 'seller', lib, chain, rgb: [unspent('b', 2, [tok(60)], 49000)], coins: [] });
  let vout;
  s.w.w.setSwapChangeVout = (v) => { vout = v; };
  const moved = await s.w.instantMove(ASSET, '25', [{ outpoint: from }], 1);
  assert.equal(moved.txid, T('5'));
  assert.deepEqual(s.log.find((x) => x[0] === 'colorSwap')[1], [from], 'no other coin: the token output pays the fee');
  assert.equal(outs.length, 3);
  assert.equal(outs[0].sats, 330, 'the lot');
  assert.equal(outs[1].sats, 1000, 'the rest of the tokens: a small RGB output (the engine puts them there)');
  assert.equal(vout, 2);
  assert.ok(outs[2].sats > 47000, 'the rest of the bitcoin back where fees are paid from');
});

test('lots: tokens on the rest-of-tokens output of this wallet\'s own unconfirmed move count as free (no "None of this token is settled")', async () => {
  const chain = fakeChain();
  const rest = `${T('5')}:2`, fee = `${T('c')}:2`;
  chain.outs[rest] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 20000, script: '5120btc', tx: 'bb' };
  chain.outs[`${T('8')}:2`] = { sats: 1000, script: '5120own', tx: 'cc' };
  // 10 left on the move's own output: not settled yet (its block hasn't come)
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('5', 2, [tok(10, ASSET, false)])], coins: [{ outpoint: fee, txout: { value: 20000 }, is_spent: false }] });
  s.mem.old = { role: 'seller', stage: 'moving', moveTxid: T('5'), coin: `${T('5')}:1`, assetId: ASSET, amount: '10', priceSats: '5000' };
  const moves = [T('8'), T('9')];
  s.w.w.sendEnd = async () => ({ txid: moves.shift() });
  s.w.w.setOwnUnconfirmed = () => {};
  s.w.w.setSwapChangeVout = () => {};
  s.w.w.refresh = async () => {};
  const lots = ['a', 'b'].map((c) => ({ offerId: `sw${c.repeat(12)}`, token: 'ab'.repeat(24), amount: '5', priceSats: '5000' }));
  const r = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 1 }, s.store);
  assert.deepEqual(s.log.find((x) => x[0] === 'colorSwap')[1].slice(0, 1), [rest], 'moved from the unconfirmed move\'s output');
  assert.equal(r.lots.length, 2);
});

test('two Instant buys in a row never spend the same coin, even before the block server shows it spent', async () => {
  const chain = fakeChain();
  const s = wallet({ name: 'buyer', lib: fakeLib(), chain, coins: [{ outpoint: `${T('c')}:0`, txout: { value: 50000 }, is_spent: false }, { outpoint: `${T('d')}:0`, txout: { value: 40000 }, is_spent: false }] });
  s.w.w.listUnspentsVanilla = async () => [{ outpoint: `${T('c')}:0`, txout: { value: 50000 }, is_spent: false }, { outpoint: `${T('d')}:0`, txout: { value: 40000 }, is_spent: false }];
  const first = await s.w.btcCoins();
  assert.equal(first.all.length, 2);
  s.w.spentNow([`${T('c')}:0`]);
  const next = await s.w.btcCoins();
  assert.deepEqual(next.all.map((c) => c.outpoint), [`${T('d')}:0`], 'the coin just spent is left out');
  assert.deepEqual(next.confirmed.map((c) => c.outpoint), [`${T('d')}:0`]);
});

test('where a token\'s balance is: free, in listings, waiting for a block, unusable', async () => {
  const { heldBreakdown } = await import('../src/rgb/swap.mjs');
  const u = (t, vout, v, { settled = true, colorable = true, exists = true } = {}) => ({ utxo: { outpoint: { txid: T(t), vout }, colorable, exists }, rgbAllocations: [{ assetId: ASSET, settled, assignment: { Fungible: v } }] });
  const list = [u('a', 0, 36), u('b', 1, 100), u('c', 1, 60), u('d', 2, 37, { settled: false }), u('e', 0, 40, { colorable: false })];
  assert.deepEqual(heldBreakdown(list, ASSET, new Set([`${T('b')}:1`, `${T('c')}:1`])), { free: '36', listed: '160', waiting: '37', other: '40' });
});

test('what\'s in this RGB wallet: every output with its tokens and what it is doing, and the plain coins', async () => {
  const s = wallet({ name: 'report', lib: fakeLib(), chain: fakeChain() });
  const u = (t, vout, v, { settled = true, colorable = true, sats = 1000 } = {}) => ({ utxo: { outpoint: { txid: T(t), vout }, btcAmount: sats, colorable, exists: true }, rgbAllocations: v == null ? [] : [{ assetId: ASSET, settled, assignment: { Fungible: v } }] });
  s.w.w.sync = () => {};
  s.w.w.listUnspents = () => [u('a', 0, 36), u('b', 1, 100), u('d', 2, 37, { settled: false }), u('e', 0, 40, { colorable: false }), u('f', 0, null, { sats: 600 }), { ...u('h', 0, null), pendingBlinded: 1 }, u('c', 0, null, { colorable: false, sats: 50000 })];
  s.w.w.listUnspentsVanilla = async (_o, min) => min ? [{ outpoint: `${T('c')}:0`, txout: { value: 50000 }, is_spent: false }] : [{ outpoint: `${T('c')}:0`, txout: { value: 50000 }, is_spent: false }, { outpoint: `${T('g')}:1`, txout: { value: 7000 }, is_spent: false }];
  s.w.listAssets = async () => ({ nia: [{ assetId: ASSET, ticker: 'MASKED', precision: 0 }], ifa: [] });
  s.w.txMissing = async () => false; // every transaction known to the block server
  // signed data dropped for storage by an earlier build (marked moving): still on sale
  s.store.set('o1', { role: 'seller', assetId: ASSET, amount: '100', priceSats: '5000', stage: 'moving', resign: true, templateTxid: T('6'), coin: `${T('b')}:1` });
  const r = await s.w.outputsReport(s.store);
  const st = Object.fromEntries(r.rgb.map((o) => [o.outpoint.split(':')[0].slice(0, 4) + ':' + o.outpoint.split(':')[1], o.state]));
  assert.deepEqual(r.rgb.map((o) => o.state), ['on sale', 'invoice', 'free', 'waiting', 'unusable', 'empty'], JSON.stringify(st));
  assert.equal(r.rgb[0].listing.priceSats, '5000');
  assert.deepEqual(r.coins.map((c) => [c.sats, c.confirmed]), [[50000, true], [7000, false]]);
  assert.equal(r.tokens[0].ticker, 'MASKED');
  assert.ok(r.activity.some((a) => a.type === 'listing' && a.offerId === 'o1' && a.stage === 'ready'), 'the listing shows in the activity');
});

test('a listing whose signed data was dropped for storage is still watched for its sale', async () => {
  const s = wallet({ name: 'resign', lib: fakeLib(), chain: fakeChain() });
  const coin = `${T('b')}:1`;
  s.store.set('o9', { role: 'seller', assetId: ASSET, amount: '10', priceSats: '5000', stage: 'moving', resign: true, templateTxid: T('6'), coin });
  s.w.esplora = async (path) => ({ json: async () => (path.includes('outspend') ? { spent: true, txid: T('9') } : {}) });
  s.w.wallet.markOutpointSpent = () => {};
  const changes = await s.w.instantProgress(s.store, s.store.all());
  assert.deepEqual(changes, [{ offerId: 'o9', stage: 'sold', txid: T('9') }]);
  assert.equal(s.store.get('o9').stage, 'sold');
});

test('free spare RGB outputs: keeps 6, frees the rest into coins; empty outputs the engine holds are not spare', async () => {
  const s = wallet({ name: 'spare', lib: fakeLib(), chain: fakeChain() });
  const u = (t, vout, sats = 330) => ({ utxo: { outpoint: { txid: T(t), vout }, btcAmount: sats, colorable: true, exists: true }, rgbAllocations: [] });
  const list = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((t) => u(t, 0));
  s.w.w.sync = () => {};
  s.w.w.listUnspents = () => list;
  s.w.w.listUnspentsVanilla = async () => [];
  s.w.listAssets = async () => ({ nia: [], ifa: [] });
  // the engine counts 8 of them as spare (the 9th: a transfer it began)
  s.w.w.spareUtxos = () => list.slice(0, 8).map((x) => `${x.utxo.outpoint.txid}:0`);
  let begun = null;
  s.w.w.freeSpareUtxosBegin = async (_o, keep, parts, rate) => { begun = { keep, parts, rate: Number(rate) }; return 'psbt'; };
  s.w.w.drainToEnd = async () => T('f');
  const rep = await s.w.outputsReport(s.store);
  assert.equal(rep.rgb.filter((o) => o.state === 'empty').length, 8);
  assert.equal(rep.rgb.filter((o) => o.state === 'held').length, 1);
  assert.equal(rep.canFreeSpare, true);
  const r = await s.w.freeSpare({ feeRate: 2 });
  assert.deepEqual(begun, { keep: 6, parts: 4, rate: 2 });
  assert.deepEqual(r, { txid: T('f'), freed: 2, sats: 660, cancelled: 0 });
  s.w.w.spareUtxos = () => list.slice(0, 5).map((x) => `${x.utxo.outpoint.txid}:0`);
  await assert.rejects(s.w.freeSpare({}), /Only 5 spare RGB outputs: MASKED keeps 6/);
});

test('why an empty output is held, and tokens on a transaction the network dropped', async () => {
  const s = wallet({ name: 'held', lib: fakeLib(), chain: fakeChain() });
  const u = (t, vout, extra = {}) => ({ utxo: { outpoint: { txid: T(t), vout }, btcAmount: 330, colorable: true, exists: true }, rgbAllocations: [], ...extra });
  const list = [u('1', 0), u('2', 0), u('3', 2, { rgbAllocations: [{ assetId: ASSET, settled: false, assignment: { Fungible: 500 } }] })];
  s.w.w.sync = () => {};
  s.w.w.listUnspents = () => list;
  s.w.w.listUnspentsVanilla = async () => [];
  s.w.listAssets = async () => ({ nia: [{ assetId: ASSET, ticker: 'MASKED', precision: 0 }], ifa: [] });
  s.w.w.spareUtxos = () => [`${T('1')}:0`];
  s.w.w.freeSpareUtxosBegin = async () => 'psbt';
  s.w.engineTransfers = (id) => (id ? [] : [{ kind: 'ReceiveWitness', status: 'WaitingCounterparty', batchTransferIdx: 7, createdAt: 1700000000, expiration: 1700086400, recipientId: 'r' }, { kind: 'ReceiveWitness', status: 'Settled', batchTransferIdx: 8 }]);
  s.w.w.emptyUtxos = () => JSON.stringify([{ outpoint: `${T('1')}:0`, sats: 330, why: '' }, { outpoint: `${T('2')}:0`, sats: 330, why: 'pending witness' }]);
  const was = globalThis.fetch;
  globalThis.fetch = async (url) => new Response('Transaction not found', { status: String(url).endsWith(`/tx/${T('3')}`) ? 404 : 500 });
  try {
    const r = await s.w.outputsReport(s.store);
    const by = Object.fromEntries(r.rgb.map((o) => [o.outpoint, o]));
    assert.equal(by[`${T('2')}:0`].state, 'held');
    assert.equal(by[`${T('2')}:0`].why, 'pending witness');
    assert.equal(by[`${T('1')}:0`].state, 'empty');
    assert.equal(by[`${T('3')}:2`].state, 'dropped');
    assert.deepEqual(r.pendingReceives.map((x) => [x.batchTransferIdx, x.witness, x.at, x.expires]), [[7, true, 1700000000000, 1700086400000]]);
  } finally { globalThis.fetch = was; }
});

test('a move the engine refuses is never broadcast, and its invoice is given up', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 5000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('b', 0, [tok(800)])];
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb, coins: [{ outpoint: fee, txout: { value: 5000 }, is_spent: false }] });
  const failed = [];
  s.w.w.failTransfers = async (_o, idx) => { failed.push(idx); return true; };
  s.w.w.sendEnd = async () => { throw new Error('Invalid RGB transition'); };
  let broadcasts = 0;
  s.w.ensureBroadcast = async () => { broadcasts++; };
  const args = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2 };
  await assert.rejects(s.w.instantList(args, s.store), /Invalid RGB transition/);
  assert.equal(broadcasts, 0, 'not broadcast: the engine rolled its records back');
  assert.equal(failed.length, 1, 'its invoice is given up');
  // a broadcast that failed on the network is still sent again, and its invoice kept
  failed.length = 0;
  s.w.w.sendEnd = async () => { throw new Error('Failed broadcast: Esplora async error'); };
  await s.w.instantList(args, s.store).catch(() => {});
  assert.equal(broadcasts, 1);
  assert.equal(failed.length, 0);
});

test('free spare outputs gives up the invoices no transaction pays first', async () => {
  const s = wallet({ name: 'unpaid', lib: fakeLib(), chain: fakeChain() });
  s.w.w.sync = () => {};
  s.w.w.listUnspents = () => [];
  s.w.w.listUnspentsVanilla = async () => [];
  s.w.listAssets = async () => ({ nia: [], ifa: [] });
  s.w.w.spareUtxos = () => [];
  s.w.w.freeSpareUtxosBegin = async () => 'psbt';
  s.w.w.unpaidWitnessReceives = () => [12, 13];
  s.w.engineTransfers = (id) => (id ? [] : [12, 13, 14].map((i) => ({ kind: 'ReceiveWitness', status: 'WaitingCounterparty', batchTransferIdx: i, createdAt: i === 13 ? Math.floor(Date.now() / 1000) : 1700000000 })));
  const failed = [];
  s.w.w.failTransfers = async (_o, idx) => { failed.push(idx); return true; };
  const rep = await s.w.outputsReport(s.store);
  assert.equal(rep.unpaidReceives, 2);
  assert.deepEqual(rep.pendingReceives.map((p) => [p.batchTransferIdx, p.unpaid]).sort((x, y) => x[0] - y[0]), [[12, true], [13, true], [14, false]]);
  const r = await s.w.freeSpare({});
  assert.deepEqual(failed, [12], 'only the unpaid ones made over an hour ago (13 is a moment old: its transaction may not be seen yet)');
  assert.deepEqual(r, { txid: '', freed: 0, sats: 0, cancelled: 1 });
});

test('a lot queued for hours is given up, never moved with tokens that arrive later', async () => {
  const { LOT_QUEUE_MAX_MS } = await import('../src/rgb/LiteWallet.mjs');
  const s = wallet({ name: 'stale', lib: fakeLib(), chain: fakeChain() });
  const old = Date.now() - LOT_QUEUE_MAX_MS - 60_000;
  s.store.set('lotA', { role: 'seller', assetId: ASSET, amount: '250', priceSats: '5000', stage: 'queued', lotGroup: 'g', lotNo: 1, lots: 4, at: old });
  let advanced = 0;
  s.w.instantMove = async () => { advanced++; return { txid: T('7') }; };
  const changes = await s.w.instantProgress(s.store, s.store.all());
  assert.equal(advanced, 0, 'not moved');
  assert.equal(s.store.get('lotA').stage, 'cancelled');
  assert.equal(s.store.get('lotA').expired, true);
  assert.deepEqual(changes, [{ offerId: 'lotA', stage: 'cancelled', expired: true }]);
});

test('lots at once: the next lot waits until the previous move is taken in (refresh) and waits only for its block', async () => {
  const s = wallet({ name: 'chainwait', lib: fakeLib(), chain: fakeChain() });
  s.w.ownOutputWaitMs = 2000;
  const txid = T('9');
  let refreshed = 0, status = 'WaitingCounterparty';
  s.w.w.refresh = async () => { refreshed++; if (refreshed >= 2) status = 'WaitingConfirmations'; return {}; };
  s.w.w.listUnspents = () => [{ utxo: { outpoint: { txid, vout: 2 }, btcAmount: 1000, colorable: true, exists: true }, rgbAllocations: [] }];
  s.w.engineTransfers = () => [{ kind: 'Send', status, txid }];
  s.w.knowsTx = async () => true;
  const ok = await s.w.waitOwnOutput({}, `${txid}:2`, () => {}, 'hex', ASSET);
  assert.equal(ok, true);
  assert.ok(refreshed >= 2, 'refreshed until the move waits only for its block');
});

test('lots all at once: a lot the engine can\'t chain yet waits its turn (one per block) instead of leaving the market', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 20000, script: '5120btc', tx: 'bb' };
  chain.outs[`${T('5')}:2`] = { sats: 18000, script: '5120own', tx: 'cc' };
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(1500)])], coins: [{ outpoint: fee, txout: { value: 20000 }, is_spent: false }] });
  let n = 0;
  const color = s.w.w.colorSwap;
  s.w.w.colorSwap = async (...a) => { if (++n === 2) throw new Error('Internal error: swap PSBT: none of its inputs is an RGB output of this wallet'); return color(...a); };
  s.w.w.setOwnUnconfirmed = () => {};
  s.w.w.setSwapChangeVout = () => {};
  const lots = ['a', 'b', 'c'].map((c) => ({ offerId: `sw${c.repeat(12)}`, token: 'ab'.repeat(24), amount: '500', priceSats: '5000' }));
  const r = await s.w.instantListLots({ assetId: ASSET, lots, feeRate: 2 }, s.store);
  assert.deepEqual(r.lots.map((v) => v.stage), ['ready', 'moving', 'moving'], 'none taken off');
  assert.deepEqual([1, 2].map((k) => s.store.get(lots[k].offerId).stage), ['queued', 'queued']);
  assert.match(r.lots[1].waiting, /moves after the block of the lot before it/);
});

test('seller: a signed listing whose signature was dropped to free storage is signed again when the market asks', async () => {
  const chain = fakeChain();
  const coin = `${T('a')}:0`;
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [unspent('a', 0, [tok(500)])] });
  const args = { offerId: 'sw0123456789ab', assetId: ASSET, amount: '500', priceSats: '20000', market: 'https://maskedwallet.com', token: 'ab'.repeat(24) };
  const v = await s.w.instantList(args, s.store);
  assert.equal(v.stage, 'ready');
  // what the storage pruner leaves: on sale as far as this wallet knows, nothing to send
  s.store.set(args.offerId, { ...s.store.get(args.offerId), psbt: undefined, consignment: undefined, resign: true });
  const again = await s.w.instantList(args, s.store);
  assert.equal(again.stage, 'ready');
  assert.ok(again.psbt, 'signed again: never an empty listing for the market');
  assert.equal(again.sellerOutpoint, coin);
  assert.equal(s.log.filter((x) => x[0] === 'presign').length, 2);
  assert.ok(!s.store.get(args.offerId).resign);
});

test('outspend answers: "not spent" reused only when allowed (listings: 2 minutes), "spent" always kept', async () => {
  const chain = fakeChain();
  const s = wallet({ name: 'seller', lib: fakeLib(), chain, rgb: [] });
  const real = globalThis.fetch; let asked = 0;
  globalThis.fetch = async (u, i) => { if (/outspend/.test(String(u))) asked++; return real(u, i); };
  try {
    await s.w.outspend(T('a'), 0, 120_000); await s.w.outspend(T('a'), 0, 120_000);
    assert.equal(asked, 1, 'a listing looked at twice: one request');
    await s.w.outspend(T('a'), 0);
    assert.equal(asked, 2, 'before a move: always asked afresh');
    chain.spends[`${T('a')}:0`] = { spent: true, txid: T('b') };
    assert.equal((await s.w.outspend(T('a'), 0)).spent, true);
    assert.equal((await s.w.outspend(T('a'), 0)).spent, true);
    assert.equal(asked, 3, 'spent stays spent: kept');
  } finally { globalThis.fetch = real; }
});

test('lots in one transaction (2.30.2 engine): one move makes every lot, then each is signed', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 50000, script: '5120btc', tx: 'bb' };
  const rgb = [unspent('b', 0, [tok(1000)])];
  const coins = [{ outpoint: fee, txout: { value: 50000 }, is_spent: false }];
  const s = wallet({ name: 'lots', lib: fakeLib(), chain, rgb, coins });
  let lots = null, changeVout = null, psbtOuts = null;
  Object.assign(s.w.w, {
    setOwnUnconfirmed: () => {}, setSwapChangeVout: (v) => { changeVout = v; }, setSwapLots: (l) => { if (l) lots = l; },
    refresh: async () => {}, learnOwnOutputs: async () => {},
    colorSwap: async (online, psbt, assetId, amount, rid, vout) => { psbtOuts = JSON.parse(psbt).outs; s.log.push(['colorSwap', JSON.parse(psbt).ins, String(amount), vout]); return psbt; },
  });
  const list = [['l1', 300, 3000], ['l2', 300, 3300], ['l3', 400, 4400]].map(([offerId, amount, priceSats]) => ({ offerId: `sw${offerId}000000000a`, amount: String(amount), priceSats: String(priceSats), token: 'ab'.repeat(16) }));
  const out = await s.w.instantListLots({ assetId: ASSET, lots: list, feeRate: 2, market: 'https://signet.maskedwallet.com' }, s.store);
  assert.equal(s.log.filter((x) => x[0] === 'colorSwap').length, 1, 'one transaction for every lot');
  assert.equal(s.log.find((x) => x[0] === 'colorSwap')[2], '300', 'the first lot goes to the seal');
  assert.deepEqual(lots, [{ vout: 2, amount: 300 }, { vout: 3, amount: 400 }], 'the others on outputs 2 and 3');
  assert.equal(changeVout, 4, 'the rest of the tokens after the lots');
  assert.equal(psbtOuts.length, 5, 'seal, two lots, the rest of the tokens, the bitcoin back (the engine adds the commitment as output 0)');
  assert.deepEqual(psbtOuts.slice(0, 3).map((o) => o.sats), [330, 330, 330]);
  const signed = s.log.filter((x) => x[0] === 'presign').map((x) => x[1]);
  assert.deepEqual(signed, [`${T('5')}:1`, `${T('5')}:2`, `${T('5')}:3`], 'every lot signed on its own output');
  assert.equal(out.stage, 'ready');
});

test('lots: an engine without one-transaction lots moves them one after another, as before', async () => {
  const chain = fakeChain();
  const from = `${T('b')}:0`, fee = `${T('c')}:2`;
  chain.outs[from] = { sats: 1000, script: '5120rgb', tx: 'aa' };
  chain.outs[fee] = { sats: 50000, script: '5120btc', tx: 'bb' };
  const s = wallet({ name: 'lots2', lib: fakeLib(), chain, rgb: [unspent('b', 0, [tok(1000)])], coins: [{ outpoint: fee, txout: { value: 50000 }, is_spent: false }] });
  Object.assign(s.w.w, { setOwnUnconfirmed: () => {}, setSwapChangeVout: () => {}, refresh: async () => {}, learnOwnOutputs: async () => {} });
  assert.equal(s.w.canSplitOnce, false);
  const list = [['m1', 500], ['m2', 500]].map(([o, a]) => ({ offerId: `sw${o}000000000ab`, amount: String(a), priceSats: '5000', token: 'ab'.repeat(16) }));
  await s.w.instantListLots({ assetId: ASSET, lots: list, feeRate: 2, market: 'https://signet.maskedwallet.com' }, s.store).catch(() => {});
  assert.ok(s.log.filter((x) => x[0] === 'colorSwap').length >= 1);
  assert.ok(s.log.filter((x) => x[0] === 'colorSwap').every((x) => x[2] === '500'), 'one lot per move');
});

test('an NFT listing carries its files, each checked against its fingerprint before paying', async () => {
  const { listingMedia } = await import('../src/rgb/LiteWallet.mjs');
  const { createHash } = await import('node:crypto');
  const png = Buffer.from([137, 80, 78, 71, 5]);
  const digest = createHash('sha256').update(png).digest('hex');
  assert.deepEqual(listingMedia({ media: [{ digest, data: png.toString('base64') }] }), [{ digest, data: png.toString('base64') }]);
  assert.throws(() => listingMedia({}), /without its picture/);
  assert.throws(() => listingMedia({ media: [{ digest, data: Buffer.from([1]).toString('base64') }] }), /does not match/);
  assert.throws(() => listingMedia({ media: [{ digest: 'xx', data: '' }] }), /fingerprint/);
});

test('requests: a mint whose NFTs carry their picture inside keeps `preview` through the site request check (2.32.15)', async () => {
  const { swapParams } = await import('../src/dapp/requests.mjs');
  const script = '5120' + 'ab'.repeat(32);
  const nft = (n, preview) => ({ recipe: { ticker: 'WIZ', name: `SecretWiz #${n}`, details: null, precision: 0, ...(preview === undefined ? {} : { preview }) }, media: { mime: 'image/png', data: 'AA==' }, attachments: [], sealVout: n });
  const req = (mint) => ({ offerId: 'c0123456789aa', network: 'Signet', offer: { amount: '1', priceSats: '1000' }, listing: { mint: { ...nft(1, true), coin: { outpoint: `${'cd'.repeat(32)}:0`, sats: 2000, script }, payout: { script, sats: 1000 }, back: { script, sats: 500 }, sealSats: 330, ...mint } } });
  const one = swapParams('rgbInstantBuy', req({}));
  assert.equal(one.listing.mint.recipe.preview, true, 'kept on a single mint');
  const many = swapParams('rgbInstantBuy', req({ nfts: [nft(1, true), nft(2, true)] }));
  assert.deepEqual(many.listing.mint.nfts.map((x) => x.recipe.preview), [true, true], 'kept on each NFT of a batch');
  const plain = swapParams('rgbInstantBuy', req({ recipe: nft(1).recipe, nfts: [nft(1), nft(2, 'yes')] }));
  assert.equal('preview' in plain.listing.mint.recipe, false, 'absent stays absent');
  assert.deepEqual(plain.listing.mint.nfts.map((x) => 'preview' in x.recipe), [false, false], 'only `true` counts');
});

test('requests: getCapabilities tells the app\'s Market tab what this MASKED can mint, without connecting', async () => {
  const { makeHandler } = await import('../src/dapp/requests.mjs');
  const handle = makeHandler({ getPublic: async () => ({ address: 'tb1qexample', net: 'signet' }), getTrade: async () => null, getSites: async () => ({}), setSites: async () => {}, openApproval: async () => { throw new Error('no approval expected'); }, emitTo: () => {} });
  assert.deepEqual(await handle('https://signet.maskedwallet.com', 'getCapabilities', {}), { rgb: { mintBatchMax: 10, mintEmbed: true, mintFee: true, royalty: true, mintToken: true } });
});

test('royalty (2.32.17): the seller signs the price less the royalty; the buyer pays it in one more output, checked', async () => {
  const chain = fakeChain();
  // seller
  const s = wallet({ name: 'royseller', lib: fakeLib(), chain, rgb: [unspent('a', 0, [tok(500)])] });
  await s.w.instantList({ offerId: 'swroyalty0001', assetId: ASSET, amount: '500', priceSats: '20000', feeRate: 2, market: 'https://maskedwallet.com', token: 'ab'.repeat(24), royalty: { sats: '1000' } }, s.store);
  assert.deepEqual(s.log.find((x) => x[0] === 'presign'), ['presign', `${T('a')}:0`, '500', '19000'], 'signed for 20,000 less the 1,000 royalty');
  assert.equal(s.mem.swroyalty0001.royaltySats, '1000');
  await assert.rejects(s.w.instantList({ offerId: 'swroyalty0002', assetId: ASSET, amount: '500', priceSats: '20000', royalty: { sats: '2500' } }, s.store), /above 10%/);
  // buyer
  const seller = `${T('b')}:0`, coin = `${T('d')}:1`;
  chain.outs[seller] = { sats: 1000, script: '5120sell' };
  chain.outs[coin] = { sats: 30000, script: '5120buy', tx: 'dd' };
  const TR = `5120${'ab'.repeat(32)}`;
  const info = { sellerOutpoint: seller, sellerSats: 1000, sellerScript: '5120sell', payoutSats: 20000, opretScript: '6a20', templateTxid: T('6') };
  const listing = { psbt: JSON.stringify({ sig: true, info }), consignment: b64(enc({ valid: true, contractId: ASSET, sealAmount: 500 })), templateTxid: T('6'), royalty: { sats: '1000', script: TR } };
  const offer = { offerId: 'swroyalty0003', assetId: ASSET, amount: '500', priceSats: '20000', state: 'OPEN' };
  const mk = () => { const b = wallet({ name: 'roybuyer', lib: fakeLib(), chain, coins: [{ outpoint: coin, txout: { value: 30000 }, is_spent: false }] }); b.w.royaltyOutput = (p, script, sats) => { b.log.push(['royalty', script, String(sats)]); return p; }; return b; };
  const b = mk();
  assert.equal((await b.w.instantBuy({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store)).txid, T('f'));
  assert.deepEqual(b.log.find((x) => x[0] === 'royalty'), ['royalty', TR, '1000'], 'the royalty\'s output is added');
  // the same listing without its royalty: the seller's signed price doesn't match, nothing is paid
  const before = chain.posted.length;
  const x = mk();
  await assert.rejects(x.w.instantBuy({ offerId: 'swroyalty0004', network: 'Signet', offer: { ...offer, offerId: 'swroyalty0004' }, listing: { ...listing, royalty: undefined }, feeRate: 2 }, x.store), /signed price/);
  const y = mk();
  await assert.rejects(y.w.instantBuy({ offerId: 'swroyalty0005', network: 'Signet', offer: { ...offer, offerId: 'swroyalty0005' }, listing: { ...listing, royalty: { sats: '1000' } }, feeRate: 2 }, y.store), /address is not valid/);
  assert.equal(chain.posted.length, before);
});

test('a gift mint: the token on output 2 goes in before the NFTs, so the NFT sharing its output is adopted after it (no deadlock)', async () => {
  const chain = fakeChain();
  const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [] });
  const te = (x) => new TextEncoder().encode(x);
  let accepted = 0, failNext = true; const adopted = [];
  b.w.knowsTx = async () => true;
  b.w.esplora = async () => ({ text: async () => 'ff'.repeat(40) });
  b.w.lib.WasmWallet.completePresignedConsignment = () => new Uint8Array([1]);
  Object.defineProperty(b.w, 'engineV1', { get: () => true }); // engine v1
  b.w.postOwnV1 = async () => { if (failNext) { failNext = false; throw new Error('Block server: tx not found'); } accepted++; };
  // the first NFT sits on the token's witness-receive output: the engine only knows that output once the token is in
  Object.assign(b.w.w, { sync() {}, refresh() {}, adoptUdaGenesis: (g) => { if (!accepted) throw new Error('the claim\'s output isn\'t in this wallet yet: try again after the next refresh'); adopted.push(new TextDecoder().decode(g)); return {}; } });
  const id = 'cgift00000001';
  b.store.set(id, { role: 'buyer', mint: true, gift: true, txid: T('9'), batch: [{ genesis: b64(te('nft1')), files: [] }, { genesis: b64(te('nft2')), files: [] }],
    giftAccept: { consignment: b64(te('co-seal')), templateTxid: T('8') }, giftRecipientId: 'rid', giftInvoice: 'inv', posted: false, at: Date.now() });
  // the token can't go in yet: nothing adopted, the claim stays open
  assert.equal(await b.w.instantPost(id, b.store), false);
  assert.deepEqual(adopted, []);
  assert.equal(b.mem[id].posted, false);
  // next refresh: token in first, then both NFTs, in one pass
  assert.equal(await b.w.instantPost(id, b.store), true);
  assert.equal(accepted, 1);
  assert.deepEqual(adopted, ['nft1', 'nft2']);
  assert.equal(b.mem[id].giftDone, true);
  assert.equal(b.mem[id].posted, true);
});

test('a gift claim of 3 NFTs takes 3 of the launchpad\'s per-NFT coins in one combined transaction: layout, NFT outputs, the token kept to take in', async () => {
  const setup = ({ combinedEngine = true } = {}) => {
    const chain = fakeChain();
    const mine1 = `${T('d')}:1`, mine2 = `${T('d')}:2`;
    chain.outs[mine1] = { sats: 30000, script: '5120buy', tx: 'dd' };
    chain.outs[mine2] = { sats: 20000, script: '5120buy', tx: 'dd' };
    const coins = [0, 1, 2].map((k) => ({ outpoint: `${T(String(k + 1))}:0`, sats: 330, script: '5120' + 'ee'.repeat(32) }));
    for (const c of coins) chain.outs[c.outpoint] = { sats: 330, script: '5120' + 'ee'.repeat(32), tx: 'ee' };
    const b = wallet({ name: 'claimer', lib: fakeLib(), chain, coins: [{ outpoint: mine1, txout: { value: 30000 }, is_spent: false }, { outpoint: mine2, txout: { value: 20000 }, is_spent: false }] });
    const seen = {};
    if (combinedEngine) {
      Object.assign(b.w.lib.WasmWallet, {
        presignedCombinedClaim: (tpls, cons, ins, seal, outs, txs) => { Object.assign(seen, { tpls, ins: ins.map((i) => i.outpoint), seal, outs, txs, cons: cons.map((c) => new TextDecoder().decode(c)) }); return { psbt: JSON.stringify({ seal, n: tpls.length }), consignment: enc({ combined: tpls.length }), txid: T('9') }; },
        psbtExtractHexCosignedCombined: (p, n) => { seen.extractN = n; return JSON.stringify({ seal: JSON.parse(p).seal, partial: true }); },
        checkCosignedCombinedPartial: (tpls, hexTx, seal) => { const j = JSON.parse(hexTx); if (!j.partial || j.seal !== seal) throw new Error('the seal does not pay the buyer'); return T('9'); },
      });
    }
    Object.defineProperty(b.w, 'canClaimMintGift', { get: () => true });
    b.w.sign = (p) => p;
    b.w.onchainReceive = async ({ amount }) => { seen.receive = amount; return { invoice: 'rgb:inv-gift-abcd', recipientId: 'rgift' }; };
    seen.vouts = [];
    Object.assign(b.w.w, { udaGenesisFor: (ticker, name, details, precision, media, mime, atts, txid, vout) => { seen.vouts.push([name, txid, vout]); return { assetId: `rgb:nft-${name}`, consignment: new TextEncoder().encode(`g:${name}`) }; } });
    const nft = (i, vout) => ({ recipe: { ticker: 'NOGS', name: `Noggles #${i}`, precision: 0 }, media: { mime: 'image/png', data: b64(new Uint8Array([137, 80, 78, 71])) }, attachments: [], sealVout: vout });
    const info = (c) => JSON.stringify({ info: { sellerOutpoint: c.outpoint, sellerSats: 330, payoutSats: 660, sellerScript: c.script, payoutScript: c.script } });
    const listing = { mint: { gift: {
      assetId: ASSET, perNft: '22', units: '66', combined: true,
      coins: coins.map((c) => ({ ...c, claimPsbt: info(c), consignment: b64(enc({ coin: c.outpoint })), salePriceSats: 330 })),
      sealVout: 2, sealSats: 330, price: { script: '5120' + 'aa'.repeat(32), sats: 3000 },
      nfts: [nft(1, 2), nft(2, 6), nft(3, 7)],
    } } };
    const offer = { offerId: 'cgift3nfts0001', amount: '3', priceSats: '3000', state: 'OPEN' };
    return { b, chain, coins, listing, offer, seen, nft };
  };

  const { b, coins, listing, offer, seen } = setup();
  const r = await b.w.mintClaimGift({ offerId: offer.offerId, network: 'Signet', offer, listing, feeRate: 2 }, b.store);
  assert.equal(r.txid, T('9'));
  assert.equal(seen.receive, 66, 'one receive for every coin\'s token, on the one seal');
  assert.deepEqual(seen.tpls, listing.mint.gift.coins.map((c) => c.claimPsbt), 'the coins\' templates, unsigned, in the claim\'s order');
  assert.deepEqual(seen.cons, coins.map((c) => JSON.stringify({ coin: c.outpoint })));
  assert.equal(seen.ins.length >= 2, true, 'two of this wallet\'s coins at least (input 2 is this wallet\'s)');
  // outputs after the payouts: the price, the two extra NFTs' seals (on the RGB side, so they can be taken in), the change
  assert.deepEqual(seen.outs.slice(0, 3), [{ script: '5120' + 'aa'.repeat(32), sats: 3000 }, { script: '5120rgb', sats: 330 }, { script: '5120rgb', sats: 330 }]);
  assert.equal(seen.outs.length, 4, 'and the change');
  assert.equal(seen.outs[3].script, '5120own');
  // the NFTs: the first on the seal (2), the others after the price (3 coins: payouts 1, 3, 4; price 5; NFTs 6, 7)
  assert.deepEqual(seen.vouts, [['Noggles #1', T('9'), 2], ['Noggles #2', T('9'), 6], ['Noggles #3', T('9'), 7]]);
  assert.equal(seen.extractN, 3, 'the escrow\'s 3 inputs are left for it to sign');
  assert.equal(r.contracts.length, 3);
  const e = b.mem[offer.offerId];
  assert.equal(e.batch.length, 3);
  assert.equal(e.giftAccept.templateTxid, T('9'), 'the token goes in from the combined consignment, by the claim\'s txid');
  assert.equal(JSON.parse(new TextDecoder().decode(unb64(e.giftAccept.consignment))).combined, 3);
  assert.equal(e.giftInvoice, 'rgb:inv-gift-abcd');

  // refusals: a coin that isn't what the claim says; NFTs on outputs this wallet doesn't make; an older engine
  const x = setup();
  x.listing.mint.gift.coins[1].sats = 1000;
  await assert.rejects(x.b.w.mintClaimGift({ offerId: 'cgift3nfts0002', network: 'Signet', offer: x.offer, listing: x.listing, feeRate: 2 }, x.b.store), /gift coin doesn't match/);
  const y = setup();
  y.listing.mint.gift.nfts[1] = y.nft(2, 4);
  await assert.rejects(y.b.w.mintClaimGift({ offerId: 'cgift3nfts0003', network: 'Signet', offer: y.offer, listing: y.listing, feeRate: 2 }, y.b.store), /output MASKED doesn't make/);
  const z = setup();
  z.listing.mint.gift.units = '44';
  await assert.rejects(z.b.w.mintClaimGift({ offerId: 'cgift3nfts0004', network: 'Signet', offer: z.offer, listing: z.listing, feeRate: 2 }, z.b.store), /amount is not valid/);
  // a coin whose template pays the launchpad more than the offer shows (bitcoin hidden in a payout) is refused
  const h = setup();
  h.listing.mint.gift.coins[2].claimPsbt = JSON.stringify({ info: { sellerOutpoint: h.coins[2].outpoint, sellerSats: 330, payoutSats: 330 + 50_000, sellerScript: h.coins[2].script, payoutScript: h.coins[2].script } });
  await assert.rejects(h.b.w.mintClaimGift({ offerId: 'cgift3nfts0006', network: 'Signet', offer: h.offer, listing: h.listing, feeRate: 2 }, h.b.store), /asks for more than the claim shows/);
  const old = setup({ combinedEngine: false });
  await assert.rejects(old.b.w.mintClaimGift({ offerId: 'cgift3nfts0005', network: 'Signet', offer: old.offer, listing: old.listing, feeRate: 2 }, old.b.store), /Update MASKED/);
});


test('a gift claim\'s approval: what goes to the launchpad with the gift coins, counted in "You pay"', () => {
  assert.equal(giftSatsOf(null), 0, 'not a gift claim');
  assert.equal(giftSatsOf({ salePriceSats: 1 }), 1, 'one coin');
  assert.equal(giftSatsOf({ coins: [{ salePriceSats: 1 }, { salePriceSats: 1 }, { salePriceSats: 1 }, { salePriceSats: 1 }] }), 4, 'four coins combined: 4 sats');
  assert.equal(giftSatsOf({ coins: [{ salePriceSats: -5 }, { salePriceSats: 'x' }] }), 0, 'never negative');
});
