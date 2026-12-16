// What a site may ask MASKED (window.masked), checked and answered the same way in the Chrome extension (its
// background) and in the phone app (the in-app market). Read-only calls are answered here; anything that needs a key
// goes to openApproval, which shows the wallet's approval screen. The caller supplies where things are stored.
import * as btc from '@scure/btc-signer';
import { bech32m, hex } from '@scure/base';
import { BUY_FEE_MIN, royaltyOf } from '../rgb/swap.mjs';
/** P2P steps that follow one the person approved (they run on their own) or end it: only for the site that started it. */
const P2P_FOLLOW = ['rgbP2pSaleCommit', 'rgbP2pBuyAccept', 'rgbP2pSaleFinish', 'rgbP2pCancel', 'rgbReleaseTrade'];

export const NETS = {
  main: { ord: 'https://ordinals.com', api: 'https://mempool.space/api/', unisat: 'livenet', chain: 'BITCOIN_MAINNET', name: 'Bitcoin Mainnet' },
  signet: { ord: 'https://signet.ordinals.com', api: 'https://mempool.space/signet/api/', unisat: 'testnet', chain: 'BITCOIN_SIGNET', name: 'Bitcoin Signet' },
};
// MASKED runs on Mainnet and Signet. UniSat reports Signet as "testnet", so that name maps to Signet.
const FROM_UNISAT = { livenet: 'main', mainnet: 'main', testnet: 'signet', signet: 'signet' };
const FROM_CHAIN = { BITCOIN_MAINNET: 'main', BITCOIN_SIGNET: 'signet' };

export const TRADE_SITES = new Set(['https://maskedwallet.com', 'https://www.maskedwallet.com']);
/** How long a remembered RGB token list answers a site that's allowed to see it, without asking again. */
export const RGB_SHARE_FRESH_MS = 30 * 60_000;

export const err = (code, message) => Object.assign(new Error(message), { code });
export const chainInfo = (net) => ({ enum: NETS[net].chain, name: NETS[net].name, network: NETS[net].unisat });

async function api(net, path, init) {
  const r = await fetch(NETS[net].api + path, init);
  const t = await r.text();
  if (!r.ok) throw err(4000, t || `Network error ${r.status}`);
  return t;
}

const checkTicker = (t) => {
  const ticker = String(t || '').trim();
  if (!ticker || new TextEncoder().encode(ticker).length > 6) throw err(4000, 'ticker must be a BRC-20 (4) or BRC2.0 (5-6) ticker.');
  return ticker;
};
/** An optional RGB asset ID: '' or rgb:… */
const optAssetId = (v) => {
  const s = v == null ? '' : String(v).trim();
  if (s && !/^rgb:[A-Za-z0-9~_\-!$.%]{10,120}$/.test(s)) throw err(4000, 'assetId must be an RGB asset ID (rgb:…).');
  return s;
};
/** A swap request's fields, checked for shape and size (the wallet checks the substance). */
export function swapParams(method, p) {
  const id = String(p.offerId ?? '');
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(id)) throw err(4000, 'offerId must be a short id.');
  const o = p.offer;
  if (!o || typeof o !== 'object') throw err(4000, 'offer is required: { assetId, amount, priceSats, state }.');
  const offer = { offerId: o.offerId == null ? undefined : String(o.offerId), assetId: optAssetId(o.assetId), amount: String(o.amount ?? ''), priceSats: String(o.priceSats ?? ''), state: o.state == null ? undefined : String(o.state).slice(0, 20) };
  // a launchpad claim this wallet mints (2.32.1) has no asset ID yet: it's minted in the claim
  const minting = method === 'rgbInstantBuy' && p.listing && typeof p.listing === 'object' && p.listing.mint && typeof p.listing.mint === 'object';
  if ((!offer.assetId && !minting) || !/^\d{1,20}$/.test(offer.amount) || !/^\d{1,16}$/.test(offer.priceSats)) throw err(4000, 'offer needs assetId, amount and priceSats as whole numbers.');
  const out = { offerId: id, offer, network: p.network == null ? undefined : String(p.network).slice(0, 20) };
  const str = (v, max, what) => { if (typeof v !== 'string' || !v || v.length > max) throw err(4000, `${what} is missing or too large.`); return v; };
  if (method === 'rgbBuyPrepare' && p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= 1 && f <= 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.'); out.feeRate = f; }
  if (method === 'rgbSalePrepare') {
    const s = p.session;
    if (!s || typeof s !== 'object') throw err(4000, 'session (from the buyer) is required.');
    out.session = Object.fromEntries(['offerId', 'assetId', 'amount', 'priceSats', 'buyerInvoice', 'buyerSeal', 'buyerOutpoint', 'buyerInputSats', 'buyerChangeScript', 'feeSats'].map((k) => [k, String(s[k] ?? '').slice(0, 3000)]));
  }
  if (method === 'rgbBuySign') { out.psbt = str(p.psbt, 200_000, 'psbt'); out.consignment = str(p.consignment, 4_000_000, 'consignment'); }
  if (method === 'rgbSaleComplete') out.psbt = str(p.psbt, 200_000, 'psbt');
  // an Instant buy works out its own fee (no RGB engine rounding), so it can use an economy rate below 1 sat/vB
  if (method === 'rgbInstantBuy' && p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= BUY_FEE_MIN && f <= 500)) throw err(4000, `feeRate must be between ${BUY_FEE_MIN} and 500 sat/vB.`); out.feeRate = f; }
  if (['rgbInstantList', 'rgbInstantCancel'].includes(method) && p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= 1 && f <= 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.'); out.feeRate = f; }
  // an NFT's name, for the approval screen only (the wallet checks the NFT itself)
  if (['rgbInstantList', 'rgbInstantBuy', 'rgbInstantCancel'].includes(method) && p.nft && typeof p.nft === 'object') {
    out.nft = { name: String(p.nft.name || '').replace(/[<>]/g, '').slice(0, 60) };
  }
  if (method === 'rgbInstantList') {
    // where the wallet sends the signed listing if it's signed later (after the tokens move): https only
    let u; try { u = new URL(String(p.market || '')); } catch { throw err(4000, 'market must be the market\'s address.'); }
    if (!(u.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname))) throw err(4000, 'market must be an https address.');
    if (!/^[0-9a-f]{32,128}$/.test(String(p.token || ''))) throw err(4000, 'token (the seller token from listing) is required.');
    out.market = u.origin + u.pathname.replace(/\/+$/, ''); out.token = String(p.token);
    // the collection's royalty on resale (2.32.17), from the market's offer: the seller signs the price less it
    if (p.royalty != null) out.royalty = royaltyParam(p.royalty, offer.priceSats, false);
  }
  if (method === 'rgbInstantCancel' && p.sellerOutpoint != null) {
    // a listing another copy of this wallet made: cancelled from its output (the market shows it)
    if (!/^[0-9a-f]{64}:\d{1,5}$/.test(String(p.sellerOutpoint))) throw err(4000, 'sellerOutpoint must be txid:vout.');
    out.sellerOutpoint = String(p.sellerOutpoint);
  }
  // wallet-to-wallet swaps in UniSat's P2P flow (2.31): PSBTs as hex, the commitment as a hex signature
  const hexOf = (v, max, what) => { const x = str(v, max, what); if (!/^[0-9a-fA-F]+$/.test(x) || x.length % 2) throw err(4000, `${what} must be hex.`); return x.toLowerCase(); };
  if (['rgbP2pList', 'rgbP2pBuyPrepare'].includes(method)) out.partial = p.partial === true;
  if (method === 'rgbP2pBuyPrepare') {
    const s = p.seller;
    if (!s || typeof s !== 'object') throw err(4000, 'seller (the listing\'s RGB output) is required.');
    if (!/^[0-9a-fA-F]{64}$/.test(String(s.sealTxid || '')) || !Number.isInteger(Number(s.sealVout)) || Number(s.sealVout) < 0 || !(Number(s.sealSatoshis) > 0) || !Number.isSafeInteger(Number(s.sealSatoshis))) throw err(4000, 'seller needs sealTxid, sealVout and sealSatoshis.');
    const addr = String(s.address || '');
    if (!/^[A-Za-z0-9]{14,100}$/.test(addr)) throw err(4000, 'seller.address must be a Bitcoin address.');
    out.seller = { sealTxid: String(s.sealTxid).toLowerCase(), sealVout: Number(s.sealVout), sealSatoshis: Number(s.sealSatoshis), sealScriptPubKey: hexOf(s.sealScriptPubKey, 200, 'seller.sealScriptPubKey'), address: addr };
    if (p.sealAmount != null) { if (!/^\d{1,20}$/.test(String(p.sealAmount))) throw err(4000, 'sealAmount must be a whole number.'); out.sealAmount = String(p.sealAmount); }
    if (p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= 1 && f <= 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.'); out.feeRate = f; }
  }
  if (method === 'rgbP2pSaleSign') {
    const inv = str(p.invoice, 4000, 'invoice');
    if (!/^rgb:/i.test(inv)) throw err(4000, 'invoice must be the buyer\'s RGB invoice.');
    out.invoice = inv; out.draftPsbtHex = hexOf(p.draftPsbtHex, 200_000, 'draftPsbtHex');
  }
  if (method === 'rgbP2pBuySign') {
    out.coloredPsbtHex = hexOf(p.coloredPsbtHex, 400_000, 'coloredPsbtHex');
    if (p.txid != null) { if (!/^[0-9a-fA-F]{64}$/.test(String(p.txid))) throw err(4000, 'txid must be a transaction id.'); out.txid = String(p.txid).toLowerCase(); }
  }
  if (method === 'rgbP2pSaleCommit') out.buyerSignedPsbtHex = hexOf(p.buyerSignedPsbtHex, 400_000, 'buyerSignedPsbtHex');
  if (method === 'rgbP2pBuyAccept') { const c = String(p.commitment ?? p.backendCommit ?? ''); if (!/^[0-9a-fA-F]{128}$/.test(c)) throw err(4000, 'commitment must be the seller\'s signature (hex).'); out.commitment = c.toLowerCase(); }
  if (method === 'rgbInstantBuy' && minting) {
    // the NFT's recipe and files, and the claim's outputs (the wallet checks them before signing)
    const m = p.listing.mint, o = (x, what) => { if (!x || typeof x !== 'object') throw err(4000, `${what} is required.`); return x; };
    const r = o(m.recipe, 'listing.mint.recipe'), md = o(m.media, 'listing.mint.media'), coin = o(m.coin, 'listing.mint.coin'), pay = o(m.payout, 'listing.mint.payout'), back = o(m.back, 'listing.mint.back');
    if (!/^[0-9a-f]{64}:\d{1,5}$/.test(String(coin.outpoint || ''))) throw err(4000, 'listing.mint.coin.outpoint must be txid:vout.');
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    if (atts.length > 20) throw err(4000, 'listing.mint.attachments: too many files.');
    out.listing = { mint: {
      recipe: { ticker: str(r.ticker, 8, 'recipe.ticker'), name: str(r.name, 60, 'recipe.name'), details: r.details == null ? null : String(r.details).slice(0, 255), precision: 0, ...(r.preview === true ? { preview: true } : {}) },
      media: { mime: str(md.mime, 40, 'media.mime'), data: str(md.data, 3_000_000, 'media.data') },
      attachments: atts.map((a) => ({ mime: str(a?.mime, 60, 'attachment.mime'), data: str(a?.data, 3_000_000, 'attachment.data') })),
      coin: { outpoint: String(coin.outpoint), sats: Number(coin.sats), script: str(coin.script, 200, 'coin.script') },
      payout: { script: str(pay.script, 200, 'payout.script'), sats: Number(pay.sats) },
      back: { script: str(back.script, 200, 'back.script'), sats: Number(back.sats) },
      sealVout: Number(m.sealVout), sealSats: Number(m.sealSats),
      // token gift (SIGNET-DRAFT): the pre-signed gift coin, its consignment and the co-seal outputs. Kept through the
      // provider so mintClaim can route to the gift path; the wallet re-checks every field before it signs.
      ...(m.gift && typeof m.gift === 'object' ? { gift: {
        assetId: str(m.gift.assetId, 120, 'gift.assetId'),
        perNft: String(m.gift.perNft),
        // a combined gift claim: several per-NFT coins (2 to 10), each with its template and consignment
        ...(Array.isArray(m.gift.coins) ? {
          combined: true,
          coins: (m.gift.coins.length < 2 || m.gift.coins.length > 10 ? (() => { throw err(4000, 'gift.coins: 2 to 10 coins.'); })() : m.gift.coins).map((c, i) => ({
            outpoint: str(c?.outpoint, 80, `gift.coins[${i}].outpoint`), sats: Number(c?.sats), script: str(c?.script, 200, `gift.coins[${i}].script`),
            claimPsbt: str(c?.claimPsbt, 200_000, `gift.coins[${i}].claimPsbt`), consignment: str(c?.consignment, 4_000_000, `gift.coins[${i}].consignment`),
            salePriceSats: Number(c?.salePriceSats),
          })),
        } : {
          consignment: str(m.gift.consignment, 4_000_000, 'gift.consignment'),
          claimPsbt: str(m.gift.claimPsbt, 200_000, 'gift.claimPsbt'),
          coin: { outpoint: String(m.gift.coin?.outpoint || ''), sats: Number(m.gift.coin?.sats), script: str(m.gift.coin?.script, 200, 'gift.coin.script') },
          back: { script: str(m.gift.back?.script, 200, 'gift.back.script'), sats: Number(m.gift.back?.sats) },
          salePriceSats: Number(m.gift.salePriceSats),
        }),
        sealVout: Number(m.gift.sealVout), sealSats: Number(m.gift.sealSats),
        price: { script: str(m.gift.price?.script, 200, 'gift.price.script'), sats: Number(m.gift.price?.sats) },
        // batch: the token amount on the first NFT's output (units = perNft * NFTs), and all the NFTs this claim mints
        units: String(m.gift.units ?? m.gift.perNft),
        ...(Array.isArray(m.gift.nfts) && m.gift.nfts.length ? {
          nfts: (m.gift.nfts.length > 10 ? (() => { throw err(4000, 'gift.nfts: 10 NFTs at most.'); })() : m.gift.nfts).map((x, i) => {
            const xr = o(x?.recipe, `gift.nfts[${i}].recipe`), xm = o(x?.media, `gift.nfts[${i}].media`);
            const xa = Array.isArray(x.attachments) ? x.attachments : [];
            if (xa.length > 20) throw err(4000, 'gift.nfts: too many files.');
            return {
              recipe: { ticker: str(xr.ticker, 8, 'recipe.ticker'), name: str(xr.name, 60, 'recipe.name'), details: xr.details == null ? null : String(xr.details).slice(0, 255), precision: 0, ...(xr.preview === true ? { preview: true } : {}) },
              media: { mime: str(xm.mime, 40, 'media.mime'), data: str(xm.data, 3_000_000, 'media.data') },
              attachments: xa.map((y) => ({ mime: str(y?.mime, 60, 'attachment.mime'), data: str(y?.data, 3_000_000, 'attachment.data') })),
              sealVout: Number(x.sealVout),
            };
          }),
        } : {}),
      } } : {}),
    } };
    // a batch mint (2.32.2): each NFT's recipe and files, and its output
    if (Array.isArray(m.nfts) && m.nfts.length) {
      if (m.nfts.length > 10) throw err(4000, 'listing.mint.nfts: 10 NFTs at most.');
      out.listing.mint.nfts = m.nfts.map((x, i) => {
        const xr = o(x?.recipe, `listing.mint.nfts[${i}].recipe`), xm = o(x?.media, `listing.mint.nfts[${i}].media`);
        const xa = Array.isArray(x.attachments) ? x.attachments : [];
        if (xa.length > 20) throw err(4000, 'listing.mint.nfts: too many files.');
        return {
          recipe: { ticker: str(xr.ticker, 8, 'recipe.ticker'), name: str(xr.name, 60, 'recipe.name'), details: xr.details == null ? null : String(xr.details).slice(0, 255), precision: 0, ...(xr.preview === true ? { preview: true } : {}) },
          media: { mime: str(xm.mime, 40, 'media.mime'), data: str(xm.data, 3_000_000, 'media.data') },
          attachments: xa.map((y) => ({ mime: str(y?.mime, 60, 'attachment.mime'), data: str(y?.data, 3_000_000, 'attachment.data') })),
          sealVout: Number(x.sealVout),
        };
      });
    }
  } else if (method === 'rgbInstantBuy') {
    const l = p.listing;
    if (!l || typeof l !== 'object') throw err(4000, 'listing (the signed listing from the market) is required.');
    out.listing = { psbt: str(l.psbt, 20_000, 'listing.psbt'), consignment: str(l.consignment, 4_000_000, 'listing.consignment'), templateTxid: str(l.templateTxid, 64, 'listing.templateTxid') };
    // a co-signed claim (a launchpad): the seller's signature comes last, from the launchpad, while the claim holds
    if (l.cosign === true) out.listing.cosign = true;
    // the collection's royalty (2.32.17): the buyer's wallet pays it in one more output, out of the seller's price
    if (l.royalty != null) out.listing.royalty = royaltyParam(l.royalty, offer.priceSats, true);
    // an NFT listing's files (picture, metadata.json): the wallet checks each against the NFT
    if (Array.isArray(l.media)) {
      if (l.media.length > 21) throw err(4000, 'listing.media: too many files.');
      out.listing.media = l.media.map((m) => ({ digest: str(m?.digest, 64, 'listing.media.digest'), data: str(m?.data, 2_000_000, 'listing.media.data') }));
    }
  }
  return out;
}
/** A royalty as a site sends it ({ sats, script?, address? }), checked like the wallet will (royaltyOf). */
function royaltyParam(v, priceSats, needScript) {
  let r;
  try { r = royaltyOf(v, priceSats, { needScript }); } catch (e) { throw err(4000, String(e?.message || e)); }
  return r ? { sats: String(r.sats), ...(r.script ? { script: r.script } : {}), ...(r.address ? { address: r.address.replace(/[^a-z0-9]/gi, '') } : {}) } : undefined;
}
/** A listing in lots: 2 to MAX_LOTS Instant listings of one token, made from one split. */
export const MAX_LOTS = 10;
export function lotsParams(p) {
  const assetId = optAssetId(p.assetId);
  if (!assetId) throw err(4000, 'assetId is required.');
  const lots = Array.isArray(p.lots) ? p.lots : null;
  if (!lots || lots.length < 2 || lots.length > MAX_LOTS) throw err(4000, `lots: 2 to ${MAX_LOTS} lots, each { offerId, token, amount, priceSats }.`);
  const out = lots.map((l) => {
    const offerId = String(l?.offerId ?? '');
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(offerId)) throw err(4000, 'Each lot needs a short offerId.');
    if (!/^[0-9a-f]{32,128}$/.test(String(l?.token || ''))) throw err(4000, 'Each lot needs its seller token from the market.');
    const amount = String(l?.amount ?? ''), priceSats = String(l?.priceSats ?? '');
    if (!/^\d{1,20}$/.test(amount) || !/^\d{1,16}$/.test(priceSats) || BigInt(amount) <= 0n || BigInt(priceSats) <= 0n) throw err(4000, 'Each lot needs amount and priceSats as whole numbers above 0.');
    return { offerId, token: String(l.token), amount, priceSats };
  });
  if (new Set(out.map((x) => x.offerId)).size !== out.length) throw err(4000, 'The same lot is in the list twice.');
  let u; try { u = new URL(String(p.market || '')); } catch { throw err(4000, 'market must be the market\'s address.'); }
  if (!(u.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname))) throw err(4000, 'market must be an https address.');
  const res = { assetId, lots: out, market: u.origin + u.pathname.replace(/\/+$/, ''), network: p.network == null ? undefined : String(p.network).slice(0, 20) };
  if (p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= 1 && f <= 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.'); res.feeRate = f; }
  return res;
}
/** A sweep: 1 to MAX_SWEEP Instant listings of one token, each checked like a single Instant buy. */
export const MAX_SWEEP = 20;
function sweepParams(p) {
  const items = Array.isArray(p.items) ? p.items : null;
  if (!items || !items.length) throw err(4000, 'items (the Instant listings to buy) is required.');
  if (items.length > MAX_SWEEP) throw err(4000, `At most ${MAX_SWEEP} listings at once.`);
  const out = items.map((x) => swapParams('rgbInstantBuy', { ...(x || {}), network: p.network }));
  const ids = new Set(out.map((x) => x.offerId));
  if (ids.size !== out.length) throw err(4000, 'The same listing is in the list twice.');
  // NFTs (2.32.4): several different NFTs at once, each its own asset, bought one after another
  const nft = p.nft === true;
  if (!nft && new Set(out.map((x) => x.offer.assetId)).size !== 1) throw err(4000, 'A sweep buys one token: every listing must be for the same asset.');
  if (nft && new Set(out.map((x) => x.offer.assetId)).size !== out.length) throw err(4000, 'The same NFT is in the list twice.');
  /** @type {any} */
  const res = { items: out.map(({ network: _n, ...x }) => x), network: p.network == null ? undefined : String(p.network).slice(0, 20), ...(nft ? { nft: true } : {}) };
  if (p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= BUY_FEE_MIN && f <= 500)) throw err(4000, `feeRate must be between ${BUY_FEE_MIN} and 500 sat/vB.`); res.feeRate = f; }
  return res;
}
/** Several NFTs listed at once (2.32.4): each { offerId, offer: { assetId, amount: '1', priceSats }, token, nft: { name } }, one market. */
export const MAX_LIST_MANY = 20;
export function listManyParams(p) {
  const items = Array.isArray(p.items) ? p.items : null;
  if (!items || !items.length) throw err(4000, 'items (the NFTs to list) is required.');
  if (items.length > MAX_LIST_MANY) throw err(4000, `At most ${MAX_LIST_MANY} NFTs at once.`);
  const out = items.map((x) => swapParams('rgbInstantList', { ...(x || {}), market: p.market, network: p.network }));
  if (new Set(out.map((x) => x.offerId)).size !== out.length) throw err(4000, 'The same listing is in the list twice.');
  if (new Set(out.map((x) => x.offer.assetId)).size !== out.length) throw err(4000, 'The same NFT is in the list twice.');
  if (out.some((x) => x.offer.amount !== '1')) throw err(4000, 'Each NFT is listed whole: amount 1.');
  /** @type {any} */
  const res = { items: out.map(({ network: _n, market: _m, ...x }) => x), market: out[0].market, network: p.network == null ? undefined : String(p.network).slice(0, 20) };
  if (p.feeRate != null) { const f = Number(p.feeRate); if (!(f >= 1 && f <= 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.'); res.feeRate = f; }
  return res;
}
const checkAmount = (a) => { if (!/^\d+(\.\d+)?$/.test(String(a || '')) || /^0+(\.0+)?$/.test(String(a))) throw err(4000, 'amount must be a positive number.'); return String(a); };
/** What a site sees of private trading: the trade address and the Shielded totals. */
export const tradeView = (t) => ({ address: t.address, publicKey: t.publicKey, index: t.index, features: t.features || [], shielded: { sats: t.shielded?.sats || 0, tokens: (t.shielded?.tokens || []).map((x) => ({ ticker: x.tick, amount: String(x.amt) })), transfers: t.shielded?.transfers || [] } });

/**
 * @param {{ getPublic: () => Promise<any>, getTrade: () => Promise<any>, getSites: () => Promise<Record<string, any>>,
 *   setSites: (s: Record<string, any>) => Promise<void>, openApproval: (origin: string, method: string, params: any) => Promise<any>,
 *   emitTo: (origin: string, event: string, data: any) => void, getRgbShare?: ((net: string, address: string) => Promise<{ at: number, list: any[] } | null>) | null,
 *   getRgbReady?: ((net: string) => Promise<any>) | null }} deps
 * @returns {(origin: string, method: string, params: any) => Promise<any>}
 */
export function makeHandler({ getPublic, getTrade, getSites, setSites, openApproval, emitTo, getRgbShare = null, getRgbReady = null }) {
  return async function handle(origin, method, params) {
    const pub = await getPublic();
    if (!pub?.address) throw err(4100, 'Open MASKED and set up a wallet first.');
    const net = pub.net;
    const sites = await getSites();
    const connected = !!sites[origin];
    const needConnected = () => { if (!connected) throw err(4100, 'This site is not connected. Call requestAccounts() first.'); };
    const needTrade = () => { tradeSite(); if (!sites[origin]?.trade) throw err(4100, 'Private trading is not allowed for this site. Call getTradeAccount() first.'); };
    // private trading is offered to MASKED's own website only, for now
    const tradeSite = () => { if (!TRADE_SITES.has(origin)) throw err(4200, 'Private trading is not available on this site.'); };

    switch (method) {
      case 'getNetwork': return NETS[net].unisat;
      case 'getChain': return chainInfo(net);
      // what this MASKED can do, for a site that can't read the extension's provider (the phone app's Market tab): the same
      // flags the extension's window.masked.rgb carries (mint several NFTs in one claim, 2.32.2; with the picture inside, 2.32.15)
      case 'getCapabilities': return { rgb: { mintBatchMax: 10, mintEmbed: true, mintFee: true, royalty: true, mintToken: true } };
      case 'getAccounts': return connected ? [pub.address] : [];
      case 'requestAccounts': {
        if (connected) return [pub.address];
        const res = await openApproval(origin, 'requestAccounts', {});
        const s = await getSites();
        s[origin] = { connectedAt: Date.now() };
        await setSites(s);
        return res;
      }
      case 'disconnect': {
        const s = await getSites(); delete s[origin]; await setSites(s);
        emitTo(origin, 'accountsChanged', []);
        return true;
      }
      case 'getPublicKey': needConnected(); return pub.publicKey;
      case 'getShieldedAddress': needConnected(); return pub.shieldedAddress;
      case 'getBalance': {
        needConnected();
        const a = JSON.parse(await api(net, `address/${pub.address}`));
        const confirmed = a.chain_stats.funded_txo_sum - a.chain_stats.spent_txo_sum;
        const unconfirmed = a.mempool_stats.funded_txo_sum - a.mempool_stats.spent_txo_sum;
        return { confirmed, unconfirmed, total: confirmed + unconfirmed };
      }
      case 'switchNetwork': {
        needConnected();
        const target = FROM_UNISAT[String(params.network || '').toLowerCase()];
        if (!target) throw err(4000, `Unknown network "${params.network}". MASKED supports livenet (Mainnet) and signet.`);
        if (target === net) return NETS[net].unisat;
        await openApproval(origin, 'switchNetwork', { target });
        return NETS[target].unisat;
      }
      case 'switchChain': {
        needConnected();
        const target = FROM_CHAIN[params.chain];
        if (!target) throw err(4000, `Unsupported chain "${params.chain}". MASKED supports BITCOIN_MAINNET and BITCOIN_SIGNET.`);
        if (target === net) return chainInfo(net);
        await openApproval(origin, 'switchNetwork', { target });
        return chainInfo(target);
      }
      case 'signMessage':
        needConnected();
        if (typeof params.message !== 'string') throw err(4000, 'message must be a string.');
        if (!['ecdsa', 'bip322-simple'].includes(params.type)) throw err(4000, 'type must be "ecdsa" or "bip322-simple".');
        return openApproval(origin, 'signMessage', params);
      case 'signPsbt':
        needConnected();
        if (!/^[0-9a-fA-F]+$/.test(params.psbtHex || '')) throw err(4000, 'psbtHex must be a hex string.');
        return openApproval(origin, 'signPsbt', params);
      case 'signPsbts':
        needConnected();
        if (!Array.isArray(params.psbtHexs) || !params.psbtHexs.length) throw err(4000, 'psbtHexs must be a non-empty array.');
        return openApproval(origin, 'signPsbts', params);
      case 'sendBitcoin':
        needConnected();
        if (!Number.isSafeInteger(Number(params.satoshis)) || Number(params.satoshis) <= 0) throw err(4000, 'satoshis must be a positive integer.');
        return openApproval(origin, 'sendBitcoin', params);
      case 'getInscriptions': {
        needConnected();
        const cursor = Math.max(0, Number(params.cursor) || 0), size = Math.min(100, Math.max(1, Number(params.size) || 20));
        const ord = NETS[net].ord;
        const getJ = async (u) => { const r = await fetch(u, { headers: { Accept: 'application/json' } }); if (!r.ok) throw err(4000, `Inscription lookup failed (${r.status}).`); return r.json(); };
        const ids = (await getJ(`${ord}/address/${pub.address}`)).inscriptions || [];
        const list = await Promise.all(ids.slice(cursor, cursor + size).map(async (id) => {
          try {
            const i = await getJ(`${ord}/inscription/${id}`);
            const [txid, vout, offset] = String(i.satpoint || '').split(':');
            return { inscriptionId: id, inscriptionNumber: i.number ?? null, address: i.address || pub.address, outputValue: i.value ?? null, contentType: i.content_type || null, content: `${ord}/content/${id}`, preview: `${ord}/preview/${id}`, timestamp: i.timestamp ?? null, output: txid ? `${txid}:${vout}` : null, offset: offset != null ? Number(offset) : 0, genesisTransaction: String(id).slice(0, 64) };
          } catch { return { inscriptionId: id }; }
        }));
        return { total: ids.length, list };
      }
      case 'inscribeTransfer': {
        needConnected();
        const ticker = checkTicker(params.ticker), amount = checkAmount(params.amount);
        const account = ['trade', 'shielded'].includes(params.options?.account) ? params.options.account : 'public';
        if (account !== 'public') needTrade();
        return openApproval(origin, 'inscribeTransfer', { ticker, amount, options: { account } });
      }
      // ---- private trading: a private trade address made from the Shielded keys (see trade-core.mjs) ----
      case 'getTradeAccount': {
        needConnected(); tradeSite();
        const t = await getTrade();
        if (sites[origin]?.trade && t?.address && t.net === NETS[net].unisat) return tradeView(t);
        const res = await openApproval(origin, 'shareTrade', {});
        const s = await getSites();
        if (s[origin]) { s[origin].trade = true; await setSites(s); }
        return tradeView(res);
      }
      case 'fundTradeAccount': {
        needConnected(); needTrade();
        const satoshis = Number(params.satoshis) || 0;
        if (!Number.isSafeInteger(satoshis) || satoshis < 0 || (!satoshis && !params.padding)) throw err(4000, 'satoshis must be a positive integer.');
        return openApproval(origin, 'fundTrade', { satoshis, padding: !!params.padding, feeRate: Number(params.feeRate) || undefined });
      }
      case 'moveToTradeAccount':
        needConnected(); needTrade();
        return openApproval(origin, 'moveToTrade', { ticker: checkTicker(params.ticker), amount: checkAmount(params.amount) });
      case 'cancelShieldedListing':
        needConnected(); needTrade();
        if (!/^[0-9a-f]{64}:\d{1,6}$/i.test(String(params.outpoint || ''))) throw err(4000, 'outpoint must be "txid:vout".');
        return openApproval(origin, 'cancelShielded', { outpoint: String(params.outpoint).toLowerCase() });
      case 'returnToShielded':
        needConnected(); needTrade();
        return openApproval(origin, 'returnToShielded', params.ticker ? { ticker: checkTicker(params.ticker), amount: checkAmount(params.amount) } : {});
      case 'pushTx': {
        needConnected();
        if (!/^[0-9a-fA-F]+$/.test(params.rawtx || '')) throw err(4000, 'rawtx must be a hex string.');
        return (await api(net, 'tx', { method: 'POST', body: params.rawtx })).trim();
      }
      case 'pushPsbt': {
        needConnected();
        const tx = btc.Transaction.fromPSBT(hex.decode(params.psbtHex), { allowUnknownOutputs: true });
        try { tx.finalize(); } catch {}
        return (await api(net, 'tx', { method: 'POST', body: tx.hex })).trim();
      }
      // ---- RGB: the wallet's own RGB account (Home → RGB). Every invoice and every send is approved in MASKED ----
      case 'rgbRequestInvoice': {
        needConnected();
        const assetId = optAssetId(params.assetId);
        const baseUnits = params.baseUnits == null || params.baseUnits === '' ? '' : String(params.baseUnits);
        if (baseUnits && !/^[1-9]\d{0,17}$/.test(baseUnits)) throw err(4000, 'baseUnits must be a positive whole number (the token amount in its smallest unit).');
        if (baseUnits && !assetId) throw err(4000, 'Give assetId together with baseUnits.');
        const expiry = params.expirySeconds == null ? 86400 : Number(params.expirySeconds);
        if (!Number.isSafeInteger(expiry) || expiry < 600 || expiry > 7 * 86400) throw err(4000, 'expirySeconds must be between 600 and 604800.');
        const kind = params.kind == null || params.kind === '' ? '' : String(params.kind);
        if (kind && !['blind', 'witness'].includes(kind)) throw err(4000, 'kind must be "blind" or "witness".');
        // how the site describes a token the wallet may not hold yet (shown as the site's words, never trusted for amounts)
        const ticker = /^[A-Za-z0-9]{1,12}$/.test(String(params.ticker || '')) ? String(params.ticker) : '';
        const precision = Number.isInteger(params.precision) && params.precision >= 0 && params.precision <= 18 ? params.precision : null;
        // an NFT (RGB21): one unit of an asset the wallet doesn't hold yet, so the invoice names no asset or amount
        const nft = params.nft === true;
        if (nft && baseUnits) throw err(4000, 'An NFT invoice takes no baseUnits.');
        const name = nft ? String(params.name || '').replace(/[^\p{L}\p{N} #'.,:-]/gu, '').slice(0, 40) : '';
        return openApproval(origin, 'rgbInvoice', { assetId, baseUnits, expiry, kind, ticker, precision, ...(nft ? { nft, name } : {}) });
      }
      case 'rgbPayInvoice': {
        needConnected();
        const invoice = typeof params.invoice === 'string' ? params.invoice.trim() : '';
        if (!/^rgb:/i.test(invoice) || invoice.length > 2000) throw err(4000, 'invoice must be an RGB invoice (rgb:…).');
        const assetId = optAssetId(params.assetId);
        const amount = params.amount == null || params.amount === '' ? '' : String(params.amount).replace(/,/g, '');
        if (amount && (!/^\d+(\.\d+)?$/.test(amount) || /^0+(\.0+)?$/.test(amount))) throw err(4000, 'amount must be a positive number of tokens (as wallets show them).');
        const feeRate = params.feeRate == null ? 0 : Number(params.feeRate);
        if (feeRate && (!Number.isFinite(feeRate) || feeRate < 1 || feeRate > 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.');
        return openApproval(origin, 'rgbPay', { invoice, assetId, amount, feeRate });
      }
      // ---- RGB peer-to-peer swaps: tokens for BTC in one transaction, wallet to wallet ----
      case 'rgbListAssets': {
        needConnected();
        // a site you let see your RGB tokens without asking: answered at once from what MASKED last saw (kept in
        // memory only, for this account and network, at most RGB_SHARE_FRESH_MS old); otherwise MASKED asks
        if (sites[origin]?.rgbShare && typeof getRgbShare === 'function') {
          const c = await getRgbShare(net, pub.address).catch(() => null);
          if (c && Array.isArray(c.list) && Date.now() - Number(c.at) < RGB_SHARE_FRESH_MS) return c.list;
        }
        return openApproval(origin, 'rgbListAssets', {});
      }
      // the RGB balance's bitcoin (ready, pending): never an approval, and null when MASKED can't tell without asking.
      // The phone app answers from the open wallet; the extension from what it last saw, for a site you let see your RGB
      case 'rgbReadyBtc': {
        needConnected();
        const pick = (b) => (b && Number.isFinite(Number(b.settled)) ? { settled: Number(b.settled), pending: Number(b.pending || 0) } : null);
        // only a site the person let see their RGB tokens: the app's live balance and the extension's cache alike (M-08)
        if (!sites[origin]?.rgbShare) return null;
        if (typeof getRgbReady === 'function') return pick(await getRgbReady(net).catch(() => null));
        if (typeof getRgbShare === 'function') {
          const c = await getRgbShare(net, pub.address).catch(() => null);
          if (c && c.btc && Date.now() - Number(c.at) < RGB_SHARE_FRESH_MS) return pick(c.btc);
        }
        return null;
      }
      case 'rgbOutputs':
        needConnected();
        return openApproval(origin, 'rgbOutputs', {});
      case 'rgbFreeSpare': {
        needConnected();
        const f = params.feeRate == null ? 0 : Number(params.feeRate);
        if (f && !(f >= 1 && f <= 500)) throw err(4000, 'feeRate must be between 1 and 500 sat/vB.');
        return openApproval(origin, 'rgbFreeSpare', { feeRate: f || undefined });
      }
      case 'rgbSwapAvailable':
        needConnected();
        return openApproval(origin, 'rgbSwapAvailable', { assetId: optAssetId(params.assetId) || (() => { throw err(4000, 'assetId is required.'); })() });
      case 'rgbBuyPrepare': case 'rgbSalePrepare': case 'rgbBuySign': case 'rgbSaleComplete': {
        needConnected();
        return openApproval(origin, method, swapParams(method, params));
      }
      // wallet-to-wallet swaps in UniSat's P2P flow: trades with UniSat wallets on P2P markets (2.31)
      case 'rgbP2pList': case 'rgbP2pBuyPrepare': case 'rgbP2pSaleSign': case 'rgbP2pBuySign': case 'rgbP2pSaleCommit': case 'rgbP2pBuyAccept': case 'rgbP2pSaleFinish': case 'rgbP2pCancel': case 'rgbReleaseTrade': {
        needConnected();
        const p = swapParams(method, params);
        // 2.32.33 (M-07): a trade belongs to the site, network and account it was started from. The steps that run on
        // their own (no button) and cancel/release are answered only for that site and account; a trade started
        // before 2.32.33 (no record anywhere) keeps working as before.
        if (p.offerId) {
          const s = await getSites();
          const key = `${net}:${p.offerId}`;
          const owner = Object.entries(s).find(([, v]) => v?.trades?.[key])?.[0];
          const mine = s[origin]?.trades?.[key];
          if (P2P_FOLLOW.includes(method)) {
            if (owner && owner !== origin) throw err(4100, 'This trade was started on another site.');
            if (mine && mine.address !== pub.address) throw err(4100, 'This trade belongs to another account. Switch back to it in MASKED.');
          } else if (!owner && s[origin]) {
            s[origin].trades = { ...(s[origin].trades || {}), [key]: { address: pub.address, at: Date.now() } };
            // a site keeps its 200 latest trades
            const ks = Object.keys(s[origin].trades); if (ks.length > 200) for (const k of ks.slice(0, ks.length - 200)) delete s[origin].trades[k];
            await setSites(s);
          } else if (owner && owner !== origin) throw err(4100, 'This trade was started on another site.');
        }
        return openApproval(origin, method, p);
      }
      // ---- Instant listings (pre-signed): the seller signs once; anyone buys it with the seller offline ----
      case 'rgbInstantList': case 'rgbInstantBuy': case 'rgbInstantCancel': {
        needConnected();
        return openApproval(origin, method, swapParams(method, params));
      }
      // one listing in lots: one transaction splits the tokens, then each lot is its own Instant listing
      case 'rgbInstantListLots': {
        needConnected();
        return openApproval(origin, method, lotsParams(params));
      }
      // several NFTs listed at once, one approval (2.32.4)
      case 'rgbInstantListMany': {
        needConnected();
        return openApproval(origin, method, listManyParams(params));
      }
      // several Instant listings of one token, one approval (a sweep): bought one after another
      case 'rgbInstantBuyMany': {
        needConnected();
        return openApproval(origin, method, sweepParams(params));
      }
      // ---- ecash (Cashu) ----
      case 'cashuGetLockKey': {
        needConnected();
        const d = bech32m.decode(pub.address, 120);
        return '02' + hex.encode(bech32m.fromWords(d.words.slice(1)));
      }
      case 'cashuPay': {
        needConnected();
        const amount = Number(params.amount);
        if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 10_000_000) throw err(4000, 'amount must be a whole number of sats (up to 10,000,000).');
        const mints = params.mints == null ? [] : params.mints;
        if (!Array.isArray(mints) || mints.length > 20 || mints.some((m) => typeof m !== 'string' || m.length > 200)) throw err(4000, 'mints must be a list of mint URLs.');
        if (params.lockTo != null && (typeof params.lockTo !== 'string' || params.lockTo.length > 120)) throw err(4000, 'lockTo must be a bc1p… address or a public key.');
        if (params.memo != null && (typeof params.memo !== 'string' || params.memo.length > 200)) throw err(4000, 'memo must be a short string.');
        return openApproval(origin, 'cashuPay', { amount, mints, lockTo: params.lockTo || '', memo: params.memo || '' });
      }
      case 'cashuPayRequest':
        needConnected();
        if (typeof params.request !== 'string' || !/^(cashu:)?creq[ab]/i.test(params.request) || params.request.length > 5000) throw err(4000, 'paymentRequest must be a Cashu payment request (creqA… or creqB…).');
        return openApproval(origin, 'cashuPayRequest', { request: params.request });
      case 'cashuReceive':
        needConnected();
        if (typeof params.token !== 'string' || !/^(cashu:)?cashu[AB]/.test(params.token) || params.token.length > 50000) throw err(4000, 'token must be a Cashu token (cashuA… or cashuB…).');
        return openApproval(origin, 'cashuReceive', { token: params.token });
      default: throw err(4200, `Method ${method} is not supported by MASKED.`);
    }
  };
}
