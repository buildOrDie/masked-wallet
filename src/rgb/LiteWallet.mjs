// On-chain RGB wallet over @utexo/rgb-lib-wasm: issue, receive, send and back up RGB assets.
// It replaces Utexo's web SDK, which also bundles a Lightning node and a second wallet engine (BDK):
// about 11 MB instead of about 27 MB. No Lightning. Same method names as the SDK's UTEXOWallet, so
// SignetWallet works with either.

import * as btc from '@scure/btc-signer';
import { hex, base64 } from '@scure/base';
import { sha256 } from '@noble/hashes/sha256';
import { isInvoiceV1, readInvoiceV1, invoiceIdOf, pickEndpoint, newSenderKey, sharedKeys, deliverConsignment, endpointUrl, rpc, PROXY_V1 } from './proxyV1.mjs';
import { SEAL_SATS, SEAL_OUTPUT, SWAP_SIZE_VB, b64, buyerOutputs, outpointOf, completionBlocker, readOffer, buyerCoinFor, offerable, heldBreakdown, payoutFor, changedTerms, unb64, exactCoinFor, freeSellerCoinFor, sendCoinsFor, instantAmounts, unitsOf, INSTANT_SEAL_OUTPUT, INSTANT_SEAL_SATS, payCoinsFor, txVbytes, OPRET_SCRIPT, P2TR_SCRIPT, BUY_FEE_MIN, COMBINED_MAX, payCoinsForCombined, royaltyOf } from './swap.mjs';
import { RGB_UTXO_SATS, RGB_KEEP_SPARE } from './config.mjs';
import { keptFetch } from './rgbFetch.mjs';
import { mediaStore } from './mediaStore.mjs';
/** What the seller's listing pays it: the price, less the collection's royalty (2.32.17) the buyer pays on its own. */
const sellerNet = (e) => BigInt(e.priceSats) - BigInt(e.royaltySats || 0);
/** The PSBT (base64) with one more output at the end (a royalty, 2.32.17). Inputs, their data and signatures stay. */
export function withOutput(psbtB64, script, sats) {
  const tx = btc.Transaction.fromPSBT(base64.decode(String(psbtB64)), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  // true: past scure's "signed outputs" guard: the one signed input is SIGHASH_SINGLE (it covers output 1 only)
  tx.addOutput({ script: hex.decode(String(script)), amount: BigInt(sats) }, true);
  return base64.encode(tx.toPSBT());
}

/** rgb-lib names for our network ids. Utexo's custom Signet uses Signet rules too. */
const NETWORKS = { mainnet: 'Mainnet', signet: 'Signet', utexo: 'Signet', testnet: 'Testnet', testnet4: 'Testnet4', regtest: 'Regtest' };
export const rgbNetwork = (n) => NETWORKS[String(n).toLowerCase()] || (() => { throw new Error(`Unknown RGB network: ${n}`); })();

/** rgb-lib wants rpc(s):// transport endpoints; our config uses https:// like the SDK. */
/** The moves an Instant store knows (listing and lot moves, cancels, sales): this wallet's own transactions. */
const storeMoveTxids = (store) => { try { return Object.values(store?.all?.() || {}).flatMap((e) => [e?.moveTxid, e?.cancelTxid, e?.lotOf]).filter(Boolean).map(String); } catch { return []; } };
export const rpcEndpoint = (url) => String(url).replace(/^https:\/\//i, 'rpcs://').replace(/^http:\/\//i, 'rpc://');

const num = (x) => Number(x ?? 0);
/** The token and amount from a consignment check (engines up to 2.26.3 named them contract_id / seal_amount). */
export const inspected = (v) => ({ contractId: String(v?.contractId ?? v?.contract_id ?? ''), sealAmount: v?.sealAmount ?? v?.seal_amount ?? null, assetSchema: String(v?.assetSchema ?? '') });
const short = (s) => (String(s).length > 20 ? `${String(s).slice(0, 10)}…${String(s).slice(-6)}` : String(s));

/**
 * The engine returns u64 values (amounts, timestamps, indexes) as BigInt. The screens do ordinary maths on them
 * (sorting, dates, sums), and BigInt does not mix with numbers. Turn them into numbers; a value beyond 2^53 (no
 * test amount gets there) becomes a string rather than a wrong number.
 */
export function plain(x) {
  if (typeof x === 'bigint') return x <= BigInt(Number.MAX_SAFE_INTEGER) && x >= -BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x.toString();
  if (Array.isArray(x)) return x.map(plain);
  if (x && typeof x === 'object' && !(x instanceof Uint8Array)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, plain(v)]));
  return x;
}
const balance = (b) => ({ settled: num(b?.settled), future: num(b?.future), spendable: num(b?.spendable) });
const asset = (a) => ({
  assetId: String(a?.assetId ?? ''), ticker: String(a?.ticker ?? a?.name ?? '').slice(0, 12), name: String(a?.name ?? a?.ticker ?? ''),
  precision: num(a?.precision), issuedSupply: num(a?.issuedSupply ?? a?.initialSupply), balance: balance(a?.balance),
});

/**
 * The engine's list of assets with each NFT's attachments (index → file) as a plain object. The engine hands that map
 * over as a JS Map, which plain() turns into {}: up to 2.32.4 every NFT listing went out with its picture only, without
 * its metadata.json, and every buyer's wallet refused the NFT for the missing file.
 */
export function assetsWithFiles(r) {
  if (!r || !Array.isArray(r.uda)) return r;
  return { ...r, uda: r.uda.map((a) => (a?.attachments instanceof Map ? { ...a, attachments: Object.fromEntries([...a.attachments.entries()].map(([k, v]) => [String(k), v])) } : a)) };
}
/** An NFT (RGB21 / UDA): one token; its image is the engine's own copy, or the transfer server's (see nftImage). */
const nft = (a) => ({
  assetId: String(a?.assetId ?? ''), ticker: String(a?.ticker ?? '').slice(0, 12), name: String(a?.name ?? a?.ticker ?? ''),
  details: a?.details ? String(a.details) : '', balance: balance(a?.balance),
  media: a?.media?.digest ? { digest: String(a.media.digest), mime: String(a.media.mime || '') } : null,
  // the token's other files (its metadata.json…), each fixed by its digest in the NFT
  files: Object.entries(a?.attachments || {}).sort(([x], [y]) => Number(x) - Number(y))
    .filter(([, m]) => m?.digest).map(([, m]) => ({ digest: String(m.digest), mime: String(m.mime || '') })),
});
/**
 * The files an NFT listing carries (picture, metadata.json), each checked against its fingerprint: [{ digest, data }].
 * The NFT itself names which files it needs; the wallet checks that when it takes the NFT in.
 */
export function listingMedia(l) {
  const list = Array.isArray(l?.media) ? l.media : [];
  if (!list.length) throw new Error('This NFT listing came without its picture: the NFT couldn\'t be received. Nothing was paid. Ask the seller to list it again with an up-to-date MASKED.');
  if (list.length > 21) throw new Error('This NFT listing carries too many files.');
  return list.map((m) => {
    const digest = String(m?.digest || ''), data = String(m?.data || '');
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('A file of this NFT listing has no valid fingerprint.');
    const bytes = unb64(data);
    if (hex.encode(sha256(bytes)) !== digest) throw new Error('A file of this NFT listing does not match its fingerprint. Nothing was paid.');
    return { digest, data };
  });
}
/** At most this much of an NFT's metadata.json is read. */
const NFT_META_MAX = 64 * 1024;
// a code NFT's program (its text/html file): small, it loads the rest from inscriptions (/content/<id>)
export const NFT_CODE_MAX = 8192;
/**
 * An NFT's traits from its metadata.json: { traits: [[name, value]…], rarity, description }, or null. Reads the
 * common shapes: { traits: { Eyes: 'Laser' } }, { attributes: [{ trait_type: 'Eyes', value: 'Laser' }] }.
 */
export function nftTraits(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const text = (v) => (v == null ? '' : String(typeof v === 'object' ? JSON.stringify(v) : v)).slice(0, 80);
  let traits = [];
  if (json.traits && typeof json.traits === 'object' && !Array.isArray(json.traits)) traits = Object.entries(json.traits).map(([k, v]) => [text(k), text(v)]);
  else if (Array.isArray(json.attributes)) traits = json.attributes.filter((t) => t && typeof t === 'object').map((t) => [text(t.trait_type ?? t.name ?? ''), text(t.value)]);
  traits = traits.filter(([k, v]) => k && v).slice(0, 40);
  const out = { traits, rarity: text(json.rarity), description: text(json.description).slice(0, 80) };
  return traits.length || out.rarity || out.description ? out : null;
}
/** What a launchpad gift coin's template makes the claimer pay to the launchpad on top of the coin's own sats (its payout
 * over its sats): exactly what the offer shows, and never more than GIFT_PREMIUM_MAX, so a launchpad can't hide bitcoin
 * in a coin's payout. */
const GIFT_PREMIUM_MAX = 1000n;
function giftPremium(info, offered) {
  const p = BigInt(String(info.payoutSats)) - BigInt(String(info.sellerSats));
  if (p < 0n || p > GIFT_PREMIUM_MAX || p !== BigInt(Math.max(0, Math.floor(Number(offered) || 0)))) throw new Error('The launchpad\'s gift coin asks for more than the claim shows.');
  return p;
}
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;
/** Most NFTs one launchpad claim mints (a batch mint, 2.32.2): each one an output of the one transaction. */
export const MINT_BATCH_MAX = 10;

const hostOf = (u) => { try { return new URL(String(u)).host; } catch { return 'the block server'; } };

const OLD_CONSIGNMENT = /ConsignmentVe|unsupported value `0`/i;

/** How long a lot may wait in the queue for its tokens before it's given up (never moved later). */
export const LOT_QUEUE_MAX_MS = 6 * 3600_000;

/** How long "this listing hasn't sold" is trusted before the block server is asked again. */
export const LISTING_SPEND_CHECK_MS = 120_000;
// outspend answers, kept in browser storage so MASKED's popup and approval windows share them (small: a few hundred)
const SPENDS_KEY = 'masked.rgb.outspends';
let spendsMem = null, spendsReadAt = 0;
function readSpends() {
  // read again every few seconds: another MASKED window may have asked meanwhile
  if (spendsMem && Date.now() - spendsReadAt < 3000) return spendsMem;
  let saved = null;
  try { saved = JSON.parse(globalThis.localStorage?.getItem(SPENDS_KEY) || 'null'); } catch { saved = null; }
  spendsMem = saved && typeof saved === 'object' ? saved : spendsMem || {};
  spendsReadAt = Date.now();
  return spendsMem;
}
function keepSpend(key, v) {
  const m = readSpends(); m[key] = v;
  const keys = Object.keys(m);
  if (keys.length > 600) for (const k of keys.sort((a, b) => m[a].at - m[b].at).slice(0, keys.length - 500)) delete m[k];
  try { globalThis.localStorage?.setItem(SPENDS_KEY, JSON.stringify(m)); } catch { /* kept in memory only */ }
}
/** For tests: forget kept answers. */
export function outspendCacheClear() { spendsMem = {}; spendsReadAt = Date.now(); try { globalThis.localStorage?.removeItem(SPENDS_KEY); } catch { /* none */ } }

/** Most lots one transaction makes (outputs of one move; the market splits a listing into at most 10). */
const LOTS_ONE_TX_MAX = 20;

/** The engine's answer when a bought output is this wallet's but its sync never saw it (recover_witness_purchase). */
const UNSEEN_OUTPUT = /isn'?t on-chain for this wallet yet/i;

export class LiteWallet {
  /**
   * @param {object} lib  the loaded rgb-lib-wasm module ({ WasmWallet, WasmInvoice, restoreKeys })
   * @param {{ network: string, indexerUrl: string, indexerUrls?: string[], transportEndpoint: string, transportFallbacks?: string[], transportEndpointV1?: string, transportFallbacksV1?: string[], mnemonic: string, dataDir: string, mediaStore?: any }} params  indexerUrls: block servers to try in order; transportFallbacks: more transfer servers listed in invoices after the main one
   */
  constructor(lib, params) {
    this.lib = lib;
    this.params = params;
    this.net = rgbNetwork(params.network);
    /** How long a broadcast check waits before asking the block servers again (ms). */
    this.recheckMs = 2000;
    /** True while the RGB engine holds its state across awaits (set by SignetWallet.exclusive); reads wait. */
    this.engineBusy = false;
    // the RGB 0.11.2 engine speaks only transfer server protocol 1.0: its own servers (the 0.2 ones can't be used)
    const v1 = this.engineV1;
    this.transport = rpcEndpoint(v1 ? (params.transportEndpointV1 || params.transportEndpoint) : params.transportEndpoint);
    const more = v1 ? (params.transportFallbacksV1 || []) : (params.transportFallbacks || []);
    // invoices list every transfer server: a sender uses the first one that answers
    this.transports = [this.transport, ...more.map(rpcEndpoint).filter((e) => e !== this.transport)];
    /** @type {any} */ this.w = null;
    this.media = params.mediaStore || mediaStore();
    this.online = null;
    this.lastBackupBytes = null;
  }

  /**
   * The engine is UTEXO rgb-lib-wasm 1.0.0-beta.4 or later (RGB 0.11.2, transfer server protocol 1.0): its calls
   * take an Online object for receiving and options for going online. Older ones (beta.3, RGB 0.11.1) don't.
   */
  get engineV1() { return (this.lib.WasmWallet?.prototype?.goOnline?.length ?? 2) === 1; }
  /** Create the wallet, restoring its saved state from IndexedDB. */
  async init() {
    const { mnemonic, dataDir } = this.params;
    const k = this.lib.restoreKeys(this.net, mnemonic);
    const data = {
      dataDir, bitcoinNetwork: this.net, databaseType: 'Sqlite', maxAllocationsPerUtxo: 5,
      accountXpubVanilla: k.accountXpubVanilla, accountXpubColored: k.accountXpubColored,
      mnemonic, masterFingerprint: k.masterFingerprint, vanillaKeychain: null,
      // mainnet: NIA (standard RGB tokens) and NFTs (UDA); IFA and BFA (bridged tokens, like a test USDT) are
      // test-network only: the engine refuses them on mainnet. NFTs need MASKED's own engine build
      // (engine/masked-uda.patch): an engine without them refuses a wallet that names the schema. A wallet made before
      // takes the new schema in when it opens
      supportedSchemas: this.net === 'Mainnet' ? ['Nia', ...(this.canNft ? ['Uda'] : [])] : ['Nia', 'Ifa', ...(this.canBfa ? ['Bfa'] : []), ...(this.canNft ? ['Uda'] : [])], reuseAddresses: true, // one stable funding address
    };
    // a wallet the previous engine (RGB 0.11.1) saved is upgraded in place first: same keys, tokens and history;
    // the old copy is kept. Old history that names a transaction only by its id gets it from the block server
    if (this.engineV1) {
      // never open the new engine without the upgrade: it would start an empty wallet next to the saved one
      if (typeof this.lib.migrateLegacyWallet !== 'function') throw new Error('This MASKED build has the new RGB engine without its wallet upgrade. Build it with engine/build.sh.');
      this.migration = String(await this.lib.migrateLegacyWallet(JSON.stringify(data), this.indexers()[0] || null));
    }
    this.w = await this.lib.WasmWallet.create(JSON.stringify(data));
    await this.loadMedia();
  }
  /** The NFT files (pictures, metadata) kept apart from the engine's saved state: given back to the engine. */
  async loadMedia() {
    if (typeof this.w?.addMediaFile !== 'function') return;
    this.mediaKept = new Set();
    try {
      // all at once when the store can (one read instead of one per file: an NFT wallet holds hundreds)
      const all = typeof this.media.all === 'function' ? await this.media.all() : null;
      if (all) {
        for (const [d, bytes] of all) if (bytes?.length && this.w.addMediaFile(bytes) === d) this.mediaKept.add(d);
      } else for (const d of await this.media.keys()) {
        const bytes = await this.media.get(d);
        if (bytes?.length && this.w.addMediaFile(bytes) === d) this.mediaKept.add(d);
      }
    } catch (e) { console.warn('[MASKED] NFT files not loaded', e); }
  }
  /** New NFT files the engine holds (an NFT received or made): stored once, before the engine's state is saved. */
  async keepMedia() {
    if (typeof this.w?.mediaDigests !== 'function') return;
    this.mediaKept ??= new Set();
    for (const d of [...this.w.mediaDigests()].map(String)) {
      if (this.mediaKept.has(d)) continue;
      const bytes = this.w.mediaFile(d);
      if (!bytes?.length) continue;
      await this.media.put(d, bytes);
      this.mediaKept.add(d);
    }
  }
  get wallet() { if (!this.w) throw new Error('RGB wallet is not open.'); return this.w; }
  requireOnline() { if (!this.online) throw new Error('RGB wallet is offline. Try Refresh.'); return this.online; }

  /** Connect to the indexer (the SDK's unlock does the same). */
  /** Block servers to try, in order: the person's own server (if set), then the public ones. */
  indexers() {
    const list = [...(this.params.indexerUrls || []), this.params.indexerUrl].filter(Boolean).map((u) => String(u).replace(/\/+$/, ''));
    return [...new Set(list)];
  }
  async unlock() { if (!this.online) await this.goOnline(); }
  /**
   * Light syncs (engine: setLightSync): a sync asks the block server only about the last 8 addresses of each side (20 before 2.32.10),
   * the ones invoices wait on and the unconfirmed transactions, instead of every address ever used (hundreds of
   * requests, too many for mempool.space on mainnet). A full sync still runs at most every 30 minutes, and on a rescan.
   */
  lightSync() {
    let last;
    try { last = Number(globalThis.localStorage?.getItem(this.lastFullKey)) || undefined; } catch { last = undefined; }
    try { if (typeof this.wallet?.setLightSync === 'function') this.wallet.setLightSync(LiteWallet.LIGHT_SYNC_RECENT, last); } catch { /* full syncs as before */ }
  }
  static LIGHT_SYNC_RECENT = 8;
  isOnline() { return !!this.online; }
  /**
   * Connect to a block server. The engine accepts one only if it answers "block 0" right away, so a busy, blocked
   * or rate-limited server is skipped for the next one instead of leaving RGB unable to open.
   * @param {string} [url] one server only; otherwise each in turn, starting after `skip`
   */
  async goOnline(url, skip = '') {
    const list = url ? [url] : this.indexers();
    const start = skip ? (list.indexOf(skip) + 1) % list.length : 0;
    let last = null;
    for (let i = 0; i < list.length; i++) {
      const u = list[(start + i) % list.length];
      if (skip && u === skip && list.length > 1) continue;
      try { this.online = await this.connect(u); this.indexer = u; this.lightSync(); return u; } catch (e) {
        last = e;
        // the engine's own words for each server (the screen shows a short version)
        console.warn('[RGB] block server', u, 'refused:', e?.message || e);
      }
    }
    throw last || new Error('Invalid indexer: no block server answered');
  }
  /** The engine's go-online call for one block server. */
  connect(url) {
    return this.engineV1
      ? this.wallet.goOnline({ indexerConfig: { Esplora: { url } }, skipConsistencyCheck: true, proxyAuthKeys: {} })
      : this.wallet.goOnline(false, url);
  }
  /**
   * EVM chains bridged tokens (BFA) are checked on: where each mint was locked, and the token's reject list. Without
   * them a bridged token received stays waiting. Arbitrum One is where the test USDT on signet is bridged from.
   */
  static EVM_CHAINS = { 42161: { rpcUrl: 'https://arb1.arbitrum.io/rpc', minMintLockBlocks: 2, maxMintLockBlocks: 1_000_000 } };
  /** This engine has bridged tokens (BFA), and this network allows them (test networks only). */
  get canBfa() { try { return this.net !== 'Mainnet' && this.engineV1 && typeof this.lib.WasmWallet?.prototype?.issueAssetBfa === 'function'; } catch { return false; } }
  /**
   * Add the EVM chains once RGB is open (never before: opening stays as fast, and an EVM server that is down never
   * stops RGB opening). Going online again on the same block server only sets them. Tried again every 10 minutes
   * if it fails, and after a block server change (that clears them).
   */
  async bridgeChains() {
    if (!this.canBfa || !this.online || !this.indexer || this.evmOn === this.indexer || Date.now() < (this.evmRetryAt || 0)) return;
    try {
      this.online = await this.wallet.goOnline({ indexerConfig: { Esplora: { url: this.indexer } }, skipConsistencyCheck: true, proxyAuthKeys: {}, evmChains: LiteWallet.EVM_CHAINS });
      this.evmOn = this.indexer;
    } catch (e) { this.evmRetryAt = Date.now() + 600_000; console.warn('[RGB] EVM chains for bridged tokens not set:', e?.message || e); }
  }
  /** Settings changed the block servers (the person's own server comes first): use the new list from the next sync. */
  setIndexers(list) { this.params = { ...this.params, indexerUrls: list }; this.retryFirstAt = 0; }
  /**
   * A failover isn't forever: go back to the first server (the person's own, when set) as soon as it answers again.
   * Tried at most every 2 minutes while it is down; the server in use stays connected if it fails.
   */
  async preferFirst() {
    const first = this.indexers()[0];
    if (!this.online || !first || this.indexer === first || Date.now() < (this.retryFirstAt || 0)) return;
    try { this.online = await this.connect(first); this.indexer = first; } catch { this.retryFirstAt = Date.now() + 120000; }
  }
  /** The block server in use failed: move to the next one (true if there was another to try). */
  async switchIndexer() {
    const list = this.indexers();
    if (list.length < 2) return false;
    const was = this.indexer;
    this.online = null;
    await this.goOnline(undefined, was);
    return this.indexer !== was;
  }
  async save() {
    // the files first: a state that names an NFT is never saved without its picture kept
    try { await this.keepMedia(); } catch (e) { console.warn('[MASKED] NFT files not kept', e); }
    try { await this.wallet.flush(); } catch (e) {
      // the engine is in another step (one awaiting the network): that step saves when it's done; saving now would
      // have crashed the engine (2.32.52: it says busy instead)
      if (/RGB engine busy/.test(String(e?.message || e))) { console.info('[MASKED] save skipped: a step is running, it saves'); return; }
      throw e;
    }
    this.keepLastFull();
    this.journalSeals();
  }
  /**
   * 2.32.33 (M-01): the seal journal. Every output this wallet has seen holding an RGB asset is remembered in the
   * browser, apart from the engine's own state, until it is spent. If the engine later loses the asset's data (an
   * older backup loaded, another copy's state), the output still counts as holding something and no sweep, free-spare
   * or split spends it as bitcoin. Outputs bought on the market are added the moment the purchase is broadcast.
   */
  get sealsKey() { return `masked.rgb.seals.${this.params?.dataDir || ''}`; }
  /** outpoint → when it was added (ms) */
  journalMap() {
    try { const v = JSON.parse(globalThis.localStorage?.getItem(this.sealsKey) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
  }
  journal() { return new Set(Object.keys(this.journalMap())); }
  journalWrite(m) {
    const keys = Object.keys(m).slice(-5000);
    try { globalThis.localStorage?.setItem(this.sealsKey, JSON.stringify(Object.fromEntries(keys.map((k) => [k, m[k]])))); } catch { /* kept for this session only */ }
  }
  journalAdd(outpoints) {
    const m = this.journalMap();
    for (const o of [].concat(outpoints || [])) if (/^[0-9a-f]{64}:\d+$/i.test(String(o))) m[String(o).toLowerCase()] ||= Date.now();
    this.journalWrite(m);
  }
  /** Adds the outputs that hold assets now; drops journal entries that are no longer unspent (spent for real). */
  journalSeals() {
    let unspents;
    try { unspents = plain(this.wallet?.listUnspents?.(false)); } catch { return; }
    if (!Array.isArray(unspents)) return;
    const op = (u) => `${String(u.utxo?.outpoint?.txid || '').toLowerCase()}:${Number(u.utxo?.outpoint?.vout)}`;
    const live = new Set(unspents.map(op));
    const held = unspents.filter((u) => (u.rgbAllocations || []).length).map(op);
    const m = this.journalMap(), now = Date.now(), next = {};
    // kept while unspent; a new entry (a purchase not seen by the wallet yet) for 3 days; anything else was spent
    for (const [o, at] of Object.entries(m)) if (live.has(o) || now - Number(at) < 3 * 86400_000) next[o] = at;
    for (const o of held) next[o] ||= now;
    this.journalWrite(next);
  }
  /** Where this browser keeps when the engine last ran a full sync (each MASKED window opens the wallet anew). */
  get lastFullKey() { return `masked.rgb.last-full.${this.params?.dataDir || ''}`; }
  keepLastFull() {
    try { if (typeof this.wallet?.lastFullSync === 'function') { const t = Number(this.wallet.lastFullSync()); if (t > 0) globalThis.localStorage?.setItem(this.lastFullKey, String(t)); } } catch { /* a full sync next time */ }
  }
  async dispose() {
    const w = this.w;
    this.w = null; this.online = null; this.lastBackupBytes = null;
    if (!w) return;
    try { await w.flush(); } finally { w.free(); }
  }

  /**
   * Bring the BTC side up to date. `full`: scan addresses ahead (BIP44 gap) too, which finds coins sent to an
   * address this wallet state has not handed out yet (a restore, or an address shown by an older build).
   */
  async syncWallet({ full = false } = {}) {
    const online = this.requireOnline();
    const t0 = Date.now();
    if (full) await this.wallet.fullScan(online);
    await this.wallet.sync(online);
    const t1 = Date.now();
    await this.save();
    this.lastSyncTook = { engine: t1 - t0, save: Date.now() - t1 };
  }
  /**
   * Ask the transfer servers about waiting transfers. Each waiting receive costs a call on every refresh, and a wallet
   * that made many invoices (launchpad claims, test sends) kept dozens waiting for data that never comes: refreshes
   * took long. Receives waiting longer than STALE_RECEIVE_MS are asked about once an hour (`all`), not every time.
   * Nothing is given up: they're only checked less often.
   * @param {{ all?: boolean }} [o] all: every waiting transfer, the old ones too
   */
  async refreshWallet({ all = true } = {}) {
    if (typeof this.wallet.setRefreshSkip === 'function') {
      try { this.wallet.setRefreshSkip(all ? [] : this.staleReceives()); } catch { /* refreshes them all */ }
    }
    const r = await this.wallet.refresh(this.requireOnline(), null, [], false);
    await this.save();
    const out = plain(r);
    // 2.32.58: a transfer the refresh couldn't finish is rolled back and tried again on the next one, silently. Say
    // which and why (the engine's own log is off), so a transfer stuck on every refresh shows its reason to support.
    try {
      for (const [idx, x] of Object.entries(out || {})) {
        if (!x?.failure) continue;
        this.refreshFailures.set(Number(idx), { at: Date.now(), reason: JSON.stringify(x.failure).slice(0, 300) });
        console.warn('[MASKED] RGB transfer not finished', idx, JSON.stringify(x.failure).slice(0, 300));
      }
    } catch { /* nothing to say */ }
    return out;
  }
  /** 2.32.58: the last refresh failure of each transfer (batch index → { at, reason }), for support. */
  get refreshFailures() {
    const self = /** @type {any} */ (this);
    return (self._refreshFailures ||= new Map());
  }
  /**
   * Why `amount` (base units) of a token can't be sent right now, or '' when it can: only tokens on settled outputs
   * no listing holds can go. The rest is in listings, or on outputs whose transaction (a cancel, a move, a receive)
   * hasn't confirmed yet. Before, the engine's "Insufficient total assignments" was all people saw.
   */
  sendBlocker(assetId, amount) {
    let h;
    try { h = heldBreakdown(plain(this.wallet.listUnspents(false)) || [], String(assetId), this.reserved); } catch { return ''; }
    const want = BigInt(amount || 0), free = BigInt(h.free);
    if (want <= free) return '';
    let a = null;
    try { const r = plain(this.wallet.listAssets([]) || {}) || {}; a = [...(r.nia || []), ...(r.ifa || []), ...(r.bfa || [])].find((x) => x?.assetId === assetId) || null; } catch { a = null; }
    const p = Number(a?.precision || 0), tick = a?.ticker || 'tokens';
    const show = (v) => { const n = BigInt(v), d = 10n ** BigInt(p); const w = (n / d).toLocaleString('en-US'); const f = p ? String(n % d).padStart(p, '0').replace(/0+$/, '') : ''; return f ? `${w}.${f}` : w; };
    const parts = [];
    if (BigInt(h.waiting) > 0n) parts.push(`${show(h.waiting)} is waiting for its block (a cancel, move or receive not confirmed yet, usually about 10 minutes)`);
    if (BigInt(h.listed) > 0n) parts.push(`${show(h.listed)} is in your listings`);
    if (BigInt(h.other) > 0n) parts.push(`${show(h.other)} is held by an unfinished transfer`);
    const rest = parts.length ? ` ${parts.join(', and ')}.` : '';
    return free > 0n
      ? `Only ${show(h.free)} ${tick} can be sent right now.${rest} Send ${show(h.free)} or less, or try again after the next block. Nothing was sent.`
      : `None of your ${tick} can be sent right now.${rest} Try again after the next block. Nothing was sent.`;
  }
  /** Receives older than this, still waiting for their transfer data, are checked hourly instead of every refresh. */
  static STALE_RECEIVE_MS = 24 * 3600_000;
  /** Batch indexes of receives waiting for transfer data since before STALE_RECEIVE_MS ago. */
  staleReceives(now = Date.now()) {
    const ids = [null];
    try { const r = plain(this.wallet.listAssets([]) || {}) || {}; for (const k of ['nia', 'ifa', 'bfa', 'uda', 'cfa']) for (const x of r[k] || []) if (x?.assetId) ids.push(String(x.assetId)); } catch { /* the receives with no asset yet */ }
    const sec = (v) => Number(v || 0) * (Number(v) < 1e12 ? 1000 : 1);
    const out = new Set();
    for (const id of ids) {
      let list = [];
      try { list = plain(this.engineTransfers(id)) || []; } catch { list = []; }
      for (const t of list) {
        if (!/^Receive/.test(String(t?.kind || '')) || String(t.status) !== 'WaitingCounterparty' || t.batchTransferIdx == null) continue;
        const made = sec(t.createdAt);
        if (made > 0 && now - made > LiteWallet.STALE_RECEIVE_MS) out.add(Number(t.batchTransferIdx));
      }
    }
    return [...out];
  }
  async getAddress() { return this.wallet.getAddress(); }
  /** Coins that hold RGB tokens but can't be spent now: a pending send uses them, or an open invoice reserves them. */
  async lockedCoins() {
    const list = plain(typeof this.wallet.listUnspents === 'function' ? this.wallet.listUnspents(false) : []) || [];
    return list.filter((u) => Number(u?.pendingBlinded) > 0 || (u?.rgbAllocations || []).some((a) => a && a.settled === false))
      .map((u) => `${u?.utxo?.outpoint?.txid}:${u?.utxo?.outpoint?.vout}`);
  }
  /** Base units of each token on outputs promised to this wallet's Instant listings: { assetId: n }. */
  listedByAsset() {
    const out = {};
    if (!this.reserved.size || typeof this.wallet?.listUnspents !== 'function') return out;
    try {
      for (const u of plain(this.wallet.listUnspents(false)) || []) {
        const o = u.utxo?.outpoint; if (!o || !this.reserved.has(`${String(o.txid).toLowerCase()}:${o.vout}`)) continue;
        for (const a of u.rgbAllocations || []) { const v = unitsOf(a.assignment); if (a.assetId && v != null) out[a.assetId] = String(BigInt(out[a.assetId] || 0) + v); }
      }
    } catch { /* none known */ }
    return out;
  }
  async getBtcBalance() { const b = plain(this.wallet.getBtcBalance()); return { vanilla: balance(b?.vanilla), colored: balance(b?.colored) }; }
  async listAssets() {
    const r = plain(assetsWithFiles(this.wallet.listAssets([]) || {}));
    return { nia: (r.nia || []).map((x) => ({ ...asset(x), schema: 'NIA' })), ifa: (r.ifa || []).map((x) => ({ ...asset(x), schema: 'IFA' })), bfa: (r.bfa || []).map((x) => ({ ...asset(x), bridged: true, schema: 'BFA' })), uda: (r.uda || []).map(nft) };
  }
  /** This engine build holds NFTs (RGB21 / UDA): on every network (mainnet since 2.32.12). */
  get canNft() { try { return typeof this.lib.engineFeatures === 'function' && [...this.lib.engineFeatures()].includes('uda'); } catch { return false; } }
  /** NFTs held (or arriving): asset ID, name, ticker, details, balance, image digest + mime. */
  async nfts() { return this.canNft ? (await this.listAssets()).uda.filter((a) => a.balance.future > 0 || a.balance.settled > 0) : []; }
  /**
   * An NFT's image: asked from the transfer servers by its digest, and kept only if its SHA-256 is that digest (the
   * contract commits to it, so a server can't swap the picture). A data: URL, or null when no server has it.
   */
  /** @param {{ digest: string, mime: string }} media @param {typeof fetch} [fetchFn] @param {{ url?: string, assetId?: string }} [o] */
  async nftImage(media, fetchFn = fetch, { url = '', assetId = '' } = {}) {
    if (!media?.digest || !/^[0-9a-f]{64}$/.test(media.digest) || !IMAGE_MIME.test(media.mime)) return null;
    const timed = (ms) => (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined);
    // the engine's own copy (2.32+): the picture came with the NFT, encrypted for this wallet, and was checked
    // against the contract then; checked again here. Not while a refresh or send holds the engine: reading it then
    // panicked ("already borrowed"), so the picture waits for it (a few seconds), then asks the servers.
    for (let i = 0; this.engineBusy && i < 150; i++) await new Promise((r) => setTimeout(r, 100));
    try {
      const own = !this.engineBusy && typeof this.wallet?.mediaFile === 'function' ? this.wallet.mediaFile(media.digest) : null;
      if (own?.length) {
        const bytes = own instanceof Uint8Array ? own : new Uint8Array(own);
        const sum = hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
        if (sum === media.digest) return `data:${media.mime};base64,${base64.encode(bytes)}`;
      }
    } catch { /* the transfer servers, below */ }
    // the picture inside the NFT's own contract (RGB21 preview, 2.32.14 collections): no server needed. The same
    // bytes as its picture: kept as the picture once they match its fingerprint
    try {
      const p = assetId && !this.engineBusy && typeof this.wallet?.udaPreview === 'function' ? this.wallet.udaPreview(String(assetId)) : null;
      if (p?.data?.length) {
        const bytes = p.data instanceof Uint8Array ? p.data : new Uint8Array(p.data);
        const sum = hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
        if (sum === media.digest) {
          try { if (typeof this.w?.addMediaFile === 'function' && this.w.addMediaFile(bytes) === sum) { await this.media.put(sum, bytes); (this.mediaKept ??= new Set()).add(sum); } } catch { /* shown, not kept */ }
          return `data:${media.mime};base64,${base64.encode(bytes)}`;
        }
      }
    } catch { /* the servers, below */ }
    // a verified collection's picture from MASKED's server (an NFT still on its way): kept like the NFT's own copy
    // once it matches the fingerprint the NFT carries
    if (url) {
      try {
        const r = await fetchFn(url, { signal: timed(8000) });
        if (r.ok) {
          const bytes = new Uint8Array(await r.arrayBuffer());
          const sum = hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
          if (sum === media.digest) {
            try { if (!this.engineBusy && typeof this.w?.addMediaFile === 'function' && this.w.addMediaFile(bytes) === sum) { await this.media.put(sum, bytes); (this.mediaKept ??= new Set()).add(sum); } } catch { /* shown, not kept */ }
            return `data:${media.mime};base64,${base64.encode(bytes)}`;
          }
        }
      } catch { /* the transfer servers, below */ }
    }
    // older transfer servers (protocol 0.2) served pictures by digest: not the RGB 0.11.2 engine's (its pictures come
    // with each transfer), so not asked then (each ask was a slow failure before the picture showed)
    if (this.engineV1) return null;
    for (const e of this.transports) {
      try {
        const j = await rpc(endpointUrl(e), 'media.get', { attachment_id: media.digest }, fetchFn);
        if (typeof j?.result !== 'string' || !j.result) continue;
        const bytes = base64.decode(j.result);
        const sum = hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
        if (sum !== media.digest) continue;
        return `data:${media.mime};base64,${j.result}`;
      } catch { /* next server */ }
    }
    return null;
  }
  /** Whether this wallet knows `assetId` as an NFT (RGB21 / UDA). */
  async isNftAsset(assetId) {
    if (!this.canNft) return false;
    try { return (await this.listAssets()).uda.some((a) => a.assetId === assetId); } catch { return false; }
  }
  /** An NFT's traits (nftTraits) from its metadata.json, checked against its digest in the NFT; null without one. */
  async nftMeta(files) {
    const f = (files || []).find((x) => /^application\/json$/i.test(x?.mime) && /^[0-9a-f]{64}$/.test(x?.digest));
    if (!f || typeof this.wallet?.mediaFile !== 'function') return null;
    const own = this.wallet.mediaFile(f.digest);
    if (!own?.length || own.length > NFT_META_MAX) return null;
    const bytes = own instanceof Uint8Array ? own : new Uint8Array(own);
    if (hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))) !== f.digest) return null;
    try { return nftTraits(JSON.parse(new TextDecoder().decode(bytes))); } catch { return null; }
  }
  /**
   * A code NFT's program: its text/html file, checked against its digest in the NFT; null without one. The wallet never
   * runs it in its own pages: it shows in the escrow's sealed /api/nft-render frame (WalletRgb.nftCodeUrl).
   */
  async nftCode(files) {
    const f = (files || []).find((x) => /^text\/html$/i.test(x?.mime) && /^[0-9a-f]{64}$/.test(x?.digest));
    if (!f || typeof this.wallet?.mediaFile !== 'function') return null;
    const own = this.wallet.mediaFile(f.digest);
    if (!own?.length || own.length > NFT_CODE_MAX) return null;
    const bytes = own instanceof Uint8Array ? own : new Uint8Array(own);
    if (hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))) !== f.digest) return null;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }
  /** Transfers of one asset, or (null) the ones tied to no asset yet. */
  async listTransfers(assetId = null) { return plain(this.engineTransfers(assetId) || []); }
  engineTransfers(assetId) {
    return this.engineV1 ? this.wallet.listTransfers(assetId ? { id: assetId } : 'noAsset', null) : this.wallet.listTransfers(assetId);
  }
  /** Give up on a transfer that is still waiting for the other side (frees the RGB output an invoice reserved). */
  async failTransfer(batchTransferIdx) {
    const r = await this.wallet.failTransfers(this.requireOnline(), batchTransferIdx, false, false);
    await this.save();
    return !!r;
  }

  /** Sign a PSBT with this wallet's own keys. */
  sign(psbt) { return this.wallet.signPsbt(psbt); }

  /** Make outputs that can hold RGB assets (one Bitcoin transaction). */
  async createUtxos({ upTo = true, num: n = 4, size = LiteWallet.UTXO_SATS, feeRate }) {
    const online = this.requireOnline();
    const begin = (u, k) => this.wallet.createUtxosBegin(online, u, k, size, BigInt(Math.round(feeRate)), false);
    let psbt;
    // upTo counts outputs that still have room for more tokens and makes only the difference, so it can make none
    // (AllocationsAlreadyAvailable) while a send still finds no output to take its change: then make 2 anyway
    try { psbt = await begin(upTo, n); } catch (e) {
      if (!upTo || !/AllocationsAlreadyAvailable|allocations already available/i.test(String(e?.message || e))) throw e;
      psbt = await begin(false, 2);
    }
    const count = await this.wallet.createUtxosEnd(online, this.sign(psbt), false);
    await this.save();
    return count;
  }

  /**
   * Plain bitcoin from this RGB wallet to an address (the person's Bitcoin balance). Outputs holding RGB tokens never
   * move. `all`: everything else, the small empty RGB outputs too (the engine drains them, tokens stay).
   * @returns {Promise<string>} txid
   */
  /**
   * Outputs that hold launchpad NFTs (`protect`: 'txid:vout', from the launchpad) which this wallet sees as empty: it
   * lost their NFT's data, so a sweep (Move everything, freeing spare outputs) would spend them as bitcoin and
   * destroy the NFT. Returns those outpoints ([] when none).
   */
  burnRisk(protect) {
    // the launchpad's list (mints, Instant purchases) and this browser's own journal of asset outputs (M-01)
    const want = new Set([...[].concat(protect || []).map((x) => String(x).toLowerCase()), ...this.journal()]);
    if (!want.size) return [];
    let unspents = [];
    // the wallet's outputs can't be listed: nothing is known, so nothing is swept (M-01: never "no risk")
    try { unspents = plain(this.wallet.listUnspents(false)) || []; } catch {
      throw new Error('MASKED couldn\'t list this wallet\'s RGB outputs, so it stopped before moving anything. Refresh, then try again.');
    }
    return unspents
      .filter((u) => !(u.rgbAllocations || []).length)
      .map((u) => `${String(u.utxo?.outpoint?.txid || '').toLowerCase()}:${Number(u.utxo?.outpoint?.vout)}`)
      .filter((o) => want.has(o));
  }
  /** Stop a sweep that would spend NFT outputs this wallet can't see (see burnRisk). */
  guardSweep(protect) {
    const risk = this.burnRisk(protect);
    if (risk.length) {
      throw new Error(`MASKED stopped this: ${risk.length === 1 ? 'one of your RGB outputs holds an NFT' : `${risk.length} of your RGB outputs hold NFTs`} that this wallet can't see right now. Spending ${risk.length === 1 ? 'it' : 'them'} as bitcoin would destroy ${risk.length === 1 ? 'the NFT' : 'the NFTs'}. Run Settings → RGB → Recover missing NFTs first. To move bitcoin meanwhile, move an amount instead of everything.`);
    }
  }

  async sendBtcOut({ address, sats = 0, all = false, feeRate, protect = null }) {
    const online = this.requireOnline();
    if (all) this.guardSweep(protect);
    const rate = BigInt(Math.max(1, Math.round(Number(feeRate) || 1)));
    let txid;
    if (all) txid = await this.wallet.drainToEnd(online, this.sign(await this.wallet.drainToBegin(online, String(address), false, rate)));
    else txid = await this.wallet.sendBtcEnd(online, this.sign(await this.wallet.sendBtcBegin(online, String(address), BigInt(Math.floor(Number(sats))), rate, false)), false);
    await this.save();
    return String(txid);
  }

  /** The engine can free spare RGB outputs (engine: spareUtxos, freeSpareUtxosBegin). */
  get canFreeSpare() { return typeof this.wallet?.spareUtxos === 'function' && typeof this.wallet?.freeSpareUtxosBegin === 'function'; }
  /**
   * Outputs with no live token (a failed transfer's doesn't count) and why each isn't spare (engine: emptyUtxos):
   * Map outpoint -> '' (spare) | 'pending witness' | 'blinded receive' | 'transfer' | 'listing' | 'bitcoin operation' |
   * 'not broadcast' | 'unconfirmed'. null on an older engine.
   */
  emptyReasons() {
    if (typeof this.wallet?.emptyUtxos !== 'function') return null;
    try { return new Map((JSON.parse(String(this.wallet.emptyUtxos())) || []).map((x) => [String(x.outpoint).toLowerCase(), String(x.why || '')])); } catch { return null; }
  }
  /** Spare RGB outputs (nothing on them, nothing pending, not reserved, confirmed), as `txid:vout`; null on an older engine. */
  spareOutputs() {
    if (!this.canFreeSpare) return null;
    try { return new Set((plain(this.wallet.spareUtxos()) || []).map((x) => String(x).toLowerCase())); } catch { return null; }
  }
  /**
   * Free spare RGB outputs: keep `keep` for receiving tokens and turn the rest, with the plain bitcoin of this wallet,
   * into `parts` plain coins (several buys can go one after another). Outputs holding tokens never move.
   * @returns {Promise<{ txid: string, freed: number, sats: number }>}
   */
  /**
   * Split the RGB balance's plain bitcoin into `parts` coins of about the same size, so several buys (a batch of NFTs)
   * each have a coin and go through one after another. The engine's free-spare step does the split; it frees exactly
   * one spare RGB output with it (it needs one to free), the rest stay for receiving tokens. Outputs holding tokens
   * never move, and launchpad NFT outputs this wallet can't see stop it (see guardSweep).
   * @param {{ parts?: number, feeRate?: number, protect?: string[]|null }} [o]
   * @returns {Promise<{ txid: string, parts: number, prepared?: number }>}
   */
  async splitCoins({ parts = 4, feeRate = 1, protect = null } = {}) {
    if (!this.canFreeSpare) throw new Error('This RGB engine can\'t split coins yet. Update MASKED.');
    const online = this.requireOnline();
    this.guardSweep(protect);
    const spare = [...(this.spareOutputs() || [])];
    // none (all used by purchases): make two first, from the same bitcoin (one transaction). The split frees one of them
    // once they confirm; the other stays for receiving tokens. The person splits again after one block.
    if (!spare.length) {
      const made = await this.createUtxos({ upTo: false, num: 2, size: LiteWallet.UTXO_SATS, feeRate: Math.max(1, Math.round(Number(feeRate) || 1)) });
      return { txid: '', parts: 0, prepared: Number(made) || 2 };
    }
    const n = Math.max(2, Math.min(8, Math.floor(Number(parts) || 4)));
    const rate = BigInt(Math.max(1, Math.round(Number(feeRate) || 1)));
    const psbt = await this.wallet.freeSpareUtxosBegin(online, spare.length - 1, n, rate);
    const txid = String(await this.wallet.drainToEnd(online, this.sign(psbt)));
    await this.save();
    return { txid, parts: n };
  }
  /** @param {{ keep?: number, parts?: number, feeRate?: number, protect?: string[]|null }} [o] */
  async freeSpare({ keep = RGB_KEEP_SPARE, parts = 4, feeRate = 1, protect = null } = {}) {
    if (!this.canFreeSpare) throw new Error('This RGB engine can\'t free spare outputs yet. Update MASKED.');
    this.guardSweep(protect);
    const online = this.requireOnline();
    // invoices of this wallet no transaction pays (moves that never went out): given up first, they hold nothing
    const cancelled = await this.cancelUnpaidReceives();
    const spare = [...(this.spareOutputs() || [])];
    if (spare.length <= keep && cancelled) return { txid: '', freed: 0, sats: 0, cancelled };
    if (spare.length <= keep) throw new Error(`Only ${spare.length} spare RGB output${spare.length === 1 ? '' : 's'}: MASKED keeps ${keep} for receiving tokens, so there's nothing to free.`);
    const sats = await this.spareSats(spare.slice(keep));
    const rate = BigInt(Math.max(1, Math.round(Number(feeRate) || 1)));
    const psbt = await this.wallet.freeSpareUtxosBegin(online, keep, Math.max(1, Math.min(8, Number(parts) || 4)), rate);
    const txid = String(await this.wallet.drainToEnd(online, this.sign(psbt)));
    await this.save();
    return { txid, freed: spare.length - keep, sats, cancelled };
  }
  /** Witness invoices of this wallet still waiting that no transaction pays (engine: unpaidWitnessReceives). */
  unpaidReceives() {
    if (typeof this.wallet?.unpaidWitnessReceives !== 'function') return [];
    try { return (plain(this.wallet.unpaidWitnessReceives()) || []).map(Number); } catch { return []; }
  }
  /** Give up those invoices: nothing pays them, so nothing is lost. @returns {Promise<number>} how many */
  async cancelUnpaidReceives({ olderThanMs = 3600_000 } = {}) {
    // only old ones: a move or purchase made a moment ago may not be in this wallet's view of the chain yet
    const made = new Map();
    try { for (const t of plain(this.engineTransfers(null)) || []) made.set(Number(t.batchTransferIdx), Number(t.createdAt || 0) * (Number(t.createdAt) < 1e12 ? 1000 : 1)); } catch { /* none known: none old */ }
    const idx = this.unpaidReceives().filter((i) => made.has(i) && made.get(i) > 0 && Date.now() - made.get(i) > olderThanMs);
    if (!idx.length) return 0;
    const online = this.requireOnline();
    let n = 0;
    for (const i of idx) { try { if (await this.wallet.failTransfers(online, i, false, true)) n++; } catch { /* next */ } }
    await this.save().catch(() => {});
    return n;
  }
  /** Sats on the given outputs (from the engine's list). */
  async spareSats(outpoints) {
    const want = new Set(outpoints);
    let n = 0;
    for (const u of plain(this.wallet.listUnspents(false)) || []) {
      const o = u.utxo?.outpoint; if (o && want.has(`${String(o.txid).toLowerCase()}:${o.vout}`)) n += Number(u.utxo?.btcAmount ?? 0);
    }
    return n;
  }

  /** A new asset with a fixed supply, held by this wallet. */
  async issueAssetNia({ ticker, name, precision, amounts }) {
    const a = plain(this.wallet.issueAssetNia(ticker, name, precision, amounts));
    await this.save();
    return asset(a);
  }

  /** Sats the sender puts in the new output when paying a witness invoice (above dust, so it relays). */
  /** BTC on the receiver's new output for a "No BTC needed" invoice: the Taproot dust limit, the least Bitcoin allows. */
  static WITNESS_SATS = 330;
  /** Sats on a move's RGB output for the rest of the tokens (the rest of the bitcoin goes back to the RGB balance). */
  static MOVE_KEEP_SATS = 1000;
  static UTXO_SATS = RGB_UTXO_SATS;
  /** The engine's margin between a send's expiry and its invoice's (rgb-lib INVOICE_EXPIRATION_MARGIN_SECS). */
  static INVOICE_MARGIN_SECS = 600;

  /**
   * An invoice. Blind (default): receives onto one of our RGB outputs, blinded, so the sender learns no address;
   * needs a free RGB output. Witness: the sender creates the output (and pays its sats), so it works with no BTC.
   * @param {{ assetId?: string|null, amount?: number, durationSeconds?: number|null, witness?: boolean }} [o]
   */
  /** Every recipient ID this wallet has ever had a transfer for (all assets, and receives not tied to one). */
  usedRecipients() {
    const r = plain(this.wallet.listAssets([]) || {});
    const ids = [null, ...[...(r.nia || []), ...(r.ifa || []), ...(r.bfa || []), ...(r.uda || [])].map((a) => a?.assetId).filter(Boolean)];
    const out = new Set();
    for (const id of ids) for (const t of plain(this.engineTransfers(id)) || []) if (t?.recipientId) out.add(String(t.recipientId));
    return out;
  }
  /**
   * The engine's invoice call. The first time a token comes to this wallet the engine doesn't know it yet
   * (AssetNotFound): the invoice then names no token (the sender's tokens make it known), keeping the amount, or
   * any amount if the engine needs a token for that.
   */
  async receiveCall(make, assetId, assignment, durationSeconds) {
    // protocol 1.0: the invoice is reserved on the transfer servers (so the engine goes online) and has an expiry
    const expires = Math.floor(Date.now() / 1000) + (Number(durationSeconds) > 0 ? Number(durationSeconds) : 86400);
    const call = async (id, a) => plain(this.engineV1
      ? await this.wallet[make](this.requireOnline(), id, a, expires, this.transports, 1, null)
      : this.wallet[make](id, a, durationSeconds, this.transports, 1));
    try { return await call(assetId, assignment); } catch (e) {
      if (!assetId || !/AssetNotFound|not found/i.test(String(e?.message || e))) throw e;
      try { return await call(null, assignment); } catch (e2) { if (assignment === 'Any') throw e2; return call(null, 'Any'); }
    }
  }
  async onchainReceive({ assetId = null, amount = 0, durationSeconds = null, witness = false } = {}) {
    const assignment = amount ? { Fungible: amount } : 'Any';
    const make = witness ? 'witnessReceive' : 'blindReceive';
    // The wallet keeps one pinned address (reuseAddresses), and a witness invoice pays to the pinned *receive*
    // address. Two invoices on one address both match one payment and count it twice, so each witness invoice gets
    // a fresh receive address, and one already used by any earlier transfer is never handed out.
    const used = witness ? this.usedRecipients() : null;
    let r = null;
    for (let i = 0; i < 4; i++) {
      if (witness && typeof this.wallet.rotateAddress === 'function') this.wallet.rotateAddress(0); // 0 = receive keychain; the funding address (1) stays
      r = await this.receiveCall(make, assetId || null, assignment, durationSeconds);
      // A blind invoice puts the tokens on an output this wallet already has. If the chain shows that output spent
      // (sold through a listing whose record this copy lost, or moved by another copy) and the engine doesn't know,
      // tokens paid to it can never be moved again. Checked on the block server: such an output is marked spent and
      // the invoice made again on another one.
      if (!witness) {
        const stale = await this.blindSealSpent(r, assetId).catch(() => '');
        if (!stale) break;
        try { await this.wallet.failTransfers(this.requireOnline(), r.batchTransferIdx, false, true); } catch { /* it expires */ }
        try { this.wallet.markOutpointSpent?.(stale); } catch { /* the next invoice is checked the same way */ }
        r = null;
        continue;
      }
      if (!used.has(String(r?.recipientId ?? ''))) break;
      // a reused one is cancelled at once, so it can never match a payment
      try { await this.wallet.failTransfers(this.requireOnline(), r.batchTransferIdx, false, true); } catch { /* offline: it stays open, but it is never shown */ }
      r = null;
    }
    await this.save();
    if (!r) throw new Error('Could not make a fresh RGB invoice. Try again.');
    return { invoice: String(r?.invoice ?? ''), recipientId: String(r?.recipientId ?? ''), expirationTimestamp: r?.expirationTimestamp ?? null, batchTransferIdx: r?.batchTransferIdx ?? null };
  }

  /** A blind invoice's output (txid:vout) when the chain shows it already spent; '' when it's unspent or unknown. */
  async blindSealSpent(r, assetId = null) {
    if (r?.batchTransferIdx == null) return '';
    let t = null;
    for (const id of [...new Set([assetId || null, null])]) {
      t = (plain(this.engineTransfers(id)) || []).find((x) => Number(x?.batchTransferIdx) === Number(r.batchTransferIdx) && x?.receiveUtxo);
      if (t) break;
    }
    const u = t?.receiveUtxo;
    if (!u?.txid) return '';
    const sp = await (await this.esplora(`/tx/${u.txid}/outspend/${u.vout}`)).json();
    return sp?.spent ? `${String(u.txid).toLowerCase()}:${u.vout}` : '';
  }
  async decodeRGBInvoice({ invoice }) {
    const inv = new this.lib.WasmInvoice(invoice);
    try {
      const d = plain(inv.invoiceData());
      return {
        invoice, recipientId: String(d?.recipientId ?? ''), assetId: d?.assetId ?? undefined,
        network: String(d?.network ?? '').toLowerCase(), expirationTimestamp: d?.expirationTimestamp ?? null,
        amount: Number(d?.assignment?.Fungible || 0), witness: String(d?.recipientId ?? '').includes('wvout:'),
        transportEndpoints: (d?.transportEndpoints || []).map(String),
        // protocol 1.0 invoices: the recipient's key and encryption preference
        publicKey: d?.publicKey ? String(d.publicKey) : null, encryption: d?.encryption ?? null,
      };
    } finally { inv.free(); }
  }

  /** Send to an invoice (blind or witness): build, sign and broadcast. */
  async onchainSend({ invoice, assetId, amount, feeRate, endpoint = '', nft: isNft = false }) {
    if (isNft && !this.canNft) throw new Error('This MASKED build can\'t send NFTs. Update MASKED.');
    if (assetId) { try { await this.wallet.sync(this.requireOnline()); } catch { /* checked below with the last known state */ } await this.requireInSync(assetId); }
    // more than is free right now: say where the rest is, before the engine refuses with "Insufficient total assignments"
    if (assetId && !isNft) { const why = this.sendBlocker(assetId, amount); if (why) throw new Error(why); }
    if (this.engineV1) return this.onchainSendNative({ invoice, assetId, amount, feeRate, isNft });
    if (isInvoiceV1(invoice)) { if (isNft) throw new Error('MASKED can\'t send an NFT to this kind of invoice yet.'); return this.onchainSendV1({ invoice, assetId, amount, feeRate }); }
    const online = this.requireOnline();
    const d = await this.decodeRGBInvoice({ invoice });
    const recipients = {
      [assetId]: [{
        recipientId: d.recipientId,
        // a witness invoice: we create the receiver's output, with a few sats in it
        // rgb-lib-wasm wants amountSat as a string here (a number is refused), while the token amount is a number
        witnessData: d.witness ? { amountSat: String(LiteWallet.WITNESS_SATS), blinding: null } : null,
        assignment: isNft ? 'NonFungible' : { Fungible: amount },
        transportEndpoints: endpoint ? [rpcEndpoint(endpoint)] : d.transportEndpoints.length ? d.transportEndpoints : [this.transport],
      }],
    };
    if (isNft && d.assetId && d.assetId !== assetId) throw new Error('This invoice is for another asset.');
    const psbt = await this.wallet.sendBegin(online, recipients, false, BigInt(Math.round(feeRate)), 1);
    const r = plain(await this.endOrForget(online, psbt));
    await this.save();
    return r;
  }

  /**
   * Send with the RGB 0.11.2 engine (protocol 1.0, built in): the recipient's key, encryption and expiry come from the
   * invoice; the recipient acknowledges on MASKED's own transfer server, and the engine broadcasts once it has.
   */
  async onchainSendNative({ invoice, assetId, amount, feeRate, isNft = false }) {
    const online = this.requireOnline();
    const d = await this.decodeRGBInvoice({ invoice });
    if (!d.transportEndpoints.length || !d.publicKey) {
      throw new Error('This invoice uses the old transfer server protocol (0.2). Ask the recipient for a new invoice from an up-to-date wallet (MASKED 2.29 or later, UniSat 1.8 or later).');
    }
    const now = Math.floor(Date.now() / 1000);
    // the send must lapse at least 10 minutes (the engine's margin for clock differences) before the invoice does,
    // so the recipient is still waiting whenever it goes out; 2 more minutes for this computer's clock
    const invoiceExp = Number(d.expirationTimestamp) || 0;
    const expires = invoiceExp ? invoiceExp - LiteWallet.INVOICE_MARGIN_SECS - 120 : now + 86400;
    if (expires < now + 300) throw new Error('This invoice expires too soon to pay safely. Ask the recipient for a new one.');
    const recipients = {
      [assetId]: [{
        recipientId: d.recipientId,
        witnessData: d.witness ? { amountSat: String(LiteWallet.WITNESS_SATS), blinding: null } : null,
        assignment: isNft ? 'NonFungible' : { Fungible: amount },
        transportEndpoints: d.transportEndpoints,
        publicKey: d.publicKey, encryption: d.encryption, expirationTimestamp: invoiceExp || null,
      }],
    };
    const begin = await this.wallet.sendBegin(online, recipients, false, BigInt(Math.round(feeRate)), 1, expires, this.transport, null, false);
    const psbt = typeof begin === 'string' ? begin : begin?.psbt;
    const r = plain(await this.endOrForget(online, psbt));
    await this.save();
    return r;
  }

  /**
   * Finish a begun send. When finishing fails (the recipient's transfer server refused the transfer, say), nothing was
   * broadcast: the begun transfer is dropped, so its outputs are free for the next try. Kept, it held them until the
   * invoice's expiry, and every new send of that token failed with "Insufficient total assignments".
   */
  async endOrForget(online, psbt) {
    const signed = this.sign(psbt);
    try { return await this.wallet.sendEnd(online, signed, false); } catch (e) {
      let txid = '';
      try { txid = String(this.lib.WasmWallet.psbtTxid(signed)); } catch { /* none */ }
      // only one this wallet never recorded as a transfer (a recorded one is cancelled from the token's page)
      let recorded = true;
      try { recorded = (plain(this.wallet.outputLocks?.()) || []).some((l) => String(l?.txid || '').toLowerCase() === txid.toLowerCase()); } catch { recorded = true; }
      if (txid && !recorded) { try { this.wallet.abandonColoring?.(txid); await this.save(); } catch { /* kept until it expires */ } }
      throw e;
    }
  }

  /** This engine can pay invoices whose transfer server speaks RGB proxy protocol 1.0. */
  // colorSwap takes the seal blinding as its 10th argument only from the engine built with protocol 1.0 support; an
  // older one would ignore it and the recipient could never find its tokens, so it must be there
  get canProxyV1() { return !this.engineV1 && this.canSwap && (this.wallet.colorSwap?.length ?? 0) >= 10 && typeof this.wallet.pendingConsignment === 'function' && typeof this.lib.WasmWallet?.completePresignedConsignment === 'function'; }

  /**
   * Pay an invoice whose transfer server speaks RGB proxy protocol 1.0 (see proxyV1.mjs), as a donation: the
   * recipient's witness seal gets the blinding both sides derive from their keys, the consignment carries the signed
   * transaction and goes, encrypted, to the recipient's server, then MASKED broadcasts.
   */
  async onchainSendV1({ invoice, assetId, amount, feeRate }) {
    if (!this.canProxyV1) throw new Error('This MASKED build can\'t pay this invoice: its transfer server speaks protocol 1.0. Update MASKED.');
    const online = this.requireOnline();
    const d = await this.decodeRGBInvoice({ invoice });
    if (!d.witness) throw new Error('MASKED pays protocol 1.0 invoices that pay to an address (witness). Ask for that kind of invoice.');
    const q = readInvoiceV1(invoice);
    if (!q.expiry) throw new Error('This invoice has no expiry, which protocol 1.0 requires.');
    if (q.expiry <= Date.now() / 1000 + 120) throw new Error('This RGB invoice has expired.');
    const invoiceId = invoiceIdOf(q.beneficiary, q.pk);
    const picked = await pickEndpoint(q.endpoints.length ? q.endpoints : d.transportEndpoints, invoiceId);
    const sender = newSenderKey();
    const { key, blinding } = sharedKeys(sender.seed, q.pk);
    // the transaction: an RGB coin holding the tokens, bitcoin for the fee; outputs: commitment, the invoice's output,
    // change. The engine puts any token change back on another output of this wallet.
    await this.wallet.sync(online);
    // the tokens: one output if one holds enough, else several (the engine spends them all and keeps the change)
    const pick = sendCoinsFor(plain(this.wallet.listUnspents(false)) || [], assetId, amount, this.reserved);
    if (!pick.coins) throw new Error(pick.held > 0n
      ? `Only ${pick.held.toLocaleString('en-US')} of this token is settled and free in this wallet (base units). Wait for incoming transfers to settle, or send less.`
      : 'None of this token is settled and free in this wallet yet. Wait for incoming transfers to settle.');
    const froms = pick.coins;
    const rate = Math.max(1, Number(feeRate) || 1);
    const sealScript = this.lib.WasmWallet.witnessSealScript(invoice);
    const seal = BigInt(LiteWallet.WITNESS_SATS);
    const own = await this.ownScript();
    const feeFor = (n) => BigInt(Math.ceil(rate * txVbytes([...Array(froms.length).fill(P2TR_SCRIPT), ...Array(n).fill(P2TR_SCRIPT)], [OPRET_SCRIPT, sealScript, own])));
    const tokenSats = froms.reduce((t, c) => t + BigInt(c.sats), 0n);
    // the token outputs' own sats count towards the seal and the fee; bitcoin coins top up the rest
    const short = feeFor(1) + seal + 546n - tokenSats;
    const { all, confirmed } = await this.btcCoins();
    const pay = short > 0n ? payCoinsFor(confirmed, all, short, feeFor(2) - feeFor(1)) : { coins: [] };
    if (!pay) throw new Error(`Your RGB wallet needs about ${short.toLocaleString('en-US')} sats in bitcoin for this. Tap Add Bitcoin under RGB balance on Home.`);
    const infos = await Promise.all([...froms, ...pay.coins].map((c) => this.outpointInfo(c.outpoint)));
    const sis = infos.slice(0, froms.length), fis = infos.slice(froms.length);
    const fee = BigInt(Math.ceil(rate * txVbytes(infos.map((f) => f.script), [OPRET_SCRIPT, sealScript, own])));
    const change = infos.reduce((t, f) => t + BigInt(f.sats), 0n) - seal - fee;
    if (change < 546n) throw new Error('Not enough bitcoin for the network fee.');
    const unsigned = this.lib.WasmWallet.newSwapPsbt(
      [...froms.map((c, k) => ({ outpoint: c.outpoint, sats: sis[k].sats, script: sis[k].script, tx: sis[k].tx })), ...pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: fis[k].sats, script: fis[k].script, tx: fis[k].tx }))],
      [{ script: sealScript, sats: Number(seal) }, { script: own, sats: Number(change) }],
    );
    // no 0.2 server, and the derived blinding: MASKED delivers the consignment itself
    const colored = await this.wallet.colorSwap(online, unsigned, assetId, BigInt(amount), d.recipientId, SEAL_OUTPUT, seal, [], 1, blinding);
    const signed = this.sign(colored);
    const txHex = this.extractHex(signed);
    const txid = String(this.lib.WasmWallet.psbtTxid(colored));
    // a donation's consignment carries the signed transaction (same txid: the signatures are witness data)
    try {
      const consignment = this.lib.WasmWallet.completePresignedConsignment(Uint8Array.from(this.wallet.pendingConsignment(txid, assetId)), txid, txHex);
      await deliverConsignment({ invoice: q, picked, sender, key, consignment });
    } catch (e) {
      // not delivered, so never broadcast: drop the colouring so the tokens stay spendable
      try { this.wallet.abandonColoring?.(txid); await this.save(); } catch { /* a reload drops it too */ }
      throw e;
    }
    // delivered: now broadcast (the spec: never before the upload succeeded)
    let r;
    try { r = plain(await this.wallet.sendEnd(online, signed, true)); } catch (e) {
      // refused by the network (e.g. a coin already spent by an unconfirmed transaction): it never happened, so the
      // tokens are freed; the recipient's server holds a transfer that never confirms, so that invoice is used up
      try { this.wallet.abandonColoring?.(txid); await this.save(); } catch { /* a reload drops it too */ }
      throw e;
    }
    await this.save();
    return { ...r, txid: String(r?.txid || txid), protocol: PROXY_V1 };
  }

  // ---- peer-to-peer swaps (see swap.mjs). `store` keeps each step's state across approval windows. ----
  get canSwap() { return typeof this.lib.WasmWallet?.newSwapPsbt === 'function' && typeof this.wallet.colorSwap === 'function'; }
  requireSwaps() { if (!this.canSwap) throw new Error('This MASKED build has no swap engine yet. Update MASKED.'); }
  /** The output script of this wallet's bitcoin address, hex. */
  /**
   * Where a sale's bitcoin goes: the person's Public address (a P2TR script, hex) when set; this RGB wallet otherwise.
   * The RGB wallet's own bitcoin is only for network fees.
   */
  setPayoutScript(hex) { this.payoutHex = /^5120[0-9a-f]{64}$/i.test(String(hex || '')) ? String(hex).toLowerCase() : null; }
  async payoutScript() { return this.payoutHex || this.ownScript(); }
  async ownScript() {
    const net = this.net === 'Mainnet' ? btc.NETWORK : btc.TEST_NETWORK;
    return hex.encode(btc.OutScript.encode(btc.Address(net).decode(await this.wallet.getAddress())));
  }
  /** The script of this wallet's RGB side: an NFT minted onto it can be taken in (adoptUdaGenesis only knows these). */
  coloredScript() {
    const net = this.net === 'Mainnet' ? btc.NETWORK : btc.TEST_NETWORK;
    return hex.encode(btc.OutScript.encode(btc.Address(net).decode(String(this.wallet.coloredAddress()))));
  }
  /** An output from the block server: value, script and the whole transaction. */
  async outpointInfo(op) {
    const [txid, vout] = String(op).split(':');
    const base = this.indexer || this.indexers()[0];
    // the transaction's bytes (and its outputs) never change: from what MASKED already fetched when it can
    const [j, h] = await Promise.all([keptFetch(`${base}/tx/${txid}`), keptFetch(`${base}/tx/${txid}/hex`)]);
    if (!j.ok || !h.ok) throw new Error(`Can't read ${short(op)} from the block server (${j.ok ? h.status : j.status}).`);
    const out = (await j.json()).vout?.[Number(vout)];
    if (!Number.isSafeInteger(out?.value)) throw new Error(`${short(op)} does not exist.`);
    return { sats: out.value, script: String(out.scriptpubkey), tx: (await h.text()).trim() };
  }
  /** Every output of this wallet, RGB and plain, as "txid:vout". */
  async ownOutpoints() {
    const online = this.requireOnline();
    const rgb = plain(this.wallet.listUnspents(false)) || [];
    const plainCoins = (await this.wallet.listUnspentsVanilla(online, 0, true)) || [];
    return new Set([...rgb.map((u) => `${String(u.utxo.outpoint.txid).toLowerCase()}:${u.utxo.outpoint.vout}`), ...plainCoins.map((c) => outpointOf(c.outpoint))]);
  }
  checkNet(network) {
    if (typeof network === 'string' && network && network.toLowerCase() !== this.net.toLowerCase()) throw new Error(`This RGB wallet is on ${this.net} and the site is on ${network}.`);
  }

  /**
   * Every RGB token this wallet holds, for a site's "pick a token": [{ assetId, ticker, name, precision, spendable,
   * max, instant }] with `spendable` and `max` (the most one offer can sell) in base units, and `instant` the amounts
   * an Instant listing sells with no move (live at once). Outputs promised to Instant
   * listings don't count.
   */
  async assetList() {
    try { await this.wallet.sync(this.requireOnline()); } catch { /* last known figures */ }
    // (tokens left on this wallet's own unconfirmed moves count as free: listings can use them, see `listable`)
    const everything = this.listable(plain(this.wallet.listUnspents(false)) || []);
    const unspents = everything.filter((u) => { const o = u.utxo?.outpoint; return !o || !this.reserved.has(`${String(o.txid).toLowerCase()}:${o.vout}`); });
    const { nia, ifa, bfa = [] } = await this.listAssets();
    // instant: amounts that sit alone on an output, so an Instant listing of exactly that is live at once (no move);
    // held: where the balance is (free, in listings, waiting for a block, unusable)
    const tokens = [...nia, ...ifa, ...bfa].map((a) => ({ assetId: a.assetId, ticker: a.ticker, name: a.name, precision: a.precision, spendable: String(a.balance.spendable), max: offerable(unspents, a.assetId).max, maxInstant: offerable(unspents, a.assetId).total, instant: instantAmounts(unspents, a.assetId), held: heldBreakdown(everything, a.assetId, this.reserved) }))
      .filter((a) => BigInt(a.spendable) > 0n || BigInt(a.max) > 0n);
    // NFTs (2.32): one of one, marked nft; listed: already promised to an Instant listing of this wallet; alone: on an
    // output of its own (its listing is live at once, no move)
    const nfts = this.canNft ? (await this.listAssets()).uda.filter((a) => a.balance.settled > 0 || a.balance.future > 0).map((a) => {
      const held = heldBreakdown(everything, a.assetId, this.reserved);
      return { assetId: a.assetId, ticker: a.ticker, name: a.name, precision: 0, nft: true, spendable: String(a.balance.spendable), max: offerable(unspents, a.assetId).max, listed: held.listed !== '0', alone: !!exactCoinFor(unspents, a.assetId, 1n), held };
    }) : [];
    return [...tokens, ...nfts];
  }

  /**
   * Everything this RGB wallet holds, output by output, with what each is doing (Settings → RGB → What's in this
   * wallet): plain bitcoin coins (amount, confirmed, just spent by this wallet), and RGB outputs (sats, the tokens on
   * them, and a state: free, on sale (an Instant listing), going live, being cancelled, waiting for a block, unusable,
   * or empty: a spare output that can take a token). `store`: the Instant listings, to name what an output is promised to.
   */
  async outputsReport(store = null) {
    const online = this.requireOnline();
    try { await this.wallet.sync(online); } catch { /* last known */ }
    if (store) this.syncOwnUnconfirmed(store);
    const all = this.listable(plain(this.wallet.listUnspents(false)) || []);
    const { nia, ifa, bfa = [], uda = [] } = await this.listAssets();
    // (an NFT shows by its name: RATS #5)
    /** @type {Map<string, { ticker: string, precision: number }>} */
    const meta = new Map();
    for (const a of [...nia, ...ifa, ...bfa]) meta.set(a.assetId, { ticker: a.ticker, precision: a.precision });
    for (const a of uda) meta.set(a.assetId, { ticker: a.name || a.ticker, precision: 0 });
    // what each promised output is for
    const promised = new Map();
    try { for (const [id, e] of Object.entries(store?.all?.() || {})) if (e?.role === 'seller' && e.coin && ['moving', 'queued', 'ready', 'cancelling'].includes(e.stage)) promised.set(String(e.coin).toLowerCase(), { offerId: id, stage: e.stage === 'moving' && e.resign && e.templateTxid ? 'ready' : e.stage, assetId: e.assetId, amount: String(e.amount || ''), priceSats: String(e.priceSats || ''), waiting: e.stage === 'moving' && e.waiting ? String(e.waiting).slice(0, 240) : '' }); } catch { /* none */ }
    const spareSet = this.spareOutputs();
    const reasons = this.emptyReasons();
    const rgb = all.map((u) => {
      const o = u.utxo?.outpoint || {};
      const op = `${String(o.txid).toLowerCase()}:${o.vout}`;
      const tokens = (u.rgbAllocations || []).filter((a) => unitsOf(a.assignment) != null).map((a) => ({ assetId: a.assetId, ticker: meta.get(a.assetId)?.ticker || '', precision: meta.get(a.assetId)?.precision ?? 0, amount: String(unitsOf(a.assignment)), settled: !!a.settled }));
      const p = promised.get(op);
      const invoices = Number(u.pendingBlinded || 0);
      // a plain bitcoin coin the engine lists too: it's in `coins`
      if (!tokens.length && !invoices && u.utxo?.colorable === false) return null;
      const state = p ? (p.stage === 'ready' ? 'on sale' : p.stage === 'cancelling' ? 'cancelling' : 'going live')
        : this.reserved.has(op) ? 'promised'
          : !tokens.length && invoices ? 'invoice'
          : !tokens.length ? (spareSet && !spareSet.has(op) ? 'held' : 'empty')
            : u.utxo?.colorable === false ? 'unusable'
              : tokens.some((t) => !t.settled) || u.utxo?.exists === false ? 'waiting'
                : 'free';
      return { outpoint: op, sats: Number(u.utxo?.btcAmount ?? 0), tokens, state, listing: p || null, invoices, why: state === 'held' ? (reasons?.get(op) || '') : '' };
    }).filter(Boolean);
    // tokens waiting on a transaction no block server has (dropped from the mempool, or never sent): they never arrived
    const missing = new Map();
    for (const o of rgb.filter((x) => x.state === 'waiting').slice(0, 6)) {
      const txid = o.outpoint.split(':')[0];
      if (!missing.has(txid)) missing.set(txid, await this.txMissing(txid));
      if (missing.get(txid)) o.state = 'dropped';
    }
    let coins = [];
    try {
      const vanilla = (await this.wallet.listUnspentsVanilla(online, 0, true)) || [];
      const conf = new Set(((await this.wallet.listUnspentsVanilla(online, 1, true)) || []).map((c) => String(outpointOf(c.outpoint) || '')));
      const spent = this.justSpent();
      coins = vanilla.filter((c) => !c.is_spent).map((c) => { const op = String(outpointOf(c.outpoint) || ''); return { outpoint: op, sats: Number(c.txout?.value ?? 0), confirmed: conf.has(op), justSpent: spent.has(op.toLowerCase()) }; });
    } catch { coins = []; }
    const order = { 'on sale': 0, 'going live': 1, cancelling: 2, promised: 3, invoice: 4, free: 5, waiting: 6, dropped: 7, unusable: 8, held: 9, empty: 10 };
    rgb.sort((a, b) => order[a.state] - order[b.state] || b.tokens.length - a.tokens.length);
    coins.sort((a, b) => b.sats - a.sats);
    // per token: where its balance is
    const byToken = [...meta].map(([assetId, m]) => ({ assetId, ...m, ...heldBreakdown(all, assetId, this.reserved) })).filter((t) => [t.free, t.listed, t.waiting, t.other].some((v) => BigInt(v) > 0n));
    // recent activity: token transfers (sends, receives, moves) and Instant listings (sold, bought, cancelled)
    const activity = [];
    for (const [assetId, m] of meta) {
      let list = [];
      try { list = plain(this.engineTransfers(assetId)) || []; } catch { list = []; }
      for (const t of list) {
        const amount = (t.assignments || []).reduce((n, x) => n + BigInt(x?.Fungible ?? 0), 0n);
        activity.push({ type: 'transfer', assetId, ticker: m.ticker, precision: m.precision, kind: String(t.kind || ''), status: String(t.status || ''), amount: String(amount), txid: t.txid ? String(t.txid) : '', at: Number(t.createdAt || 0) * (Number(t.createdAt) < 1e12 ? 1000 : 1) });
      }
    }
    try {
      for (const [id, e] of Object.entries(store?.all?.() || {})) {
        if (!e || !['seller', 'buyer'].includes(e.role)) continue;
        const m = meta.get(e.assetId) || { ticker: '', precision: 0 };
        activity.push({ type: 'listing', offerId: id, role: e.role, stage: String(e.stage === 'moving' && e.resign && e.templateTxid ? 'ready' : e.stage || ''), assetId: e.assetId || '', ticker: m.ticker || '', precision: m.precision ?? 0, amount: String(e.amount || '0'), priceSats: String(e.priceSats || ''), coin: e.coin || '', txid: String(e.soldTxid || e.cancelTxid || e.txid || e.moveTxid || ''), at: Number(e.at || 0) });
      }
    } catch { /* none */ }
    activity.sort((a, b) => b.at - a.at);
    // receives still waiting for the other side (their transfer data): an output paying one stays "pending witness"
    const pendingReceives = [];
    for (const id of [null, ...meta.keys()]) {
      let list = [];
      try { list = plain(this.engineTransfers(id)) || []; } catch { list = []; }
      for (const t of list) {
        if (!/^Receive/.test(String(t.kind || '')) || String(t.status) !== 'WaitingCounterparty') continue;
        const m = id ? meta.get(id) : null;
        const sec = (v) => Number(v || 0) * (Number(v) < 1e12 ? 1000 : 1);
        pendingReceives.push({ batchTransferIdx: t.batchTransferIdx ?? null, assetId: id || '', ticker: m?.ticker || '', precision: m?.precision ?? 0, kind: String(t.kind), witness: String(t.kind) === 'ReceiveWitness', amount: String((t.requestedAssignment && (t.requestedAssignment.Fungible ?? '')) || ''), recipientId: String(t.recipientId || ''), txid: t.txid ? String(t.txid) : '', at: sec(t.createdAt), expires: sec(t.expiration), unpaid: false });
      }
    }
    const unpaid = new Set(this.unpaidReceives());
    for (const p of pendingReceives) p.unpaid = p.witness && unpaid.has(Number(p.batchTransferIdx));
    pendingReceives.sort((a, b) => b.at - a.at);
    const locks = await this.lockedOutputs().catch(() => []);
    for (const l of locks) { const m = meta.get(l.assetId); l.ticker = m?.ticker || ''; l.precision = m?.precision ?? 0; }
    return { at: Date.now(), coins, rgb, tokens: byToken, activity: activity.slice(0, 40), pendingReceives: pendingReceives.slice(0, 100), unpaidReceives: unpaid.size, canFreeSpare: this.canFreeSpare, keepSpare: RGB_KEEP_SPARE, locks };
  }

  // ---- outputs held by transfers that never went out (2.31.3) ----
  // A sale prepared on a market that the buyer never finished, an invoice nobody paid, a purchase the seller never
  // sent: the engine keeps the output they'd use (and every token on it) out of the spendable balance until they
  // finish, which they never will. Their transaction is on no block server, so nothing happened on chain: giving them
  // up frees the output. (Pepe: 104 SPPT held "waiting for a block" for days, their output unspent.)
  get canReleaseLocks() { return typeof this.wallet?.outputLocks === 'function' && typeof this.wallet?.releaseUnbroadcast === 'function'; }
  /** Whether a block server this wallet uses has `txid` (the first two of its list). Unsure counts as yes. */
  async txOnChain(txid) {
    const bases = [...new Set([this.indexer, ...this.indexers()].filter(Boolean))].slice(0, 2);
    for (const base of bases) {
      try {
        const r = await fetch(`${base}/tx/${txid}/status`, { signal: AbortSignal.timeout(10_000) });
        if (r.ok) return true;
        if (r.status !== 404 && r.status !== 400) return true; // a server problem: not a "no"
      } catch { return true; }
    }
    return false;
  }
  /**
   * The outputs held by transfers not finished: [{ outpoint, idx, kind, assetId, amount, txid, status, since,
   * onChain, releasable }]. Releasable: an hour old, and no block server has its transaction (or it has none). Outputs
   * of live Instant listings are left out (their signed listing holds them on purpose).
   */
  async lockedOutputs() {
    if (!this.canReleaseLocks) return [];
    let list = [];
    try { list = plain(this.wallet.outputLocks()) || []; } catch { return []; }
    const known = new Map(), now = Date.now(), out = [];
    for (const l of list) {
      const op = String(l.outpoint).toLowerCase();
      if (this.reserved.has(op)) continue;
      const txid = l.txid ? String(l.txid) : '';
      if (txid && !known.has(txid)) known.set(txid, await this.txOnChain(txid));
      const since = Number(l.createdAt || 0) * (Number(l.createdAt) < 1e12 ? 1000 : 1);
      const onChain = txid ? known.get(txid) : false;
      out.push({ outpoint: op, idx: Number(l.batchTransferIdx), kind: String(l.kind), assetId: String(l.assetId || ''), amount: String(l.amount ?? 0), txid, status: String(l.status), since, onChain, releasable: !onChain && now - since > 3600_000 });
    }
    return out;
  }
  /** Give up one transfer that never went out (checked again here), freeing the outputs it held. */
  async releaseLock({ idx }) {
    const all = (await this.lockedOutputs()).filter((l) => l.idx === Number(idx));
    if (!all.length) throw new Error('That transfer doesn\'t hold anything any more.');
    if (all.some((l) => l.onChain)) throw new Error('Its transaction is on the network: it finishes by itself after its block. Nothing to release.');
    if (all.some((l) => !l.releasable)) throw new Error('This transfer was made less than an hour ago: give the other side a little time first.');
    this.wallet.releaseUnbroadcast(Number(idx));
    await this.save();
    return { released: all.length, outpoints: [...new Set(all.map((l) => l.outpoint))] };
  }
  /**
   * A market says a trade was left or expired (`rgb.releaseTrade`): give up this wallet's part of it straight away (no
   * hour to wait), if its transaction never went out. `stores`: the swap stores the trade may be in.
   */
  async releaseTrade({ offerId }, stores) {
    const id = String(offerId);
    const entries = stores.map((st) => st.get(id)).filter(Boolean);
    if (!entries.length) return { released: 0 };
    const p2p = entries.find((e) => e.role === 'seller' || e.role === 'buyer');
    if (p2p && stores[0].get(id) === p2p && !p2p.accepted && !p2p.sent && !p2p.done) { await this.p2pCancel({ tradeId: id }, stores[0]); return { released: 1 }; }
    const txids = new Set(entries.flatMap((e) => [e.txid, e.sent]).filter(Boolean).map(String));
    let n = 0;
    for (const l of await this.lockedOutputs()) {
      if (!txids.has(l.txid) || l.onChain) continue;
      try { this.wallet.releaseUnbroadcast(l.idx); n++; txids.delete(l.txid); } catch { /* already finished */ }
    }
    if (n) await this.save();
    return { released: n };
  }
  /** Release what never went out after a day, by itself (on open): a stalled trade holds nothing for good. */
  async autoReleaseLocks() {
    let n = 0;
    for (const l of await this.lockedOutputs().catch(() => [])) {
      if (!l.releasable || Date.now() - l.since < 24 * 3600_000) continue;
      try { this.wallet.releaseUnbroadcast(l.idx); n++; } catch { /* the next open */ }
    }
    if (n) { await this.save(); console.info('[MASKED] released', n, 'RGB transfers that never went out (a day old, no transaction on chain)'); }
    return n;
  }

  /** This wallet's plain bitcoin coins: confirmed, and all (with its own unconfirmed change). */
  async btcCoins({ skipSync = false } = {}) {
    const online = this.requireOnline();
    const all = (await this.wallet.listUnspentsVanilla(online, 0, skipSync)) || [];
    const confirmed = (await this.wallet.listUnspentsVanilla(online, 1, true)) || [];
    // never a coin this wallet's own transaction spent a moment ago: the block server may not show it spent yet, and
    // a second transaction on it is refused ("insufficient fee", the second of two Instant buys in a row)
    const spent = this.justSpent();
    const ok = (c) => !spent.has(String(outpointOf(c.outpoint) || '').toLowerCase());
    return { all: all.filter(ok), confirmed: confirmed.filter(ok) };
  }
  /** Coins this wallet's own transactions spent in the last hour (`spentNow`). */
  justSpent() {
    const now = Date.now(), m = this._justSpent || (this._justSpent = new Map());
    for (const [k, at] of m) if (now - at > 3600_000) m.delete(k);
    return new Set(m.keys());
  }
  spentNow(outpoints) {
    const m = this._justSpent || (this._justSpent = new Map());
    for (const o of outpoints || []) if (o) m.set(String(o).toLowerCase(), Date.now());
  }

  /**
   * Base units of a token on this wallet's settled outputs, not promised to a listing: what "What's in this RGB
   * wallet" shows as free. The engine's spendable balance can lag behind it (a move that confirmed, its transfer not
   * marked settled yet), which blocked listings the wallet could make (2.31.2).
   */
  freeToList(assetId) {
    try { return Number(heldBreakdown(plain(this.wallet.listUnspents(false)) || [], String(assetId), this.reserved).free); } catch { return 0; }
  }
  /** How much of an asset this wallet can offer: { total, max } (one swap uses one RGB output). */
  async offerableAmount({ assetId }) {
    try { await this.wallet.sync(this.requireOnline()); } catch { /* last known figures */ }
    return offerable(plain(this.wallet.listUnspents(false)) || [], String(assetId || ''));
  }

  /** Buyer, step 1: pick a bitcoin output (confirmed first), make an invoice for the tokens. Returns the session for the seller. */
  async prepareBuy({ offerId, network, offer, feeRate }, store) {
    this.requireSwaps(); this.checkNet(network);
    const o = readOffer(offer, offerId);
    if (o.state && o.state !== 'OPEN') throw new Error(`The offer is ${o.state.toLowerCase()}.`);
    const fee = BigInt(Math.ceil(Math.max(1, Number(feeRate) || 1) * SWAP_SIZE_VB));
    const need = o.priceSats + fee + BigInt(SEAL_SATS);
    const { all, confirmed } = await this.btcCoins();
    // the four-step format takes one bitcoin input: a confirmed coin, or change from this wallet's last trade
    const coin = buyerCoinFor(confirmed, need) || buyerCoinFor(all, need);
    if (!coin) throw new Error(`Your RGB wallet needs one bitcoin output over ${need.toLocaleString('en-US')} sats. Tap Add Bitcoin under RGB balance on Home.`);
    // an invoice for exactly this amount; no asset ID (the engine only takes known ones), the token is checked at signing
    const r = await this.onchainReceive({ assetId: null, amount: Number(o.amount), durationSeconds: 86400, witness: true });
    const session = {
      offerId: o.offerId, assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats),
      buyerInvoice: r.invoice, buyerSeal: this.lib.WasmWallet.witnessSealScript(r.invoice),
      buyerOutpoint: coin.outpoint, buyerInputSats: coin.sats, buyerChangeScript: await this.ownScript(), feeSats: String(fee),
    };
    store.set(o.offerId, { ...session, recipientId: r.recipientId, at: Date.now() });
    return session;
  }

  /** Seller, step 2: build the swap transaction with the RGB transfer. Returns { psbt, sellerOutpoint, consignment }. */
  async prepareSale({ offerId, network, session, offer }, store) {
    this.requireSwaps(); this.checkNet(network);
    const o = readOffer(offer, offerId);
    try { await this.wallet.sync(this.requireOnline()); } catch { /* checked with the last known state */ }
    await this.requireInSync(o.assetId);
    if (o.state && o.state !== 'MATCHED') throw new Error(`The offer is ${o.state.toLowerCase()}.`);
    const s = session || {};
    if (changedTerms(o, s)) throw new Error('The buyer prepared different terms.');
    const inv = new this.lib.WasmInvoice(String(s.buyerInvoice || ''));
    let d; try { d = plain(inv.invoiceData()); } finally { inv.free(); }
    if (String(d.network).toLowerCase() !== this.net.toLowerCase()) throw new Error('The buyer\'s invoice is for another network.');
    if (d.assignment?.Fungible != null && String(d.assignment.Fungible) !== String(o.amount)) throw new Error('The buyer\'s invoice asks for another amount.');
    const seal = this.lib.WasmWallet.witnessSealScript(s.buyerInvoice);
    if (seal !== s.buyerSeal) throw new Error('The buyer\'s seal does not match its invoice.');
    const buyerOutpoint = outpointOf(s.buyerOutpoint);
    if (!buyerOutpoint) throw new Error('The buyer\'s bitcoin input is not an output.');
    // asked again for the same buyer (a retry, a double click): the same transaction, never a second one
    const prev = store.get(o.offerId);
    if (prev?.psbt && prev.buyerOutpoint === buyerOutpoint && !changedTerms(prev, o)) return { psbt: prev.psbt, sellerOutpoint: prev.sellerOutpoint, consignment: prev.consignment };
    const online = this.requireOnline();
    await this.wallet.sync(online);
    if ((await this.ownOutpoints()).has(buyerOutpoint)) throw new Error('The buyer\'s input is one of this wallet\'s own.');
    const mine = freeSellerCoinFor(plain(this.wallet.listUnspents(false)) || [], o.assetId, o.amount, this.reserved);
    if (!mine) throw new Error('No settled RGB output of this wallet holds that much of the token. Wait for incoming transfers to settle.');
    const [si, bi] = await Promise.all([this.outpointInfo(mine.outpoint), this.outpointInfo(buyerOutpoint)]);
    const fee = BigInt(s.feeSats), change = BigInt(bi.sats) - o.priceSats - fee;
    if (change < 0n) throw new Error('The buyer\'s bitcoin does not cover the price and the fee.');
    if (BigInt(fee) > 2_000_000n) throw new Error('The network fee is unreasonably high.');
    const payout = payoutFor(o.priceSats, si.sats);
    const unsigned = this.lib.WasmWallet.newSwapPsbt(
      [{ outpoint: mine.outpoint, sats: si.sats, script: si.script, tx: si.tx }, { outpoint: buyerOutpoint, sats: bi.sats, script: bi.script, tx: bi.tx }],
      [{ script: seal, sats: SEAL_SATS }, { script: await this.payoutScript(), sats: Number(payout) }, { script: String(s.buyerChangeScript), sats: Number(change) }],
    );
    const endpoints = (d.transportEndpoints || []).length ? d.transportEndpoints : [this.transport];
    const psbt = this.engineV1
      ? await this.wallet.colorSwap(online, unsigned, o.assetId, BigInt(o.amount), String(s.buyerInvoice), SEAL_OUTPUT, BigInt(SEAL_SATS), 1, this.transport, null)
      : await this.wallet.colorSwap(online, unsigned, o.assetId, o.amount, String(d.recipientId), SEAL_OUTPUT, BigInt(SEAL_SATS), endpoints, 1);
    await this.save();
    const txid = this.lib.WasmWallet.psbtTxid(psbt);
    const consignment = b64(this.wallet.pendingConsignment(txid, o.assetId));
    store.set(o.offerId, { assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats), txid, sellerOutpoint: mine.outpoint, buyerOutpoint, psbt, consignment, at: Date.now() });
    return { psbt, sellerOutpoint: mine.outpoint, consignment };
  }

  /** Buyer, step 3: check the seller's transfer and every output, then sign this wallet's input. */
  async signBuy({ offerId, psbt, consignment, offer }, store) {
    this.requireSwaps();
    const s = store.get(String(offerId));
    if (!s) throw new Error('This wallet did not prepare that purchase.');
    const o = readOffer(offer, offerId);
    if (changedTerms(s, o)) throw new Error('The offer changed after you prepared it.');
    const inputs = this.lib.WasmWallet.psbtOutpoints(String(psbt)).map(outpointOf);
    if (inputs.length !== 2 || inputs[1] !== s.buyerOutpoint) throw new Error('The transaction does not spend the bitcoin you prepared.');
    const sellerOutpoint = inputs[0];
    await this.wallet.sync(this.requireOnline());
    if ((await this.ownOutpoints()).has(sellerOutpoint)) throw new Error('The seller\'s input is one of this wallet\'s own.');
    const txid = this.lib.WasmWallet.psbtTxid(String(psbt));
    let v;
    try { v = plain(this.lib.inspectSwapConsignment(unb64(consignment), txid, this.net, SEAL_OUTPUT)); } catch (e) { throw new Error(`The seller's token transfer does not check out: ${e?.message || e}`); }
    if (!v?.valid) throw new Error(`The seller's token transfer does not check out: ${v?.details || v?.error || 'invalid'}`);
    const { contractId, sealAmount } = inspected(v);
    if (contractId !== s.assetId) throw new Error('The transfer is for another token than the offer.');
    if (sealAmount == null || BigInt(String(sealAmount)) !== BigInt(s.amount)) throw new Error(`The transfer gives you ${sealAmount ?? 'nothing'}, the offer says ${s.amount}.`);
    const si = await this.outpointInfo(sellerOutpoint);
    this.lib.WasmWallet.verifySwapPsbt(String(psbt), [sellerOutpoint, s.buyerOutpoint], buyerOutputs(s, si.sats), BigInt(s.feeSats));
    const signed = this.sign(String(psbt));
    store.del(String(offerId));
    await this.save();
    return { offerId: String(offerId), psbt: signed, assetId: s.assetId, amount: s.amount, priceSats: s.priceSats };
  }

  /** Seller, step 4: sign this wallet's input, broadcast, post the transfer to the buyer. Returns { txid }. */
  async completeSale({ offerId, psbt, offer }, store) {
    this.requireSwaps();
    if (typeof psbt !== 'string' || !psbt) throw new Error('The signed transaction is missing.');
    const sale = store.get(String(offerId));
    if (sale?.sent) return { txid: sale.sent }; // already broadcast (a retry)
    const txid = this.lib.WasmWallet.psbtTxid(psbt);
    const own = await this.ownOutpoints();
    const ownSpent = this.lib.WasmWallet.psbtOutpoints(psbt).map(outpointOf).filter((x) => own.has(x));
    const why = completionBlocker({ sale, offer: readOffer(offer, offerId), txid, ownSpent });
    if (why) throw new Error(why);
    const r = plain(await this.wallet.sendEnd(this.requireOnline(), this.sign(psbt), true));
    store.set(String(offerId), { ...sale, psbt: undefined, consignment: undefined, sent: String(r?.txid || txid), at: Date.now() });
    await this.save();
    return { txid: String(r?.txid || txid) };
  }

  // ---- Wallet-to-wallet swaps in UniSat's P2P flow (2.31): MASKED trades with UniSat wallets on P2P markets ----
  // Seven steps, both sides online in turn: the buyer drafts the transaction and gives a blinded invoice; the seller
  // colours it, signs its input and posts the token transfer to the buyer's transfer server (no transaction yet); the
  // buyer checks the transfer (held, not accepted) and signs its bitcoin; the seller completes the transaction,
  // registers it with its transfer server and commits to the exact PSBT the buyer signed (Ed25519, the transfer's
  // key); the buyer checks that commitment and accepts, which releases the transaction; either side broadcasts.
  // PSBTs cross as hex (what UniSat uses); the engine takes base64.
  get canP2p() { return this.canSwap && typeof this.wallet.colorP2pSwap === 'function' && typeof this.wallet.setSwapHolds === 'function'; }
  requireP2p() { if (!this.canP2p) throw new Error('This MASKED build can\'t trade with other wallets yet. Update MASKED.'); }
  /** Receives of P2P buys that wait for the seller's commitment before they're accepted (set on every open). */
  p2pHolds(ids) { if (typeof this.wallet?.setSwapHolds === 'function') this.wallet.setSwapHolds([...new Set((ids || []).map(String))]); }
  p2pHoldsFrom(store) {
    let ids = [];
    try { ids = Object.values(store?.all?.() || {}).filter((e) => e?.role === 'buyer' && e.recipientId && !e.done).map((e) => String(e.recipientId)); } catch { ids = []; }
    this.p2pHolds(ids);
  }
  netCodec() { return btc.Address(this.net === 'Mainnet' ? btc.NETWORK : btc.TEST_NETWORK); }
  scriptOfAddress(a) { try { return hex.encode(btc.OutScript.encode(this.netCodec().decode(String(a)))); } catch { throw new Error('The other side\'s address is not a valid address on this network.'); } }
  addressOfScript(h) { return this.netCodec().encode(btc.OutScript.decode(hex.decode(String(h)))); }

  /**
   * Seller, listing: an RGB output to sell from (UniSat's buyers draft the transaction from it). It holds only this
   * token and nothing pending; exactly `amount` unless `partial` (then the rest comes back to the same script).
   * Returns the output, its script and sats, what it holds, and the address the price is paid to.
   */
  async p2pListable({ assetId, amount, partial = false }) {
    this.requireP2p();
    const online = this.requireOnline();
    try { await this.wallet.sync(online); } catch { /* the last known outputs */ }
    await this.requireInSync(assetId);
    const unspents = plain(this.wallet.listUnspents(false)) || [];
    let coin = exactCoinFor(unspents, assetId, amount, this.reserved);
    if (!coin && partial) {
      const want = BigInt(amount);
      const only = unspents.filter((u) => {
        if (!u.utxo?.colorable || u.utxo.exists === false) return false;
        const o = u.utxo.outpoint, op = `${String(o.txid).toLowerCase()}:${o.vout}`;
        const all = u.rgbAllocations || [];
        return !this.reserved.has(op) && all.length && all.every((a) => a.assetId === assetId && a.settled && a.assignment?.Fungible != null);
      }).map((u) => ({ u, held: (u.rgbAllocations || []).reduce((t, a) => t + BigInt(a.assignment.Fungible), 0n) })).filter((x) => x.held >= want)
        .sort((a, b) => (a.held < b.held ? -1 : a.held > b.held ? 1 : 0))[0];
      if (only) { const o = only.u.utxo.outpoint; coin = { outpoint: `${String(o.txid).toLowerCase()}:${o.vout}`, sats: String(only.u.utxo.btcAmount), held: String(only.held) }; }
    }
    if (!coin) throw new Error(partial
      ? `No settled RGB output holds ${amount} of this token on its own. Wait for transfers to settle, or list an amount one output holds.`
      : `To sell to other wallets, one RGB output must hold exactly ${amount} of this token and nothing else. List the amount one output holds, or turn on partial buys.`);
    const info = await this.outpointInfo(coin.outpoint);
    const payout = await this.payoutScript();
    const [sealTxid, vout] = coin.outpoint.split(':');
    return { sealTxid, sealVout: Number(vout), sealSatoshis: info.sats, sealScriptPubKey: info.script, sealAmount: String(coin.held ?? amount), sellerAddress: this.addressOfScript(payout) };
  }

  /** Buyer, step 1: a blinded invoice for the tokens and the draft transaction (the seller's output first). */
  async p2pBuyPrepare({ tradeId, assetId, amount, priceSats, seller, partial = false, sealAmount = null, feeRate = 1 }, store) {
    this.requireP2p();
    const id = String(tradeId), o = { amount: BigInt(String(amount)), price: BigInt(String(priceSats)) };
    const prev = store.get(id);
    if (prev?.draftPsbtHex && prev.role === 'buyer') return { invoice: prev.invoice, recipientId: prev.recipientId, draftPsbtHex: prev.draftPsbtHex };
    const sealOp = outpointOf(`${seller?.sealTxid}:${seller?.sealVout}`);
    if (!sealOp || !/^[0-9a-f]{4,200}$/i.test(String(seller?.sealScriptPubKey || '')) || !(Number(seller?.sealSatoshis) > 0)) throw new Error('The listing is missing the seller\'s RGB output.');
    if ((await this.ownOutpoints()).has(sealOp)) throw new Error('That listing is yours.');
    const sellerScript = this.scriptOfAddress(seller.address);
    const change = partial && sealAmount != null && BigInt(String(sealAmount)) > o.amount ? 600 : 0;
    const r = await this.onchainReceive({ assetId: null, amount: Number(o.amount), durationSeconds: 86400, witness: false });
    // held from now on: accepted only once the seller has committed to the transaction this wallet signs
    store.set(id, { role: 'buyer', assetId: String(assetId), amount: String(o.amount), priceSats: String(o.price), recipientId: r.recipientId, batchTransferIdx: r.batchTransferIdx, invoice: r.invoice, at: Date.now() });
    this.p2pHoldsFrom(store);
    const back = await this.ownScript();
    const outs = [OPRET_SCRIPT, sellerScript, ...(change ? [String(seller.sealScriptPubKey)] : []), back];
    const { all, confirmed } = await this.btcCoins();
    const pool = [...confirmed, ...all.filter((c) => !confirmed.some((x) => String(outpointOf(x.outpoint)) === String(outpointOf(c.outpoint))))]
      .filter((c) => !c.is_spent).map((c) => ({ outpoint: String(outpointOf(c.outpoint)), sats: BigInt(String(c.txout?.value ?? 0)) })).filter((c) => c.outpoint !== 'null');
    const rate = Math.max(1, Number(feeRate) || 1);
    // UniSat's layout pays the seller's output's own sats to no one: they go to the network fee, so the buyer's coins
    // only cover what's left of it
    const sealSats = BigInt(Number(seller.sealSatoshis));
    const pick = []; let got = 0n, fee = 0n, fromBuyer = 0n;
    for (const c of pool) {
      pick.push(c); got += c.sats;
      fee = BigInt(Math.max(500, Math.ceil(rate * txVbytes([String(seller.sealScriptPubKey), ...pick.map(() => P2TR_SCRIPT)], outs))));
      fromBuyer = fee > sealSats ? fee - sealSats : 0n;
      if (got >= o.price + BigInt(change) + fromBuyer + 546n) break;
    }
    const left = got - o.price - BigInt(change) - fromBuyer;
    fee = sealSats + got - o.price - BigInt(change) - left; // what the transaction leaves to the network
    if (left < 546n) {
      try { await this.wallet.failTransfers(this.requireOnline(), r.batchTransferIdx, false, true); } catch { /* it expires */ }
      store.del(id); this.p2pHoldsFrom(store);
      throw new Error(`Your RGB wallet needs about ${(o.price + BigInt(change) + fromBuyer + 546n).toLocaleString('en-US')} sats for this buy. Tap Add Bitcoin under RGB balance on Home.`);
    }
    const ins = [{ outpoint: sealOp, sats: Number(seller.sealSatoshis), script: String(seller.sealScriptPubKey) }];
    for (const c of pick) { const i = await this.outpointInfo(c.outpoint); ins.push({ outpoint: c.outpoint, sats: i.sats, script: i.script }); }
    const outputs = [{ script: sellerScript, sats: Number(o.price) }, ...(change ? [{ script: String(seller.sealScriptPubKey), sats: change }] : []), { script: back, sats: Number(left) }];
    const draft = this.lib.WasmWallet.newSwapPsbt(ins, outputs);
    const draftPsbtHex = hex.encode(base64.decode(draft));
    store.set(id, { ...store.get(id), draftPsbtHex, inputs: ins.map((x) => x.outpoint), outputs, changeAt: change ? 1 : -1, feeSats: String(fee), at: Date.now() });
    await this.save();
    return { invoice: r.invoice, recipientId: r.recipientId, draftPsbtHex };
  }

  /** Seller, step 2: colour the buyer's draft, sign this wallet's input, post the token transfer to the buyer. */
  async p2pSaleSign({ tradeId, assetId, amount, priceSats, invoice, draftPsbtHex }, store) {
    this.requireP2p();
    const id = String(tradeId);
    const prev = store.get(id);
    if (prev?.role === 'seller' && prev.makerSignedPsbtHex) return { transferId: prev.transferId, makerSignedPsbtHex: prev.makerSignedPsbtHex, coloredPsbtHex: prev.coloredPsbtHex, txid: prev.txid };
    const online = this.requireOnline();
    await this.wallet.sync(online);
    await this.requireInSync(assetId);
    const inv = new this.lib.WasmInvoice(String(invoice || ''));
    let d; try { d = plain(inv.invoiceData()); } finally { inv.free(); }
    if (String(d.network).toLowerCase() !== this.net.toLowerCase()) throw new Error('The buyer\'s invoice is for another network.');
    if (d.assignment?.Fungible != null && String(d.assignment.Fungible) !== String(amount)) throw new Error('The buyer\'s invoice asks for another amount.');
    if (!/utxob:/.test(String(d.recipientId || ''))) throw new Error('The buyer\'s invoice must be a blinded one.');
    const draft = base64.encode(hex.decode(String(draftPsbtHex || '')));
    const ins = this.lib.WasmWallet.psbtOutpoints(draft).map(outpointOf);
    const own = await this.ownOutpoints();
    const mine = ins[0];
    if (!mine || !own.has(mine)) throw new Error('The draft does not spend your RGB output first.');
    if (ins.slice(1).some((x) => own.has(x))) throw new Error('The draft spends more of your outputs than the one you sell.');
    if (this.reserved.has(mine)) throw new Error('That output is promised to an Instant listing.');
    const tx = btc.Transaction.fromPSBT(base64.decode(draft), { allowUnknownOutputs: true });
    const out = (i) => tx.getOutput(i);
    const payout = await this.payoutScript();
    if (tx.outputsLength < 2 || hex.encode(out(1).script) !== payout || out(1).amount < BigInt(String(priceSats))) throw new Error('The draft does not pay you the price.');
    // the rest of the tokens (a partial buy): back to output 2, paid to the script of the output sold
    const si = await this.outpointInfo(mine);
    const changeVout = tx.outputsLength >= 3 && hex.encode(out(2).script) === String(si.script) ? 2 : null;
    const unspents = plain(this.wallet.listUnspents(false)) || [];
    const u = unspents.find((x) => `${String(x.utxo?.outpoint?.txid).toLowerCase()}:${x.utxo?.outpoint?.vout}` === mine);
    const all = u?.rgbAllocations || [];
    if (!all.length || all.some((a) => a.assetId !== assetId || !a.settled || a.assignment?.Fungible == null)) throw new Error('That RGB output also holds other tokens or pending transfers.');
    const held = all.reduce((t, a) => t + BigInt(a.assignment.Fungible), 0n);
    if (held < BigInt(String(amount)) || (held > BigInt(String(amount)) && changeVout == null)) throw new Error('The draft has no output for the rest of your tokens.');
    const sale = plain(await this.wallet.colorP2pSwap(online, draft, String(assetId), BigInt(String(amount)), String(invoice), changeVout, 1, this.transport));
    await this.save();
    try { await this.wallet.publishP2pSwap(online, String(sale.txid)); } catch (e) {
      try { this.wallet.abandonColoring?.(String(sale.txid)); await this.save(); } catch { /* a reload drops it */ }
      throw new Error(`Couldn't send the token transfer to the buyer's transfer server: ${e?.message || e}`);
    }
    const signed = this.sign(String(sale.psbt));
    const rec = { role: 'seller', assetId: String(assetId), amount: String(amount), priceSats: String(priceSats), txid: String(sale.txid), transferId: String(sale.transferId), senderPubkey: String(sale.senderPubkey), coloredPsbt: String(sale.psbt), makerSigned: signed, coloredPsbtHex: hex.encode(base64.decode(String(sale.psbt))), makerSignedPsbtHex: hex.encode(base64.decode(signed)), sellerOutpoint: mine, at: Date.now() };
    store.set(id, rec);
    await this.save();
    return { transferId: rec.transferId, makerSignedPsbtHex: rec.makerSignedPsbtHex, coloredPsbtHex: rec.coloredPsbtHex, txid: rec.txid };
  }

  /** Buyer, step 3: check the seller's token transfer (held) and the transaction, then sign this wallet's bitcoin. */
  async p2pBuySign({ tradeId, coloredPsbtHex, txid }, store) {
    this.requireP2p();
    const id = String(tradeId), s = store.get(id);
    if (!s || s.role !== 'buyer') throw new Error('This wallet did not prepare that purchase.');
    if (s.buyerSignedPsbtHex) return { buyerSignedPsbt: s.buyerSignedPsbtHex, txid: s.txid };
    const psbt = base64.encode(hex.decode(String(coloredPsbtHex || '')));
    const t = this.lib.WasmWallet.psbtTxid(psbt);
    if (txid && String(txid) !== t) throw new Error('The seller\'s transaction doesn\'t match this trade.');
    this.p2pHoldsFrom(store);
    const online = this.requireOnline();
    let held = this.wallet.heldSwap(String(s.recipientId));
    for (let i = 0; !held && i < 3; i++) {
      try { await this.wallet.refresh(online, null, [], false); } catch { /* checked below */ }
      held = this.wallet.heldSwap(String(s.recipientId));
      if (!held && i < 2) await new Promise((ok) => setTimeout(ok, 4000));
    }
    await this.save();
    held = held && plain(held);
    if (!held) throw new Error('The seller\'s token transfer hasn\'t arrived yet. Try again in a minute.');
    if (String(held.txid) !== t) throw new Error('The seller\'s token transfer is for another transaction.');
    if (String(held.assetId) !== s.assetId) throw new Error('The transfer is for another token than the offer.');
    if (BigInt(String(held.amount)) !== BigInt(s.amount)) throw new Error(`The transfer gives you ${held.amount}, the offer says ${s.amount}.`);
    // the same inputs, outputs and fee as the draft (output 0 now carries the RGB commitment)
    // (the seller's change output may be paid to another script of the seller's)
    const outs = s.outputs.map((x, k) => ({ script: k === s.changeAt ? null : x.script, sats: x.sats }));
    this.lib.WasmWallet.verifySwapPsbt(psbt, s.inputs, outs, BigInt(s.feeSats));
    const signed = this.sign(psbt);
    const buyerSignedPsbtHex = hex.encode(base64.decode(signed));
    store.set(id, { ...s, txid: t, buyerSignedPsbtHex, psbtHash: this.lib.WasmWallet.p2pPsbtHash(buyerSignedPsbtHex), at: Date.now() });
    await this.save();
    return { buyerSignedPsbt: buyerSignedPsbtHex, txid: t };
  }

  /** Seller, step 4: complete the transaction with the buyer's signatures, register it, commit to the buyer's PSBT. */
  async p2pSaleCommit({ tradeId, buyerSignedPsbtHex }, store) {
    this.requireP2p();
    const id = String(tradeId), s = store.get(id);
    if (!s || s.role !== 'seller') throw new Error('This wallet did not prepare that sale.');
    if (s.commit) return s.commit;
    const buyer = base64.encode(hex.decode(String(buyerSignedPsbtHex || '')));
    if (this.lib.WasmWallet.psbtTxid(buyer) !== s.txid) throw new Error('The buyer signed a different transaction.');
    const online = this.requireOnline();
    if (!s.sent) {
      const full = this.lib.WasmWallet.p2pCompletePsbt(s.makerSigned, buyer);
      const r = plain(await this.wallet.sendEnd(online, full, true));
      store.set(id, { ...s, sent: true, batchTransferIdx: r?.batchTransferIdx ?? null, at: Date.now() });
      await this.save();
    }
    const c = plain(this.wallet.p2pCommit(s.txid, String(buyerSignedPsbtHex)));
    const commit = { commitment: String(c.signature), proxyTransferId: String(c.transferId), senderPublicKey: String(c.senderPubkey), txid: String(c.txid), buyerSignedPsbtHash: String(c.psbtHash) };
    store.set(id, { ...store.get(id), commit, at: Date.now() });
    return commit;
  }

  /** Buyer, step 5: check the seller's commitment, accept the transfer (the transaction is then released and sent). */
  async p2pBuyAccept({ tradeId, commitment }, store) {
    this.requireP2p();
    const id = String(tradeId), s = store.get(id);
    if (!s || s.role !== 'buyer' || !s.psbtHash) throw new Error('Sign the purchase first.');
    if (s.accepted) return { status: 'accepted', txid: s.txid };
    this.p2pHoldsFrom(store);
    if (!this.wallet.heldSwap(String(s.recipientId))) { try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* checked below */ } }
    // throws unless the seller signed exactly the held transaction and the PSBT this wallet signed
    this.wallet.releaseSwapHold(String(s.recipientId), String(commitment || ''), s.psbtHash);
    // checked: no longer held, so the refresh accepts it (now, or on the next one) and sends the released transaction
    store.set(id, { ...s, accepted: true, done: true, at: Date.now() });
    this.p2pHoldsFrom(store);
    try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* accepted on the next refresh */ }
    await this.save();
    return { status: 'accepted', txid: s.txid };
  }

  /** Seller, last step: the buyer accepted, the transaction goes out (this wallet's refresh sends it). Returns { txid }. */
  async p2pSaleFinish({ tradeId }, store) {
    this.requireP2p();
    const id = String(tradeId), s = store.get(id);
    if (!s || s.role !== 'seller' || !s.sent) throw new Error('This sale isn\'t ready to finish.');
    const online = this.requireOnline();
    for (let i = 0; i < 4; i++) {
      try { await this.wallet.refresh(online, s.assetId, [], false); } catch { /* again */ }
      const t = (plain(this.engineTransfers(s.assetId)) || []).find((x) => String(x?.txid || '') === s.txid);
      const st = String(t?.status || '');
      if (st === 'Failed') throw new Error('The buyer didn\'t accept in time: the sale was cancelled. Nothing was sent.');
      if (st && !['WaitingCounterparty', 'Initiated'].includes(st)) { store.set(id, { ...s, done: true, at: Date.now() }); await this.save(); return { txid: s.txid }; }
      if (i < 3) await new Promise((ok) => setTimeout(ok, 5000));
    }
    await this.save();
    throw new Error('Waiting for the buyer to accept. Try again in a minute.');
  }

  /** Leave a P2P trade before it's accepted: the coloured sale or the purchase's invoice is dropped. */
  async p2pCancel({ tradeId }, store) {
    this.requireP2p();
    const id = String(tradeId), s = store.get(id);
    if (!s) return { cancelled: false };
    if (s.accepted) throw new Error('This purchase is already accepted.');
    const online = this.requireOnline();
    if (s.role === 'seller') {
      if (s.sent && s.batchTransferIdx != null) { try { await this.wallet.failTransfers(online, s.batchTransferIdx, false, false); } catch { /* it expires */ } }
      else { try { this.wallet.abandonColoring?.(s.txid); } catch { /* a reload drops it */ } }
    } else if (s.batchTransferIdx != null) {
      try { await this.wallet.failTransfers(online, s.batchTransferIdx, false, true); } catch { /* it expires */ }
    }
    store.del(id);
    this.p2pHoldsFrom(store);
    await this.save();
    return { cancelled: true };
  }

  // ---- Instant listings: pre-signed once, bought with the seller offline (engine: presign_sale) ----
  // Seller: the tokens go to their own output first if needed (one transaction), then MASKED signs that output with
  // SIGHASH_SINGLE|ANYONECANPAY: valid only with output 0 paying the seller its price. The output stays reserved in
  // the engine (never used for anything else) until it's sold or the listing is cancelled (which moves it).
  get canPresign() { return typeof this.wallet.presignSale === 'function' && typeof this.lib.WasmWallet?.presignedBuyPsbt === 'function'; }
  requirePresign() { if (!this.canPresign) throw new Error('This MASKED build can\'t make Instant listings yet. Update MASKED.'); }
  /** The engine can spend and list outputs of this wallet's own unconfirmed moves (all lots signed at once). */
  /** Every lot of a listing in lots in one transaction (2.30.2 engine: `setSwapLots`). */
  get canSplitOnce() { return this.canChainLots && typeof this.wallet.setSwapLots === 'function' && /** @type {any} */ (this).splitOnceOff !== true; }
  get canChainLots() { return this.canPresign && typeof this.wallet.setOwnUnconfirmed === 'function' && typeof this.wallet.setSwapChangeVout === 'function' && /** @type {any} */ (this).lotsChain !== false; }
  /**
   * Tell the engine which unconfirmed transactions are this wallet's own moves (listing and lot moves in `store`, plus
   * `extra`): their outputs can be moved, listed or cancelled before they confirm. The engine checks each is a
   * transaction it has, funded by an output of its own.
   */
  syncOwnUnconfirmed(store, extra = []) {
    if (typeof this.wallet?.setOwnUnconfirmed !== 'function') return;
    let ids = [];
    try { ids = Object.values(store?.all?.() || {}).filter((e) => e?.role === 'seller' && e.moveTxid).map((e) => String(e.moveTxid).toLowerCase()); } catch { ids = []; }
    this.ownMoves = [...new Set([...ids, ...(this.ownMoves || []), ...extra.map((t) => String(t).toLowerCase())])].slice(-200);
    try { this.wallet.setOwnUnconfirmed(this.ownMoves); } catch { /* an older engine: moves wait for their block */ }
  }
  /**
   * The RGB outputs as the listing code picks from them: with an engine that moves and lists outputs of this wallet's
   * own unconfirmed moves, the tokens on those outputs count as free too (the rest of the tokens after a lot's move,
   * say). Before, they only counted after the move's block ("None of this token is settled and free").
   */
  listable(unspents) {
    const own = new Set(this.canChainLots ? this.ownMoves || [] : []);
    if (!own.size) return unspents;
    return (unspents || []).map((u) => (own.has(String(u.utxo?.outpoint?.txid).toLowerCase())
      ? { ...u, utxo: { ...u.utxo, exists: true }, rgbAllocations: (u.rgbAllocations || []).map((a) => ({ ...a, settled: true })) }
      : u));
  }
  /** @type {Set<string>} */
  get reserved() { return this._reserved || new Set(); }
  /** The outputs promised to Instant listings; the engine never spends, receives on or adds change to them. */
  reserve(list) {
    this._reserved = new Set((list || []).map(String));
    if (typeof this.wallet?.setReservedOutpoints === 'function') this.wallet.setReservedOutpoints([...this._reserved]);
  }
  async esplora(path, init) {
    const base = this.indexer || this.indexers()[0];
    const r = await fetch(`${base}${path}`, init);
    if (!r.ok) throw new Error(`Block server: ${(await r.text().catch(() => '')).slice(0, 160) || r.status}`);
    return r;
  }
  /**
   * Whether an output is spent ({ spent, txid }), from the block server. A spent output stays spent, so that answer is
   * kept (10 minutes, across MASKED's windows). "Not spent" is reused only when the caller allows it (`maxAgeMs`):
   * every refresh asked about each open listing, again in each approval window (hundreds of requests per tap).
   * @param {string} txid @param {number|string} vout @param {number} [maxAgeMs] how old a "not spent" may be
   */
  async outspend(txid, vout, maxAgeMs = 0) {
    const key = `${String(txid).toLowerCase()}:${vout}`, now = Date.now();
    const kept = readSpends()[key];
    if (kept && (kept.spent ? now - kept.at < 600_000 : maxAgeMs > 0 && now - kept.at < maxAgeMs)) return kept;
    const sp = await (await this.esplora(`/tx/${txid}/outspend/${vout}`)).json();
    keepSpend(key, { spent: !!sp?.spent, txid: sp?.txid ? String(sp.txid) : '', at: now });
    return sp;
  }
  /** Transactions this wallet made itself: its transfers (sends, receives, listing and lot moves), plus `extra`. */
  ownTxids(extra = []) {
    const own = new Set((extra || []).filter(Boolean).map((t) => String(t).toLowerCase()));
    try {
      const r = plain(this.wallet.listAssets([]) || {});
      for (const a of [...(r.nia || []), ...(r.ifa || []), ...(r.bfa || []), ...(r.uda || [])]) for (const t of plain(this.engineTransfers(a.assetId)) || []) if (t?.txid) own.add(String(t.txid).toLowerCase());
    } catch { /* no list: every spend counts as another copy's */ }
    return own;
  }
  /**
   * Before tokens move (a listing, lots, a send): is this wallet up to date for them? Every output it counts as
   * holding the token is checked on the block server. One spent there by a transaction this wallet didn't make means
   * it is behind the chain (another copy of the wallet moved it): it refreshes once and checks again; still behind, it
   * stops with what it found, before anything is signed.
   * One spent by this wallet's own transaction (the previous lot's move, say) is only its own move waiting for its
   * block: the engine still counts the output until then. `allowOwn` (MASKED picks the outputs itself: listings and
   * lots) goes ahead without those outputs; otherwise (the engine picks) it waits for that block. Before, both were
   * "behind the chain", which stopped the second lot of a split after the first lot's move.
   * @param {string} assetId @param {(t: string) => void} [onStep] @param {{ allowOwn?: boolean, own?: string[] }} [o]
   * @returns {Promise<Set<string>>} the outputs this wallet's own unconfirmed moves spent (never to be used)
   */
  async requireInSync(assetId, onStep = (_t) => {}, { allowOwn = false, own: extra = [] } = {}) {
    if (typeof this.wallet?.listUnspents !== 'function') return new Set(); // an engine without the list (nothing to check)
    const opOf = (u) => `${String(u.utxo?.outpoint?.txid).toLowerCase()}:${u.utxo?.outpoint?.vout}`;
    const spentOnChain = async () => {
      const held = (plain(this.wallet.listUnspents(false)) || []).filter((u) => u.utxo?.exists !== false && (u.rgbAllocations || []).some((a) => a.assetId === assetId && a.settled));
      const own = this.ownTxids(extra), gone = [], mine = new Set();
      /** @type {Record<string, string>} */ const spentBy = {};
      // asked 8 at a time (one after another, a wallet with 30 token outputs waited for 30 answers before a listing)
      const list = held.slice(0, 40), answers = new Array(list.length);
      let next = 0;
      const worker = async () => {
        while (next < list.length) {
          const k = next++, [txid, vout] = opOf(list[k]).split(':');
          try { answers[k] = await this.outspend(txid, vout); } catch { answers[k] = null; /* the block server didn't answer: not counted */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, list.length) }, worker));
      list.forEach((u, k) => {
        const sp = answers[k];
        if (sp?.spent) { if (sp.txid && own.has(String(sp.txid).toLowerCase())) mine.add(opOf(u)); else { gone.push(opOf(u)); spentBy[opOf(u)] = String(sp.txid || ''); } }
      });
      return { gone, mine, spentBy };
    };
    onStep('Checking this wallet is up to date with the chain…');
    let r = await spentOnChain();
    if (r.gone.length || r.mine.size) {
      onStep('Catching up with the chain…');
      try { await this.wallet.sync(this.requireOnline()); await this.wallet.refresh(this.requireOnline(), null, [], false); await this.save(); } catch { /* checked again below */ }
      r = await spentOnChain();
    }
    const { gone, mine, spentBy } = r;
    if (gone.length) throw new Error(`This RGB wallet is behind the chain for this token: it still counts ${gone.length === 1 ? 'an output' : `${gone.length} outputs`} the network shows as already spent (${gone.slice(0, 2).map((o) => `${o.slice(0, 10)}…:${o.split(':')[1]}${spentBy[o] ? ` by ${spentBy[o].slice(0, 10)}…` : ''}`).join(', ')}). Nothing was sent. Open MASKED → RGB, tap Refresh and wait a minute, then try again. Still there: Settings → RGB → Check RGB against the chain.`);
    if (mine.size && !allowOwn) throw Object.assign(new Error('Your last move of this token is still waiting for its block. Try again after it confirms (about 10 minutes). Nothing was sent.'), { code: 'OWN_MOVE_PENDING' });
    return mine;
  }
  /**
   * Repair from the chain: every output this wallet counts as holding tokens, checked on the block server. Returns
   * the ones already spent there ({ outpoint, assets: [{ assetId, amount }] }); with `fix`, marks them spent so the
   * balance only counts tokens this copy can really move (the ones moved by another copy of this wallet stay with it).
   */
  async repairFromChain({ fix = false } = {}) {
    if (typeof this.wallet?.listUnspents !== 'function') return [];
    await this.wallet.sync(this.requireOnline());
    try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* checked below */ }
    const held = (plain(this.wallet.listUnspents(false)) || []).filter((u) => u.utxo?.exists !== false && (u.rgbAllocations || []).some((a) => a.settled));
    // transactions this wallet made itself (its transfers, its listing and lot moves): an output one of them spends is
    // this wallet's own doing, already in its records once the engine catches up, never "another copy"
    const own = this.ownTxids();
    const gone = [];
    for (const u of held.slice(0, 100)) {
      const op = `${String(u.utxo.outpoint.txid).toLowerCase()}:${u.utxo.outpoint.vout}`;
      let sp = null;
      try { sp = await this.outspend(u.utxo.outpoint.txid, u.utxo.outpoint.vout); } catch { continue; }
      if (!sp?.spent || (sp.txid && own.has(String(sp.txid).toLowerCase()))) continue;
      gone.push({ outpoint: op, assets: (u.rgbAllocations || []).filter((a) => a.settled).map((a) => ({ assetId: a.assetId, amount: String(a.assignment?.Fungible ?? a.amount ?? 0) })) });
    }
    if (fix && gone.length) {
      if (typeof this.wallet.markOutpointSpent !== 'function') throw new Error('This MASKED build can\'t repair RGB from the chain. Update MASKED.');
      for (const g of gone) this.wallet.markOutpointSpent(g.outpoint);
      this.reserve([...this.reserved].filter((x) => !gone.some((g) => g.outpoint === x)));
      await this.save();
    }
    return gone;
  }
  /** Move the tokens of a listing onto an output of their own (or a listed output back, when cancelling). */
  async instantMove(assetId, amount, from, feeRate, onStep = (_t) => {}, { feeFromInputs = true, lots = [] } = {}) {
    const online = this.requireOnline();
    const rate = Math.max(1, Number(feeRate) || 1);
    // `from`: one output holding the tokens, or several (tokens spread over outputs are joined in the same move)
    const froms = Array.isArray(from) ? from : [from];
    // An engine that keeps the rest of the tokens on this move's own output (setSwapChangeVout): that output is a small
    // RGB output (KEEP sats), and the rest of the bitcoin goes back to the RGB balance, where fees are paid from. All
    // the change on the RGB output instead (2.29.25 v3) left the RGB balance empty after a move ("needs about 1,131
    // sats in bitcoin for the network fee" with 50,000 on an RGB output).
    const split = typeof this.wallet.setSwapChangeVout === 'function';
    const KEEP = split ? BigInt(LiteWallet.MOVE_KEEP_SATS) : 0n;
    // `lots`: more lots in the same transaction (2.30.2, `setSwapLots`), one output each right after the seal
    const extra = (lots || []).map((a) => BigInt(a));
    const lotsSats = BigInt(INSTANT_SEAL_SATS) * BigInt(extra.length);
    const outsFor = (back) => [OPRET_SCRIPT, P2TR_SCRIPT, ...extra.map(() => P2TR_SCRIPT), P2TR_SCRIPT, ...(back ? [P2TR_SCRIPT] : [])];
    const feeFor = (n, back = split) => BigInt(Math.ceil(rate * txVbytes([...Array(froms.length).fill(P2TR_SCRIPT), ...Array(n).fill(P2TR_SCRIPT)], outsFor(back))));
    const perInput = feeFor(2) - feeFor(1);
    const sis = await Promise.all(froms.map((c) => this.outpointInfo(c.outpoint)));
    const have = sis.reduce((t, f) => t + BigInt(f.sats), 0n);
    // the token outputs' own sats pay the fee when they're enough (a chained lot move; an RGB output holding the
    // bitcoin of an earlier move): no other coin needed
    let pay = null;
    if (feeFromInputs && have >= feeFor(0, false) + BigInt(INSTANT_SEAL_SATS) + lotsSats + KEEP + (split ? 0n : 546n)) pay = { coins: [] };
    const need = feeFor(1) + BigInt(INSTANT_SEAL_SATS) + lotsSats + KEEP + 546n;
    const { all, confirmed } = pay ? { all: [], confirmed: [] } : await this.btcCoins();
    pay = pay || payCoinsFor(confirmed, all, need > have ? need - have : 1n, perInput);
    if (!pay) throw new Error(`Your RGB wallet needs about ${need.toLocaleString('en-US')} sats in bitcoin for the network fee. Tap Add Bitcoin under RGB balance on Home.`);
    const fis = await Promise.all(pay.coins.map((c) => this.outpointInfo(c.outpoint)));
    const infos = [...sis, ...fis];
    // an NFT moves to an invoice for any amount (a token amount doesn't apply to it)
    const r = await this.onchainReceive({ assetId, amount: (await this.isNftAsset(assetId)) ? 0 : Number(amount), durationSeconds: 86400, witness: true });
    // nothing went out: give the invoice up, so a retry doesn't leave one more waiting forever (96 of them on Signet)
    const dropInvoice = async () => {
      if (r?.batchTransferIdx == null) return;
      try { await this.wallet.failTransfers(this.requireOnline(), r.batchTransferIdx, false, true); } catch { /* it expires */ }
      await this.save().catch(() => {});
    };
    let stage = 'build'; // build → send (the engine has it, maybe out) → refused (the engine rolled back)
    try {
    const seal = this.lib.WasmWallet.witnessSealScript(r.invoice);
    // the real size, from the real scripts
    const own = await this.ownScript();
    const total = infos.reduce((t, f) => t + BigInt(f.sats), 0n);
    const lotOuts = extra.map(() => ({ script: own, sats: INSTANT_SEAL_SATS }));
    const lotScripts = extra.map(() => own);
    let outs;
    if (split) {
      // the RGB output for the rest of the tokens (KEEP sats), then the rest of the bitcoin back, if it's worth an output
      const back = total - BigInt(INSTANT_SEAL_SATS) - lotsSats - KEEP - BigInt(Math.ceil(rate * txVbytes(infos.map((f) => f.script), [OPRET_SCRIPT, seal, ...lotScripts, own, own])));
      const alone = total - BigInt(INSTANT_SEAL_SATS) - lotsSats - BigInt(Math.ceil(rate * txVbytes(infos.map((f) => f.script), [OPRET_SCRIPT, seal, ...lotScripts, own])));
      if (back >= 546n) outs = [{ script: seal, sats: INSTANT_SEAL_SATS }, ...lotOuts, { script: own, sats: Number(KEEP) }, { script: own, sats: Number(back) }];
      else if (alone >= KEEP) outs = [{ script: seal, sats: INSTANT_SEAL_SATS }, ...lotOuts, { script: own, sats: Number(alone) }];
      else throw new Error('Not enough bitcoin for the network fee.');
    } else {
      if (extra.length) throw new Error('This RGB engine makes lots one transaction at a time.');
      const change = total - BigInt(INSTANT_SEAL_SATS) - BigInt(Math.ceil(rate * txVbytes(infos.map((f) => f.script), [OPRET_SCRIPT, seal, own])));
      if (change < 546n) throw new Error('Not enough bitcoin for the network fee.');
      outs = [{ script: seal, sats: INSTANT_SEAL_SATS }, { script: own, sats: Number(change) }];
    }
    const unsigned = this.lib.WasmWallet.newSwapPsbt(
      [...froms.map((c, k) => ({ outpoint: c.outpoint, sats: sis[k].sats, script: sis[k].script, tx: sis[k].tx })), ...pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: fis[k].sats, script: fis[k].script, tx: fis[k].tx }))],
      outs,
    );
    // the rest of the tokens stay on this move's own change output (an engine that can): no free RGB output needed,
    // and the next lot of a chain moves from it at once
    if (typeof this.wallet.setSwapChangeVout === 'function') this.wallet.setSwapChangeVout(SEAL_OUTPUT + 1 + extra.length);
    // the other lots: outputs 2, 3, … of this same transaction (an engine that can: setSwapLots)
    if (extra.length) {
      if (typeof this.wallet.setSwapLots !== 'function') throw new Error('This RGB engine makes lots one transaction at a time.');
      this.wallet.setSwapLots(extra.map((a, k) => ({ vout: SEAL_OUTPUT + 1 + k, amount: Number(a) })));
    }
    const psbt = this.engineV1
      ? await this.wallet.colorSwap(online, unsigned, assetId, BigInt(amount), r.invoice, SEAL_OUTPUT, BigInt(INSTANT_SEAL_SATS), 1, this.transport, null)
      : await this.wallet.colorSwap(online, unsigned, assetId, BigInt(amount), r.recipientId, SEAL_OUTPUT, BigInt(INSTANT_SEAL_SATS), [this.transport], 1);
    const signed = this.sign(psbt);
    const txid = String(this.lib.WasmWallet.psbtTxid(psbt));
    let txHex = '';
    try { txHex = this.extractHex(signed); } catch { /* the engine broadcasts it; checked below when we have the hex */ }
    let sent = null, sendErr = null;
    stage = 'send';
    onStep(`Sending the transaction to ${hostOf(this.indexer)}…`);
    try { sent = plain(await this.wallet.sendEnd(online, signed, true)); } catch (e) { sendErr = e; }
    await this.save();
    const id = String(sent?.txid || txid);
    // The engine refused the transfer itself (not just the broadcast): it rolled its records back, so it would never
    // count tokens this transaction moves. Never broadcast it then: the tokens would land where the wallet can't see.
    if (sendErr && !/broadcast|esplora|fetch|network|timed? ?out|50[0-9]|429|too many|connection/i.test(String(sendErr?.message || sendErr))) { stage = 'refused'; throw sendErr; }
    // the engine's broadcast can fail quietly on a busy server: make sure a block server has it
    if (txHex) await this.ensureBroadcast(txHex, id);
    else if (sendErr) throw sendErr;
    this.spentNow([...froms.map((c) => c.outpoint), ...pay.coins.map((c) => c.outpoint)]);
    return { txid: id, txHex };
    } catch (err) {
      // given up before anything could go out: the invoice goes too (once sent, it stays: its transfer is on the way)
      if (stage !== 'send') await dropInvoice();
      if (typeof this.wallet?.setSwapLots === 'function') { try { this.wallet.setSwapLots(null); } catch { /* cleared by the next colouring */ } }
      try { if (err && typeof err === 'object') err.moveStage = stage; } catch { /* a frozen error */ }
      throw err;
    }
  }
  /** Wait until the block server in use has `txid` (at most `ms`). */
  /**
   * Wait (at most `ms`) until the engine can move `outpoint`, the change of this wallet's own move: the block server
   * in use has the transaction, a sync took it in, and the move's transfer waits only for confirmations (this wallet,
   * its own receiver, took the transfer in and acknowledged it: a refresh does that). Until then the engine refuses
   * it as "none of its inputs is an RGB output of this wallet" (seen on Signet: 1 of 10, then 1 of 5 lots listed).
   * Says what it waits for. @returns {Promise<boolean>}
   */
  async waitOwnOutput(online, outpoint, onStep = (_t) => {}, txHex = '', assetId = null, ms = /** @type {any} */ (this).ownOutputWaitMs ?? 60_000) {
    const want = String(outpoint).toLowerCase(), txid = want.split(':')[0];
    const end = Date.now() + ms;
    const chains = typeof this.wallet?.ownMovesChain === 'function';
    // listed by the engine, and seen on the block server by its last sync (`exists`): the engine moves an own move's
    // output only once it has that move's transaction
    const listed = () => (plain(this.wallet.listUnspents(false)) || []).some((u) => `${String(u.utxo?.outpoint?.txid).toLowerCase()}:${u.utxo?.outpoint?.vout}` === want && (!chains || u.utxo?.exists !== false));
    // an engine that moves from an own move's change before taking the move in (ownMovesChain) needs only the output
    const ready = () => {
      if (!assetId || chains) return true;
      let list = [];
      try { list = plain(this.engineTransfers(assetId)) || []; } catch { return true; }
      const mine = list.filter((t) => String(t?.txid || '').toLowerCase() === txid && t?.kind === 'Send');
      return !mine.length || mine.every((t) => ['WaitingConfirmations', 'Settled'].includes(String(t.status)));
    };
    let told = false, refreshedAt = 0, syncedAt = 0;
    // an engine that learns its own broadcasts (learnOwnOutputs) needs no block server at all: the move's
    // transaction is already in its graph
    if (typeof this.wallet?.learnOwnOutputs === 'function') {
      try { await this.wallet.learnOwnOutputs(); } catch { /* a sync below */ }
      if (listed() && ready()) return true;
    }
    while (Date.now() < end) {
      // make sure the server the engine syncs with has it (the broadcast may have gone to another one)
      if (txHex && !(await this.knowsTx(txid))) await this.ensureBroadcast(txHex, txid).catch(() => {});
      // a refresh asks the transfer server about every transfer still waiting (dozens of requests): only an engine
      // that needs this wallet to take the move in first gets one, at most every 15 s. A chaining engine never does.
      if (!chains && Date.now() - refreshedAt > Math.min(15_000, ms / 4)) { refreshedAt = Date.now(); try { await this.wallet.refresh(online, null, [], true); } catch { /* again */ } }
      // a sync asks the block server about every address this wallet used (hundreds of requests): at most every 10 s
      if (Date.now() - syncedAt > Math.min(10_000, ms / 4)) { syncedAt = Date.now(); try { await this.wallet.sync(online); } catch { /* again */ } }
      if (typeof this.wallet?.learnOwnOutputs === 'function') { try { await this.wallet.learnOwnOutputs(); } catch { /* next */ } }
      if (listed() && ready()) return true;
      if (!told) { onStep('Waiting for the move to reach your wallet before the next lot…'); told = true; }
      await new Promise((r) => setTimeout(r, Math.min(2000, Math.max(10, ms / 20))));
    }
    return false;
  }
  async waitKnown(txid, ms = 15_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await this.knowsTx(txid)) return true;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }
  /**
   * Does a block server know this transaction (in the mempool or in a block)? Asks for the transaction itself:
   * electrs answers /status with {"confirmed":false} even for a transaction it has never seen.
   */
  /** The block server in use answers that it doesn't have this transaction at all (404): not in a block, not in its mempool. */
  async txMissing(txid) {
    try {
      const r = await fetch(`${this.indexer || this.indexers()[0]}/tx/${txid}`);
      if (r.ok) return false;
      return r.status === 404 || (r.status === 400 && /not found/i.test(await r.text().catch(() => '')));
    } catch { return false; }
  }
  async knowsTx(txid) {
    try {
      const r = await fetch(`${this.indexer || this.indexers()[0]}/tx/${txid}/hex`);
      return r.ok && /^[0-9a-f]{20,}$/i.test((await r.text()).trim());
    } catch { return false; }
  }
  /**
   * Broadcast `txHex` until a block server has it: the one in use first, then the others. Already known counts as done.
   * Throws when none accepts it, with the server's reason.
   */
  async ensureBroadcast(txHex, txid) {
    if (txid && await this.knowsTx(txid)) return true;
    const list = [...new Set([this.indexer, ...this.indexers()].filter(Boolean))];
    let why = '';
    for (const base of list) {
      try {
        const r = await fetch(`${base}/tx`, { method: 'POST', body: txHex });
        const text = await r.text().catch(() => '');
        if (r.ok || /already (in|known)|txn-already|in block chain|already have/i.test(text)) return true;
        why = text.slice(0, 200) || String(r.status);
        // the transaction itself is invalid: another server won't change that
        if (r.status === 400 && !/already/i.test(text)) break;
      } catch (e) { why = String(e?.message || e); }
    }
    throw new Error(`The transaction is signed but no block server accepted it: ${why}`);
  }

  /**
   * Broadcast to every block server at once (a purchase must reach the network, not just one server), then check that
   * one of them really has it. Throws "no block server accepted it" with the reason when the network refuses it.
   */
  async broadcastAll(txHex, txid) {
    const list = [...new Set([this.indexer, ...this.indexers()].filter(Boolean))];
    const tries = await Promise.all(list.map(async (base) => {
      try {
        const r = await fetch(`${base}/tx`, { method: 'POST', body: txHex });
        const text = (await r.text().catch(() => '')).trim();
        // Esplora answers a txid when it took the transaction
        if ((r.ok && /^[0-9a-f]{64}$/i.test(text)) || /already (in|known)|txn-already|in block chain|already have/i.test(text)) return { ok: true };
        return { ok: false, why: text.slice(0, 200) || String(r.status), refused: r.status === 400 };
      } catch (e) { return { ok: false, why: String(e?.message || e) }; }
    }));
    if (!tries.some((t) => t.ok)) {
      const refused = tries.find((t) => t.refused) || tries[0] || { why: 'no block server' };
      throw new Error(`The transaction is signed but no block server accepted it: ${refused.why}`);
    }
    // taken: check it is really there (a server can drop it at once, for example when it conflicts with its mempool)
    for (let i = 0; i < 3; i++) {
      for (const base of list) {
        try { const r = await fetch(`${base}/tx/${txid}/hex`); if (r.ok && /^[0-9a-f]{20,}$/i.test((await r.text()).trim())) return true; } catch { /* the next one */ }
      }
      await new Promise((res) => setTimeout(res, this.recheckMs));
    }
    throw new Error('The transaction is signed but no block server accepted it: a server took it, then none kept it (it may conflict with another transaction of this wallet).');
  }

  /**
   * Seller: start an Instant listing. With an output holding exactly the amount, it's signed at once
   * ({ stage: 'ready', psbt, consignment, templateTxid, sellerOutpoint }); otherwise the tokens move first
   * ({ stage: 'moving', txid }) and `instantProgress` signs it once that transaction confirms.
   */
  async instantList({ offerId, assetId, amount, priceSats, feeRate, market = '', token = '', royalty = null, onStep = (_t) => {} }, store) {
    this.requirePresign();
    const o = readOffer({ assetId, amount, priceSats }, offerId);
    // the collection's royalty (2.32.17): the listing pays the seller the price less it; the buyer adds its output
    const roy = royaltyOf(royalty, o.priceSats, { needScript: false });
    let prev = store.get(o.offerId);
    // signed, but its signature was dropped to free browser storage before the market had it: the market still shows it
    // "going live" and asks again (Check now / Finish listing). Its tokens are on their own output, so it's signed again
    // there. (Before: the empty listing went to the market, which answered "psbt is missing", and it never went on sale.)
    if (prev && prev.coin && !prev.psbt && (prev.stage === 'ready' || (prev.stage === 'moving' && prev.resign))) {
      prev = { ...prev, stage: 'moving', resign: undefined, published: undefined };
      store.set(o.offerId, prev);
      onStep('Signing the listing again…');
    }
    if (prev?.stage === 'moving' && (prev.coin || prev.lotOf)) {
      // asked again while the tokens move (the market's "Finish listing"): look now instead of waiting for a refresh
      onStep('Checking whether your tokens arrived on their own output…');
      await this.wallet.sync(this.requireOnline());
      try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* signed below if it settled anyway */ }
      const v = await this.instantSign(o.offerId, prev, store);
      return v.stage === 'ready' ? v : { ...v, waiting: await this.moveStatus(prev) };
    }
    if (prev?.stage === 'queued' && prev.lotGroup) {
      onStep('Checking your lots…');
      await this.wallet.sync(this.requireOnline());
      try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* moved below if the tokens are free anyway */ }
      await this.lotsAdvance(store, prev.lotGroup, feeRate || prev.feeRate || 1, onStep).catch(() => []);
      const now = store.get(o.offerId);
      if (now?.stage === 'moving' && now.coin && !now.moveTxid) return this.instantSign(o.offerId, now, store);
      return { ...this.instantView(o.offerId, now), waiting: await this.moveStatus(now) };
    }
    if (prev && !['cancelled'].includes(prev.stage)) return this.instantView(o.offerId, prev);
    onStep(`Checking your tokens on ${hostOf(this.indexer)}…`);
    const t0 = Date.now();
    await this.wallet.sync(this.requireOnline());
    const tSync = Date.now();
    const pendingSpent = await this.requireInSync(o.assetId, onStep, { allowOwn: true, own: storeMoveTxids(store) });
    console.info('[MASKED] Instant list checks', { syncMs: tSync - t0, chainCheckMs: Date.now() - tSync });
    this.syncOwnUnconfirmed(store);
    const unspents = this.listable(plain(this.wallet.listUnspents(false)) || []);
    // market and token: where this wallet sends the signed listing when it's signed later (after the move)
    const base = { role: 'seller', assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats), ...(roy ? { royaltySats: String(roy.sats) } : {}), market: String(market), token: String(token), at: Date.now() };
    // never an output this wallet's own unconfirmed move already spent
    const avoid = new Set([...this.reserved, ...pendingSpent]);
    const exact = exactCoinFor(unspents, o.assetId, o.amount, avoid);
    if (exact) { onStep('Signing the listing…'); return this.instantSign(o.offerId, { ...base, stage: 'moving' }, store); }
    // one output holding enough, or else several joined in the move
    const from = freeSellerCoinFor(unspents, o.assetId, o.amount, avoid) || sendCoinsFor(unspents, o.assetId, o.amount, avoid).coins;
    if (!from) throw new Error('Not that much of this token is settled and free in this wallet. Wait for incoming transfers to settle, or list less.');
    onStep('Moving the tokens to an output of their own…');
    let moved;
    try { moved = await this.instantMove(o.assetId, o.amount, from, feeRate, onStep); } catch (err) {
      // the rest of the tokens (the change) needs a free RGB output of this wallet, and there is none:
      // make some now (one small transaction) so the listing works once it confirms
      const text = String(err?.message || err);
      if (!/insufficient ?allocation|allocation ?slots/i.test(text)) throw err;
      onStep('Making new RGB outputs for the rest of your tokens…');
      try { await this.createUtxos({ upTo: true, num: 4, size: LiteWallet.UTXO_SATS, feeRate }); } catch (e2) {
        throw new Error(`No free RGB output for the rest of your tokens: ${String(e2?.message || e2).slice(0, 80)}`);
      }
      throw new Error('MASKED made free RGB outputs for the rest of your tokens. List again in about 10 minutes, after one block.');
    }
    const { txid, txHex } = moved;
    // the new output is promised to this listing from now on: no change or receive lands on it before it's signed.
    // The signed move is kept until it confirms, so a refresh can broadcast it again if a server dropped it.
    const e = { ...base, stage: 'moving', moveTxid: txid, moveHex: txHex || undefined, coin: `${txid}:${SEAL_OUTPUT}` };
    store.set(o.offerId, e);
    this.reserve([...this.reserved, e.coin]);
    // an engine that lists outputs of this wallet's own unconfirmed moves: signed now, on sale at once
    if (this.canChainLots) {
      this.syncOwnUnconfirmed(store, [txid]);
      onStep('Signing the listing…');
      for (let pass = 0; pass < 3; pass++) {
        try { await this.wallet.sync(this.requireOnline()); await this.wallet.refresh(this.requireOnline(), null, [], true); await this.wallet.sync(this.requireOnline()); } catch { /* signed below if it can */ }
        try { return await this.presignLot(o.offerId, e, store); } catch { /* the engine hasn't taken the move in yet */ }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    return this.instantView(o.offerId, e);
  }
  async instantSign(offerId, e, store) {
    const online = this.requireOnline();
    const unspents = plain(this.wallet.listUnspents(false)) || [];
    const opOf = (u) => `${String(u.utxo?.outpoint?.txid).toLowerCase()}:${u.utxo?.outpoint?.vout}`;
    // a lot: one of the outputs its split made, not one another lot of the split already took
    const mine = e.coin ? unspents.filter((u) => opOf(u) === e.coin)
      : e.lotOf ? unspents.filter((u) => String(u.utxo?.outpoint?.txid).toLowerCase() === e.lotOf) : unspents;
    const coin = exactCoinFor(mine, e.assetId, e.amount, e.coin ? new Set() : this.reserved);
    if (!coin) {
      // this wallet's own move, not confirmed yet: the engine signs its output anyway (when it has taken the move in)
      if (e.coin && e.moveTxid && this.canChainLots) {
        this.syncOwnUnconfirmed(store);
        try { return await this.presignLot(offerId, e, store); } catch { /* after its block, as before */ }
      }
      return this.instantView(offerId, e); // the move hasn't settled yet
    }
    const payout = await this.payoutScript();
    const r = plain(await this.wallet.presignSale(online, e.assetId, BigInt(e.amount), coin.outpoint, payout, sellerNet(e), 1));
    const media = await this.nftFiles(e.assetId);
    const next = { ...e, moveHex: undefined, stage: 'ready', payoutPublic: payout === this.payoutHex, coin: String(r.sellerOutpoint), psbt: String(r.psbt), consignment: b64(Uint8Array.from(r.consignment)), templateTxid: String(r.templateTxid), sellerSats: String(r.sellerSats), ...(media.length ? { media } : {}), at: Date.now() };
    store.set(offerId, next);
    this.reserve([...new Set([...this.reserved, next.coin])]);
    await this.save();
    return this.instantView(offerId, next);
  }
  /**
   * Seller: list in lots. One transaction splits the tokens onto one output per lot (each sent to a fresh invoice of
   * this wallet); after it confirms, each lot is signed as its own Instant listing and handed to the market, so buyers
   * take as many lots as they want and the rest stays listed. `lots`: [{ offerId, token, amount, priceSats }].
   */
  async instantListLots({ assetId, lots, feeRate, market = '', onStep = (_t) => {} }, store) {
    this.requirePresign();
    const list = (lots || []).map((l) => ({ ...readOffer({ assetId, amount: l.amount, priceSats: l.priceSats }, l.offerId), token: String(l.token || '') }));
    if (list.length < 2) throw new Error('A listing in lots needs at least 2 lots.');
    // asked again (the market's "Finish listing"): the split already went out
    const prev = list.map((l) => store.get(l.offerId)).filter(Boolean);
    if (prev.length) {
      const split = prev.find((e) => e.lotOf)?.lotOf || '';
      const group = prev.find((e) => e.lotGroup)?.lotGroup || '';
      if (group) {
        onStep('Checking your lots…');
        await this.wallet.sync(this.requireOnline());
        try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* moved below if the tokens are free anyway */ }
        await this.lotsAdvance(store, group, feeRate || prev[0].feeRate || 1, onStep).catch(() => []);
      }
      if (split) {
        onStep('Checking whether your lots arrived…');
        await this.wallet.sync(this.requireOnline());
        try { await this.wallet.refresh(this.requireOnline(), null, [], false); } catch { /* signed below if they settled anyway */ }
      }
      const views = [];
      for (const l of list) {
        const e = store.get(l.offerId);
        views.push(e?.stage === 'moving' ? await this.instantSign(l.offerId, e, store) : e ? this.instantView(l.offerId, e) : { offerId: l.offerId, stage: 'missing' });
      }
      return { stage: views.every((v) => v.stage === 'ready') ? 'ready' : 'moving', txid: split || null, lots: views };
    }
    const total = list.reduce((t, l) => t + BigInt(l.amount), 0n);
    onStep(`Checking your tokens on ${hostOf(this.indexer)}…`);
    await this.wallet.sync(this.requireOnline());
    const pendingSpent = await this.requireInSync(assetId, onStep, { allowOwn: true, own: storeMoveTxids(store) });
    this.syncOwnUnconfirmed(store);
    const pick = sendCoinsFor(this.listable(plain(this.wallet.listUnspents(false)) || []), assetId, total, new Set([...this.reserved, ...pendingSpent]));
    if (!pick.coins) throw new Error(pick.held > 0n ? 'Not that much of this token is settled and free in this wallet yet. Wait for incoming transfers to settle, or list less.' : 'None of this token is settled and free in this wallet yet.');
    const at = Date.now(), group = `g${at.toString(36)}`;
    if (this.canChainLots) return this.lotsAtOnce({ list, assetId, coins: pick.coins, feeRate, market, at, group, onStep }, store);
    const queue = async () => {
      // the engine's bitcoin side can't spend these outputs (they came from swaps): split step by step instead, the way a
      // single Instant listing moves its tokens; each lot moves to an output of its own as soon as tokens are free
      list.forEach((l, k) => store.set(l.offerId, { role: 'seller', assetId: l.assetId, amount: String(l.amount), priceSats: String(l.priceSats), market: String(market), token: l.token, at, stage: 'queued', lotGroup: group, lotNo: k, lots: list.length, feeRate: Number(feeRate) || 1 }));
      this.lotsFeeRate = Number(feeRate) || this.lotsFeeRate || 1;
      await this.save();
      const moved = await this.lotsAdvance(store, group, feeRate, onStep).catch(() => []);
      return { stage: 'moving', txid: moved[0] || null, stepByStep: true, lots: list.map((l) => ({ offerId: l.offerId, stage: 'moving' })) };
    };
    // One transaction paying several invoices of this same wallet: the RGB engine took in only one of the transfers and
    // kept counting the spent output (seen on Signet, 2.29.24 tests). So lots move step by step, the way a single
    // Instant listing moves its tokens: the first at once, then one per block; a lot already alone on an output (the
    // rest after the last move, often) needs no move. The one-transaction split stays for engines where it works.
    if (this.lotsStepByStep !== false) return queue();
    onStep(`Making ${list.length} invoices of your own for the lots…`);
    // a lot's invoice stays open a week: this wallet takes in its own lots the next time it's open
    const invs = [];
    for (const l of list) invs.push(await this.onchainReceive({ assetId, amount: Number(l.amount), durationSeconds: 7 * 86400, witness: true }));
    onStep(`Splitting your tokens into ${list.length} lots…`);
    let txid;
    try { txid = await this.sendToOwn(assetId, list.map((l, k) => ({ amount: l.amount, invoice: invs[k].invoice })), feeRate); } catch (err) {
      // nothing went out: cancel the invoices made for it, so they don't sit open
      for (const inv of invs) if (inv.batchTransferIdx != null) { try { await this.wallet.failTransfers(this.requireOnline(), inv.batchTransferIdx, false, true); } catch { /* they expire anyway */ } }
      await this.save().catch(() => {});
      const text = String(err?.message || err);
      if (err?.code === 'NOT_SPENDABLE_BY_ENGINE') { this.lotsStepByStep = true; return queue(); }
      if (/insufficient ?allocation|allocation ?slots|NoAvailableUtxos|InsufficientBitcoins/i.test(text)) {
        onStep('Making new RGB outputs for the lots…');
        try { await this.createUtxos({ upTo: true, num: 4, size: LiteWallet.UTXO_SATS, feeRate }); } catch (e2) {
          throw new Error(`Your RGB balance needs bitcoin for the lots' outputs: ${String(e2?.message || e2).slice(0, 80)}. Tap Add Bitcoin under RGB balance on Home.`);
        }
        throw new Error('MASKED made free RGB outputs for this. List again in about 10 minutes, after one block.');
      }
      throw err;
    }
    for (const l of list) store.set(l.offerId, { role: 'seller', assetId: l.assetId, amount: String(l.amount), priceSats: String(l.priceSats), market: String(market), token: l.token, at, stage: 'moving', moveTxid: txid, lotOf: String(txid).toLowerCase(), lots: list.length });
    await this.save();
    return { stage: 'moving', txid, lots: list.map((l) => ({ offerId: l.offerId, stage: 'moving' })) };
  }
  /**
   * Lots, all at once: each lot moves to an output of its own in a chain of transactions (lot 1 from the chosen outputs,
   * each next one from the previous move's change), then every lot is signed as its own Instant listing, in the same
   * approval. Nothing waits for a block: the engine spends and lists outputs of this wallet's own unconfirmed moves
   * (`syncOwnUnconfirmed`). A buyer who buys before the moves confirm gets the tokens once they do; their wallet waits
   * for that by itself. A lot that can't be signed now (the engine hasn't taken in its move yet) is signed on the next
   * refresh, as before.
   */
  async lotsAtOnce({ list, assetId, coins, feeRate, market, at, group, onStep }, store) {
    const online = this.requireOnline();
    // unused invoices of earlier moves are asked about on every refresh: give the old ones up first
    try { await this.cancelUnpaidReceives(); } catch { /* still works, just slower */ }
    const rate = Math.max(1, Number(feeRate) || 1);
    this.syncOwnUnconfirmed(store);
    /** @type {Map<string, string>} lots not moved (the market takes them off) */
    const failed = new Map();
    let from = coins;
    // 2.30.2: every lot in ONE transaction (an engine with setSwapLots): lot 1 on the seal, the others on outputs
    // 2, 3, … of the same move (about 70% less network fee for 10 lots than a chain of moves). Refused before it
    // went out (an older engine, a lot the engine won't make): the chain below, as before.
    let oneTx = false;
    if (this.canSplitOnce && list.length <= LOTS_ONE_TX_MAX) {
      onStep(`Moving ${list.length} lots to outputs of their own, in one transaction…`);
      try {
        const moved = await this.instantMove(assetId, list[0].amount, from, rate, onStep, { feeFromInputs: false, lots: list.slice(1).map((l) => String(l.amount)) });
        this.syncOwnUnconfirmed(store, [moved.txid]);
        const coinsMade = list.map((_, k) => `${moved.txid}:${SEAL_OUTPUT + k}`);
        list.forEach((l, k) => store.set(l.offerId, { role: 'seller', assetId, amount: String(l.amount), priceSats: String(l.priceSats), market: String(market), token: l.token, at, stage: 'moving', lotGroup: group, lotNo: k, lots: list.length, feeRate: rate, moveTxid: moved.txid, moveHex: k === 0 ? moved.txHex || undefined : undefined, coin: coinsMade[k], oneTx: true }));
        this.reserve([...new Set([...this.reserved, ...coinsMade])]);
        await this.save();
        try { await this.wallet.sync(online); } catch { /* signed below if it can */ }
        oneTx = true;
      } catch (err) {
        if (err?.moveStage === 'send') throw err; // it may have gone out: kept, never made twice
        this.splitOnceOff = true; // this engine can't: the chain from now on
        onStep('Moving the lots one after another instead…');
      }
    }
    for (const [k, l] of (oneTx ? [] : list.entries())) {
      onStep(`Moving lot ${k + 1} of ${list.length} to an output of its own…`);
      let moved;
      try { moved = await this.instantMove(assetId, l.amount, from, rate, onStep, { feeFromInputs: k > 0 }); } catch (err) {
        if (k === 0) throw err;
        const text = String(err?.message || err);
        // the previous move isn't usable yet (the engine needs its block): the rest wait their turn and move one per
        // block, signed as they go, instead of being taken off the market
        if (/none of its inputs is an RGB output|isn't a settled RGB output|insufficient ?allocation/i.test(text)) {
          for (const [j, r] of list.slice(k).entries()) store.set(r.offerId, { role: 'seller', assetId, amount: String(r.amount), priceSats: String(r.priceSats), market: String(market), token: r.token, at: Date.now(), stage: 'queued', lotGroup: group, lotNo: k + j, lots: list.length, feeRate: rate, waiting: 'Next in line: it moves after the block of the lot before it (about 10 minutes), then goes on sale.' });
          await this.save();
          break;
        }
        // what moved stays listed (signed below); the lots not moved yet are taken off by the market with the error
        for (const r of list.slice(k)) failed.set(r.offerId, `Not listed: ${text.slice(0, 160)}`);
        break;
      }
      this.syncOwnUnconfirmed(store, [moved.txid]);
      store.set(l.offerId, { role: 'seller', assetId, amount: String(l.amount), priceSats: String(l.priceSats), market: String(market), token: l.token, at, stage: 'moving', lotGroup: group, lotNo: k, lots: list.length, feeRate: rate, moveTxid: moved.txid, moveHex: moved.txHex || undefined, coin: `${moved.txid}:${SEAL_OUTPUT}` });
      this.reserve([...this.reserved, `${moved.txid}:${SEAL_OUTPUT}`]);
      await this.save();
      // the rest of the tokens: on this move's change, for the next lot
      from = [{ outpoint: `${moved.txid}:${SEAL_OUTPUT + 1}` }];
      // the engine learns its new outputs from the block server it syncs with: wait until that server has the move,
      // then until the engine lists the change. Moving the next lot before that fails with "none of its inputs is an
      // RGB output of this wallet" (seen on Signet: 1 of 10 lots listed when the server was slow)
      if (k < list.length - 1) await this.waitOwnOutput(online, `${moved.txid}:${SEAL_OUTPUT + 1}`, onStep, moved.txHex || '', assetId);
      else { try { await this.wallet.sync(online); } catch { /* the next move syncs again */ } }
    }
    // the engine takes in its own moves (from the transfer server), then signs every lot
    onStep('Signing every lot…');
    const views = [];
    for (let pass = 0; pass < 3; pass++) {
      try { await this.wallet.refresh(online, null, [], true); } catch { /* signed below if it can */ }
      // the outputs the moves made (the lots' own): learned from the engine's own graph if it can, else on a scan
      if (typeof this.wallet?.learnOwnOutputs === 'function') { try { await this.wallet.learnOwnOutputs(); } catch { /* signed below if it can */ } }
      else { try { await this.wallet.sync(online); } catch { /* signed below if it can */ } }
      for (const l of list) {
        const e = store.get(l.offerId);
        if (e?.stage !== 'moving') continue;
        try { await this.presignLot(l.offerId, e, store); } catch (err) {
          // not yet: next pass, or the next refresh; what the engine said is kept (shown in Settings and on the market)
          store.set(l.offerId, { ...e, waiting: `Not signed yet: ${String(err?.message || err).slice(0, 220)}`, waitingAt: Date.now() });
        }
      }
      if (list.every((l) => store.get(l.offerId)?.stage !== 'moving')) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    for (const l of list) {
      const e = store.get(l.offerId);
      views.push(failed.has(l.offerId) ? { offerId: l.offerId, stage: 'failed', waiting: failed.get(l.offerId) } : e ? this.instantView(l.offerId, e) : { offerId: l.offerId, stage: 'missing' });
    }
    await this.save();
    return { stage: views.every((v) => v.stage === 'ready') ? 'ready' : 'moving', txid: store.get(list[0].offerId)?.moveTxid || null, lots: views };
  }
  /** Sign a moved listing on its own output (`e.coin`), confirmed or not: the engine checks it holds exactly the lot. */
  async presignLot(offerId, e, store) {
    const online = this.requireOnline();
    const payout = await this.payoutScript();
    const r = plain(await this.wallet.presignSale(online, e.assetId, BigInt(e.amount), String(e.coin), payout, sellerNet(e), 1));
    const media = await this.nftFiles(e.assetId);
    const next = { ...e, moveHex: e.moveHex, stage: 'ready', waiting: '', payoutPublic: payout === this.payoutHex, coin: String(r.sellerOutpoint), psbt: String(r.psbt), consignment: b64(Uint8Array.from(r.consignment)), templateTxid: String(r.templateTxid), sellerSats: String(r.sellerSats), ...(media.length ? { media } : {}), at: Date.now() };
    store.set(offerId, next);
    this.reserve([...new Set([...this.reserved, next.coin])]);
    await this.save();
    return this.instantView(offerId, next);
  }
  /**
   * Lots split step by step: move the next queued lot of `group` to an output of its own (one transaction, the same
   * as a single Instant listing's move), from a free settled output that holds enough. One move per call: the tokens'
   * change needs its block before the next move can use it. Returns the txids moved now.
   */
  async lotsAdvance(store, group, feeRate, onStep = (_t) => {}) {
    const queued = Object.entries(store.all()).filter(([, e]) => e?.role === 'seller' && e.lotGroup === group && e.stage === 'queued' && !(Date.now() - Number(e.at) > LOT_QUEUE_MAX_MS)).sort((a, b) => a[1].lotNo - b[1].lotNo);
    if (!queued.length) return [];
    const [id, e] = queued[0];
    // never move a lot while this wallet is behind the chain (another copy spent outputs it still counts)
    // (the previous lot's move, still waiting for its block, is this wallet's own: its spent output is just left out)
    let pendingSpent;
    try { pendingSpent = await this.requireInSync(e.assetId, undefined, { allowOwn: true, own: storeMoveTxids(store) }); } catch (err) {
      store.set(id, { ...e, waiting: String(err?.message || err).slice(0, 300), waitingAt: Date.now() });
      return [];
    }
    // promised outputs (signed or moving listings) are never taken, nor outputs this wallet's unconfirmed moves spent
    const busy = new Set([...this.reserved, ...pendingSpent, ...Object.values(store.all()).filter((x) => x?.role === 'seller' && ['moving', 'ready'].includes(x.stage) && x.coin).map((x) => String(x.coin))]);
    const unspents = plain(this.wallet.listUnspents(false)) || [];
    const exact = exactCoinFor(unspents, e.assetId, e.amount, busy);
    if (exact) {
      // already alone on an output: no move, it's signed on the next pass
      store.set(id, { ...e, stage: 'moving', coin: exact.outpoint, waiting: '' });
      this.reserve([...this.reserved, exact.outpoint]);
      await this.save();
      return [];
    }
    const from = freeSellerCoinFor(unspents, e.assetId, e.amount, busy) || sendCoinsFor(unspents, e.assetId, e.amount, busy).coins;
    if (!from) {
      const why = 'Waiting for the previous lot\'s move to confirm: the rest of the tokens are free again after one block.';
      if (e.waiting !== why) store.set(id, { ...e, waiting: why, waitingAt: Date.now() });
      return [];
    }
    onStep(`Moving lot ${e.lotNo + 1} of ${e.lots} to an output of its own…`);
    let moved;
    try { moved = await this.instantMove(e.assetId, e.amount, from, feeRate, onStep); } catch (err) {
      const text = String(err?.message || err);
      if (/insufficient ?allocation|allocation ?slots/i.test(text) && Date.now() - (this.lotsUtxosAt || 0) > 20 * 60_000) {
        this.lotsUtxosAt = Date.now();
        try { await this.createUtxos({ upTo: true, num: 4, size: LiteWallet.UTXO_SATS, feeRate }); } catch { /* said below */ }
        store.set(id, { ...e, waiting: 'MASKED made free RGB outputs for the rest of your tokens; this lot moves after their block.', waitingAt: Date.now() });
        return [];
      }
      store.set(id, { ...e, waiting: `MASKED couldn't move this lot yet: ${text.slice(0, 160)}`, waitingAt: Date.now() });
      return [];
    }
    const next = { ...e, stage: 'moving', moveTxid: moved.txid, moveHex: moved.txHex || undefined, coin: `${moved.txid}:${SEAL_OUTPUT}`, waiting: '' };
    store.set(id, next);
    this.reserve([...this.reserved, next.coin]);
    await this.save();
    return [moved.txid];
  }
  /**
   * Send tokens to invoices of this wallet in one transaction (the split into lots): its txid. The engine builds it
   * with its bitcoin wallet, which must know the token output; one made by a swap or an Instant listing can be
   * missing there until a full scan finds it ("UTXO not found in the internal database"): scan once and try again.
   */
  async sendToOwn(assetId, parts, feeRate) {
    try { return await this.sendToOwnOnce(assetId, parts, feeRate); } catch (e) {
      if (!/UTXO not found|adding UTXOs|UnknownUtxo/i.test(String(e?.message || e))) throw e;
      await this.syncWallet({ full: true });
      try { return await this.sendToOwnOnce(assetId, parts, feeRate); } catch (e2) {
        if (!/UTXO not found|adding UTXOs|UnknownUtxo/i.test(String(e2?.message || e2))) throw e2;
        throw Object.assign(new Error('The engine\'s bitcoin side can\'t spend the outputs holding these tokens.'), { code: 'NOT_SPENDABLE_BY_ENGINE' });
      }
    }
  }
  async sendToOwnOnce(assetId, parts, feeRate) {
    const online = this.requireOnline();
    const fee = BigInt(Math.max(1, Math.round(Number(feeRate) || 1)));
    const ds = await Promise.all(parts.map((p) => this.decodeRGBInvoice({ invoice: p.invoice })));
    let psbt;
    if (this.engineV1) {
      const now = Math.floor(Date.now() / 1000);
      const soonest = Math.min(...ds.map((d) => Number(d.expirationTimestamp) || now + 86400));
      const recips = ds.map((d, k) => ({ recipientId: d.recipientId, witnessData: { amountSat: String(LiteWallet.WITNESS_SATS), blinding: null }, assignment: { Fungible: Number(parts[k].amount) }, transportEndpoints: d.transportEndpoints, publicKey: d.publicKey, encryption: d.encryption, expirationTimestamp: Number(d.expirationTimestamp) || null }));
      const begin = await this.wallet.sendBegin(online, { [assetId]: recips }, true, fee, 1, soonest - LiteWallet.INVOICE_MARGIN_SECS - 120, this.transport, null, false);
      psbt = typeof begin === 'string' ? begin : begin?.psbt;
    } else {
      const recips = ds.map((d, k) => ({ recipientId: d.recipientId, witnessData: { amountSat: String(LiteWallet.WITNESS_SATS), blinding: null }, assignment: { Fungible: Number(parts[k].amount) }, transportEndpoints: d.transportEndpoints.length ? d.transportEndpoints : [this.transport] }));
      psbt = await this.wallet.sendBegin(online, { [assetId]: recips }, true, fee, 1);
    }
    const r = plain(await this.wallet.sendEnd(online, this.sign(psbt), false));
    await this.save();
    const txid = String(r?.txid || this.lib.WasmWallet.psbtTxid(psbt));
    return txid;
  }
  /**
   * Why a listing's tokens aren't on their own output yet, in words: the move not in a block yet, the token proof not
   * taken in yet, or the output holding something else than the listing.
   */
  async moveStatus(e) {
    try {
      if (e.stage === 'queued') return e.waiting || 'This lot moves to an output of its own once the tokens before it are free (one block per step).';
      if (e.lotOf && !e.coin) {
        let confirmed = null;
        try { confirmed = !!(await (await this.esplora(`/tx/${e.lotOf}`)).json())?.status?.confirmed; } catch { confirmed = null; }
        if (confirmed === null) return 'The split transaction isn\'t on the block server yet.';
        if (!confirmed) return 'The split into lots is waiting for its first block (about 10 minutes on Signet).';
        // what this wallet sees on the split's outputs, so a lot that doesn't sign says why
        const outs = (plain(this.wallet.listUnspents(false)) || []).filter((u) => String(u.utxo?.outpoint?.txid).toLowerCase() === e.lotOf);
        const mine = outs.map((u) => {
          const al = (u.rgbAllocations || []).filter((a) => a.assetId === e.assetId);
          const amt = al.map((a) => String(a.assignment?.Fungible ?? a.amount ?? '?')).join('+') || 'nothing';
          const taken = this.reserved.has(`${String(u.utxo.outpoint.txid).toLowerCase()}:${u.utxo.outpoint.vout}`);
          return `output ${u.utxo.outpoint.vout}: ${amt}${al.some((a) => !a.settled) ? ' (not settled yet)' : ''}${taken ? ' (another lot)' : ''}`;
        });
        if (!outs.length) return 'The split is in a block, but this wallet doesn\'t see its outputs yet. Tap Refresh in MASKED → RGB, then Finish listing.';
        return `The split is in a block. This wallet sees ${mine.join('; ')}. A lot is signed once an output holds exactly ${e.amount}, settled: keep MASKED open a minute, or tap Refresh in MASKED → RGB.`;
      }
      const [txid, vout] = String(e.coin).split(':');
      let confirmed = null;
      try { confirmed = !!(await (await this.esplora(`/tx/${txid}`)).json())?.status?.confirmed; } catch { confirmed = null; }
      if (confirmed === null) return 'The move transaction isn\'t on the block server yet. MASKED sends it again on its next refresh.';
      if (!confirmed) return 'The move transaction is waiting for its first block (about 10 minutes on Signet).';
      const u = (plain(this.wallet.listUnspents(false)) || []).find((x) => `${String(x.utxo?.outpoint?.txid).toLowerCase()}:${x.utxo?.outpoint?.vout}` === `${txid}:${vout}`);
      if (!u) return 'The move is in a block, but this wallet doesn\'t see the new output yet. Tap Refresh in MASKED → RGB, then Finish listing.';
      const all = u.rgbAllocations || [];
      if (!all.length) return 'The move is in a block, but the token proof for it hasn\'t been taken in yet. Keep MASKED open a minute, then Finish listing.';
      if (all.some((a) => !a.settled)) return 'The tokens are on their new output and settle on the next refresh. Try Finish listing again in a minute.';
      return `The new output holds ${all.map((a) => a.assignment?.Fungible ?? '?').join(' + ')} instead of exactly ${e.amount}: cancel this listing and list again.`;
    } catch (err) { return `MASKED couldn't check the move: ${String(err?.message || err).slice(0, 120)}`; }
  }
  /** A listing this engine would accept as a buyer (the current layout). */
  validListing(psbt, consignment = null, templateTxid = '') {
    try { this.lib.WasmWallet.presignedListingInfo(String(psbt)); } catch { return false; }
    return !(consignment && this.oldConsignment(unb64(String(consignment)), templateTxid));
  }
  /** A transfer in the RGB 0.11.1 format (signed by MASKED before 2.29): the 0.11.2 engine can't check it before it's on chain. */
  oldConsignment(bytes, txid) {
    try { this.lib.inspectSwapConsignment(bytes, String(txid), this.net, INSTANT_SEAL_OUTPUT); return false; } catch (e) { return OLD_CONSIGNMENT.test(String(e?.message || e)); }
  }
  instantView(offerId, e) {
    return { offerId: String(offerId), stage: e.stage === 'queued' ? 'moving' : e.stage, txid: e.soldTxid || e.cancelTxid || e.moveTxid || null, ...(e.stage === 'ready' ? { psbt: e.psbt, consignment: e.consignment, templateTxid: e.templateTxid, sellerOutpoint: e.coin, ...(e.media?.length ? { media: e.media } : {}) } : e.waiting ? { waiting: String(e.waiting) } : {}) };
  }
  /**
   * An NFT's files (picture, metadata.json) for its listing: [{ digest, data (base64) }], [] for a token. The buyer
   * posts them with the transfer to itself; its wallet checks each against the NFT before accepting it.
   */
  async nftFiles(assetId) {
    if (!this.canNft || typeof this.wallet?.mediaFile !== 'function') return [];
    const a = (await this.listAssets()).uda.find((x) => x.assetId === assetId);
    if (!a) return [];
    const out = [];
    for (const f of [a.media, ...(a.files || [])].filter(Boolean)) {
      const bytes = this.wallet.mediaFile(f.digest);
      if (!bytes?.length) throw new Error('This wallet doesn\'t have this NFT\'s picture: it can\'t be sold until it does (load the newer RGB backup).');
      out.push({ digest: f.digest, data: b64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) });
    }
    return out;
  }
  /**
   * Seller, after a refresh: sign listings whose tokens have settled on their own output, and notice listings that
   * sold (their output spent by someone else's transaction) or whose cancel went through. Returns the changes.
   */
  async instantProgress(store, all) {
    const changes = [];
    this.syncOwnUnconfirmed(store);
    // lots split step by step: move the next lot of each group whose tokens are free
    // A lot still queued hours after it was made is given up, never moved later: it would take whatever tokens arrive
    // next (a claim, a purchase) and put them on sale without asking. Seen on Signet: a 250 MASKED lot queued two days
    // went on sale from a claim that had just arrived.
    for (const [id, e] of Object.entries(all)) {
      if (e?.role === 'seller' && e.stage === 'queued' && Number(e.at) > 0 && Date.now() - Number(e.at) > LOT_QUEUE_MAX_MS) {
        store.set(id, { ...e, stage: 'cancelled', expired: true, waiting: 'Not listed: it waited too long for its tokens. List again if you still want to sell.', at: Date.now() });
        changes.push({ offerId: id, stage: 'cancelled', expired: true });
      }
    }
    all = store.all();
    const groups = new Set(Object.values(all).filter((e) => e?.role === 'seller' && e.stage === 'queued' && e.lotGroup).map((e) => e.lotGroup));
    for (const g of groups) {
      const rate = Object.values(all).find((e) => e?.lotGroup === g)?.feeRate || this.lotsFeeRate || 1;
      try { await this.lotsAdvance(store, g, rate); } catch { /* next refresh */ }
    }
    if (groups.size) all = store.all();
    for (let [id, e] of Object.entries(all)) {
      // a signed listing whose data was dropped to free storage was marked "moving" by 2.29.25 builds before v13: it
      // is still on sale (the market keeps it), so it's watched for its sale again
      if (e?.role === 'seller' && e.stage === 'moving' && e.resign && e.templateTxid && e.coin) { e = { ...e, stage: 'ready', waiting: '' }; store.set(id, e); }
      if (e?.role === 'buyer') {
        try { const c = await this.purchaseProgress(id, e, store); if (c) changes.push(c); } catch { /* next refresh */ }
        continue;
      }
      if (e?.role !== 'seller') continue;
      try {
        // signed data dropped to free browser storage: the market keeps the listing; signed again only when asked
        if (e.stage === 'moving' && e.resign) continue;
        if (e.stage === 'moving') {
          let v;
          try { v = await this.instantSign(id, e, store); } catch (err) {
            // the engine refused to sign: say why where the listing is shown, instead of waiting in silence
            const why = `MASKED couldn't sign this listing: ${String(err?.message || err).slice(0, 200)}`;
            if (why !== e.waiting) store.set(id, { ...e, waiting: why, waitingAt: Date.now() });
            continue;
          }
          if (v.stage === 'ready') { changes.push(v); continue; }
          // still waiting: say on what (every 2 min), and if no block server has the move (dropped, or never sent), send it again
          if (Date.now() - (e.waitingAt || 0) > 120000) {
            const why = await this.moveStatus(e);
            store.set(id, { ...e, waiting: why, waitingAt: Date.now() });
          }
          if (e.moveHex && e.moveTxid && Date.now() - (e.rebroadcastAt || 0) > 120000) {
            store.set(id, { ...store.get(id), rebroadcastAt: Date.now() });
            await this.ensureBroadcast(e.moveHex, e.moveTxid).catch(() => {});
          }
        } else if (e.stage === 'ready' && e.psbt && !e.outdated && !this.validListing(e.psbt, e.consignment, e.templateTxid)) {
          // signed by an earlier MASKED in a layout buyers refuse: it can't sell; cancelling moves the tokens back
          store.set(id, { ...e, outdated: true });
          changes.push({ offerId: id, stage: 'outdated' });
        } else if ((e.stage === 'ready' || e.stage === 'cancelling') && e.coin) {
          const [txid, vout] = e.coin.split(':');
          // a sale is noticed within 2 minutes; every refresh and every approval window asking again flooded the server
          const sp = await this.outspend(txid, vout, /** @type {any} */ (this).spendCheckMs ?? LISTING_SPEND_CHECK_MS);
          if (!sp?.spent) continue;
          const by = String(sp.txid || '');
          if (by && by === e.cancelTxid) { store.set(id, { ...e, stage: 'cancelled', at: Date.now() }); changes.push({ offerId: id, stage: 'cancelled', txid: by }); continue; }
          // someone completed the pre-signed transaction: the seller's payout is in it (the signature covers it)
          this.wallet.markOutpointSpent(e.coin);
          const left = [...this.reserved].filter((x) => x !== e.coin);
          this.reserve(left);
          store.set(id, { ...e, stage: 'sold', soldTxid: by, psbt: undefined, consignment: undefined, at: Date.now() });
          await this.save();
          changes.push({ offerId: id, stage: 'sold', txid: by });
        }
      } catch { /* next refresh */ }
    }
    return changes;
  }
  /**
   * Buyer, after a refresh: a purchase sent but not in a block yet. Confirmed: done. Gone from the block servers: sent
   * again (every 2 minutes). Refused (its coins were spent by another transaction): failed, nothing paid.
   */
  async purchaseProgress(id, e, store) {
    if (!e.posted || !e.txHex || e.failed || e.confirmed || Date.now() - (e.checkedAt || 0) < 120000) return null;
    store.set(id, { ...e, checkedAt: Date.now() });
    let st = null;
    try { st = await (await this.esplora(`/tx/${e.txid}/status`)).json(); } catch { st = null; }
    if (st?.confirmed) { store.set(id, { ...store.get(id), confirmed: true, txHex: undefined }); return null; }
    if (await this.knowsTx(e.txid)) return null;
    try { await this.broadcastAll(e.txHex, e.txid); return null; } catch (err) {
      const why = String(err?.message || err);
      if (!/no block server accepted it/.test(why)) return null;
      store.set(id, { ...store.get(id), failed: why, txHex: undefined, at: Date.now() });
      return { offerId: id, stage: 'purchase-failed', why: why.split(': ').slice(1).join(': ').slice(0, 160) };
    }
  }
  /** Seller: cancel an Instant listing. A signed one is moved to a new output (an on-chain transaction). */
  async instantCancel({ offerId, feeRate, sellerOutpoint = '', offer = null }, store) {
    this.syncOwnUnconfirmed(store);
    let e = store.get(String(offerId));
    if ((!e || e.role !== 'seller') && sellerOutpoint) {
      // a listing made in another copy of this wallet: this one has no record of it, only the market's word for its
      // output. Cancel it only if this wallet holds exactly that output, with the listed amount of the token.
      const o = readOffer({ assetId: offer?.assetId, amount: offer?.amount, priceSats: offer?.priceSats }, offerId);
      await this.wallet.sync(this.requireOnline());
      const op = String(sellerOutpoint).toLowerCase();
      const mine = (plain(this.wallet.listUnspents(false)) || []).filter((u) => `${String(u.utxo?.outpoint?.txid).toLowerCase()}:${u.utxo?.outpoint?.vout}` === op);
      if (!exactCoinFor(mine, o.assetId, o.amount)) throw new Error('This wallet doesn\'t hold that listing\'s tokens: cancel it in the copy of MASKED that made it, or load the newer RGB backup first.');
      e = { role: 'seller', assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats), stage: 'ready', coin: op, at: Date.now() };
      store.set(String(offerId), e);
    }
    if (!e || e.role !== 'seller') throw new Error('This wallet has no Instant listing with that id.');
    if (['sold', 'cancelled', 'cancelling'].includes(e.stage)) return this.instantView(offerId, e);
    if (e.stage === 'queued' || e.stage === 'moving' || !e.coin) {
      if (e.coin) this.reserve([...this.reserved].filter((x) => x !== e.coin));
      const n = { ...e, stage: 'cancelled', at: Date.now() }; store.set(String(offerId), n); return this.instantView(offerId, n);
    }
    const [txid, vout] = e.coin.split(':');
    const sp = await (await this.esplora(`/tx/${txid}/outspend/${vout}`)).json();
    if (sp?.spent) throw new Error('This listing was just bought. Refresh to see the sale.');
    const { txid: cancelTxid } = await this.instantMove(e.assetId, e.amount, { outpoint: e.coin }, feeRate);
    this.reserve([...this.reserved].filter((x) => x !== e.coin));
    const n = { ...e, stage: 'cancelling', cancelTxid, psbt: undefined, consignment: undefined, at: Date.now() };
    store.set(String(offerId), n);
    await this.save();
    return this.instantView(offerId, n);
  }

  /** The signed transaction of a finalized PSBT, hex. */
  extractHex(psbt) {
    if (typeof this.lib.WasmWallet?.psbtExtractHex === 'function') return this.lib.WasmWallet.psbtExtractHex(String(psbt));
    const tx = btc.Transaction.fromPSBT(base64.decode(String(psbt)), { allowUnknownInputs: true, allowUnknownOutputs: true });
    return hex.encode(tx.extract());
  }
  /**
   * An Instant listing checked before paying for it (the wallet synced): the seller's signature and price, the
   * seller's output still unspent and as signed, and the tokens' transfer (this token, this amount on the seal).
   * `check(bytes, txid, amount?)` checks a transfer the same way (a completed one, a combined one).
   */
  async instantListingChecked(o, listing) {
    const r = await this.instantListingFetch(o, listing);
    if ((await this.ownOutpoints()).has(String(r.info.sellerOutpoint))) throw new Error('This is your own listing.');
    return r;
  }
  /** `instantListingChecked` without this wallet: block server and RGB checks only, so it can run while the wallet syncs. */
  async instantListingFetch(o, listing) {
    const l = listing || {};
    let info;
    // a co-signed claim comes without the seller's signature (the launchpad adds it while the claim holds)
    if (l.cosign && !this.canCosign) throw new Error('This MASKED build can\'t complete launchpad claims yet. Update MASKED, then try again.');
    try { info = plain(l.cosign ? this.lib.WasmWallet.cosignedListingInfo(String(l.psbt || '')) : this.lib.WasmWallet.presignedListingInfo(String(l.psbt || ''))); } catch (e) { throw new Error(`The listing does not check out: ${e?.message || e}`); }
    if (String(info.templateTxid) !== String(l.templateTxid)) throw new Error('The listing does not match its transfer.');
    // a collection's royalty (2.32.17): the seller signed the price less it, and the buyer pays it in its own output
    const roy = l.cosign ? null : royaltyOf(l.royalty, o.priceSats);
    if (BigInt(String(info.payoutSats)) - BigInt(String(info.sellerSats)) !== o.priceSats - (roy ? roy.sats : 0n)) throw new Error(roy ? 'The signed price is not the offer\'s price less its royalty.' : 'The signed price is not the offer\'s price.');
    // the seller's output is still there, and is what the signature says (both asked at once)
    const [st, sv] = String(info.sellerOutpoint).split(':');
    const [si, spent] = await Promise.all([this.outpointInfo(info.sellerOutpoint), this.esplora(`/tx/${st}/outspend/${sv}`).then((x) => x.json()).then((j) => !!j?.spent)]);
    if (String(si.sats) !== String(info.sellerSats) || si.script !== info.sellerScript) throw new Error('The seller\'s output is not what the listing says.');
    if (spent) throw new Error('Someone just bought this, or the seller cancelled it.');
    // the tokens: valid history, this token, this amount on the buyer's seal
    const check = (bytes, txid, amount = o.amount) => {
      let v;
      try { v = plain(this.lib.inspectSwapConsignment(bytes, txid, this.net, INSTANT_SEAL_OUTPUT)); } catch (e) { throw new Error(`The seller's token transfer does not check out: ${e?.message || e}`); }
      if (!v?.valid) throw new Error(`The seller's token transfer does not check out: ${v?.details || v?.error || 'invalid'}`);
      const { contractId, sealAmount, assetSchema } = inspected(v);
      if (contractId !== o.assetId) throw new Error('The transfer is for another token than the offer.');
      if (sealAmount == null || BigInt(String(sealAmount)) !== BigInt(amount)) throw new Error(`The transfer gives you ${sealAmount ?? 'nothing'}, the offer says ${amount}.`);
      return assetSchema;
    };
    const consignment = unb64(String(l.consignment || ''));
    // checked once (it used to be checked twice: once only to tell an old-format listing)
    let schema = '';
    try { schema = check(consignment, info.templateTxid); } catch (e) {
      if (OLD_CONSIGNMENT.test(String(e?.message || e))) throw new Error('This listing was signed by a MASKED older than 2.29, in the old RGB format, and can\'t be bought any more. Nothing was paid. The seller cancels it on the market and lists it again.');
      throw e;
    }
    // an NFT (RGB21): sold whole, received on an invoice for any asset (a token amount doesn't apply)
    const nft = schema === 'Uda';
    if (nft && o.amount !== 1n) throw new Error('An NFT is sold whole: the offer must be for 1.');
    return { info, si, consignment, check, nft, roy };
  }
  /** Buyer: check an Instant listing and buy it in one go: sign, broadcast, and hand the transfer to this wallet. */
  async instantBuy({ offerId, network, offer, listing, feeRate, quick = false, onStep = (_t) => {} }, store) {
    // a launchpad claim this wallet mints itself (2.32.1)
    if (listing?.mint) return this.mintClaim({ offerId, network, offer, listing, feeRate, onStep }, store);
    this.requirePresign(); this.checkNet(network);
    const t0 = Date.now(), ms = {}; let tl = t0;
    const lap = (k) => { const n = Date.now(); ms[k] = n - tl; tl = n; };
    const o = readOffer(offer, offerId);
    if (o.state && o.state !== 'OPEN') throw new Error(`The offer is ${o.state.toLowerCase()}.`);
    // bought before from this wallet: the same purchase, if the network has it (or takes it again); otherwise it never
    // went through, and this is a new purchase
    const done = store.get(o.offerId);
    if (done?.txid && !done.failed && done.cosign) {
      // a co-signed claim signed a moment ago: the same signed transaction for the launchpad (a second tap, a reload)
      if (await this.knowsTx(done.txid)) return { txid: done.txid };
      if (done.partialHex && Date.now() - Number(done.at || 0) < 10 * 60_000) return { txid: done.txid, cosign: { tx: done.partialHex } };
      store.del?.(o.offerId);
    } else if (done?.txid && !done.failed) {
      if (await this.knowsTx(done.txid)) return { txid: done.txid };
      if (done.txHex) {
        try { await this.broadcastAll(done.txHex, done.txid); return { txid: done.txid }; } catch { /* refused now: buy anew */ }
      }
      store.del?.(o.offerId);
    }
    const online = this.requireOnline();
    onStep(`Checking the listing on ${hostOf(this.indexer)}…`);
    const l = listing || {};
    // the listing's checks (block server, RGB) don't touch this wallet. No wallet sync first (2.31.1): the coins it
    // picks from what it already knows are checked unspent on the block server below; it syncs only when they aren't
    const pre = await this.instantListingFetch(o, l);
    lap('check');
    const { info, si, consignment, check, nft, roy } = pre;
    if (nft && !this.canNft) throw new Error('This MASKED build can\'t hold NFTs yet. Update MASKED, then try again.');
    // an NFT's files must come with its listing (its wallet refuses the NFT without them): checked before paying
    if (nft) listingMedia(l);
    if ((await this.ownOutpoints()).has(String(info.sellerOutpoint))) throw new Error('This is your own listing.');
    // pay: one confirmed coin covering the price, the seal and the fee
    // economy rates below 1 sat/vB are fine here: the fee is worked out below, not by the RGB engine (2.29.29)
    const rate = Math.max(BUY_FEE_MIN, Number(feeRate) || 1);
    // the size from the real scripts: the seller's coin, the buyer's coins; commitment, payout, seal, change
    const feeFor = (ins, change = true) => BigInt(Math.ceil(rate * txVbytes([info.sellerScript || P2TR_SCRIPT, ...ins], [OPRET_SCRIPT, info.payoutScript || P2TR_SCRIPT, P2TR_SCRIPT, ...(change ? [P2TR_SCRIPT] : []), ...(roy ? [roy.script] : [])])));
    const perInput = feeFor([P2TR_SCRIPT, P2TR_SCRIPT]) - feeFor([P2TR_SCRIPT]);
    const base = o.priceSats + BigInt(INSTANT_SEAL_SATS);
    // confirmed coins first; change from this wallet's last trade too, and several coins if one isn't enough. From
    // what the wallet knows, each checked unspent on the block server (at once); a sync only if that isn't enough
    let { all, confirmed } = await this.btcCoins({ skipSync: true });
    let pay = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT]), perInput);
    const unspent = async (p) => !!p && (await Promise.all(p.coins.map((c) => { const [t, v] = String(c.outpoint).split(':'); return this.outspend(t, v).then((x) => !x?.spent).catch(() => false); }))).every(Boolean);
    if (!(await unspent(pay))) {
      onStep(`Checking your bitcoin on ${hostOf(this.indexer)}…`);
      await this.wallet.sync(online);
      ({ all, confirmed } = await this.btcCoins({ skipSync: true }));
      pay = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT]), perInput);
      ms.synced = 1;
    }
    lap('coins');
    if (!pay) {
      // what the wallet saw, so a shortfall can be told from a coin it can't see yet
      const seen = all.filter((c) => !c.is_spent).map((c) => Number(c.txout?.value ?? 0)).sort((a, b) => b - a);
      const held = this.justSpent().size;
      throw new Error(`Your RGB wallet needs ${(base + feeFor([P2TR_SCRIPT])).toLocaleString('en-US')} sats in bitcoin for this. Tap Add Bitcoin under RGB balance on Home. (It sees ${seen.length ? `${seen.length} coin${seen.length === 1 ? '' : 's'}: ${seen.slice(0, 5).map((v) => v.toLocaleString('en-US')).join(', ')} sats` : 'no coin'}, ${confirmed.length} confirmed${held ? `; ${held} just spent by this wallet` : ''}.)`);
    }
    // the coins' transactions (block server) while the wallet makes the invoice for the tokens
    const [bis, r] = await Promise.all([Promise.all(pay.coins.map((c) => this.outpointInfo(c.outpoint))), this.onchainReceive({ assetId: null, amount: nft ? 0 : Number(o.amount), durationSeconds: 86400, witness: true })]);
    lap('invoice');
    const seal = this.lib.WasmWallet.witnessSealScript(r.invoice);
    const paid = bis.reduce((t, b) => t + BigInt(b.sats), 0n);
    let change = paid - base - feeFor(bis.map((b) => b.script));
    // change too small to keep: no change output (a smaller transaction); what's left goes to the fee
    if (change < 546n) change = 0n;
    if (paid - base - feeFor(bis.map((b) => b.script), change > 0n) < 0n) throw new Error('Not enough bitcoin for the price and the network fee.');
    const inputs = pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: bis[k].sats, script: bis[k].script, tx: bis[k].tx }));
    // the seller's transaction too: the engine signs only with the previous transaction of every input in hand
    let unsigned = this.lib.WasmWallet.presignedBuyPsbt(String(l.psbt), inputs, seal, change > 0n ? { script: await this.ownScript(), sats: Number(change) } : null, si.tx || null);
    // the royalty's output, last: the seller's signature covers its input and output 1 only (SIGHASH_SINGLE), and the
    // final check below (the seller's signature against the whole transaction) refuses anything that broke it
    if (roy) unsigned = (/** @type {any} */ (this).royaltyOutput || withOutput)(unsigned, roy.script, roy.sats);
    const signed = this.sign(unsigned);
    const txHex = l.cosign ? this.lib.WasmWallet.psbtExtractHexCosigned(signed) : this.extractHex(signed);
    const txid = l.cosign ? this.lib.WasmWallet.checkCosignedPartial(String(l.psbt), txHex, seal) : this.lib.WasmWallet.checkPresignedFinal(String(l.psbt), txHex, seal);
    this.journalAdd(`${txid}:2`); // the bought asset's output, protected from sweeps before anything goes out (M-01)
    const completed = this.lib.WasmWallet.completePresignedConsignment(consignment, info.templateTxid, txHex);
    check(completed, txid);
    lap('sign');
    if (l.cosign) {
      // the launchpad adds its signature and sends it while the claim holds: kept until a block server has it, then
      // the NFT's transfer is handed to this wallet with the whole transaction (instantPost). Nothing goes out here
      store.set(o.offerId, { role: 'buyer', cosign: true, assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats), recipientId: r.recipientId, invoice: r.invoice, txid, partialHex: txHex, consignment: b64(consignment), templateTxid: String(info.templateTxid), ...(nft ? { media: listingMedia(l) } : {}), posted: false, at: Date.now() });
      this.expectPurchases([...this.purchases, r.recipientId]);
      // its coins are taken: a second claim right after pays with others (the first goes out in a moment)
      this.spentNow(pay.coins.map((c) => c.outpoint));
      await this.save();
      console.info('[MASKED] Co-signed claim signed', { totalMs: Date.now() - t0, ...ms });
      return { txid, cosign: { tx: txHex } };
    }
    // kept with the purchase: if a server drops it, a refresh sends it again; the wallet only expects the tokens
    // once a block server has the transaction
    store.set(o.offerId, { role: 'buyer', assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats), recipientId: r.recipientId, invoice: r.invoice, txid, txHex, completed: b64(completed), ...(nft ? { media: listingMedia(l) } : {}), posted: false, at: Date.now() });
    this.expectPurchases([...this.purchases, r.recipientId]);
    onStep('Sending the purchase to the Bitcoin network…');
    try { await this.broadcastAll(txHex, txid); this.spentNow(pay.coins.map((c) => c.outpoint)); } catch (err) {
      const why = String(err?.message || err);
      if (/no block server accepted it/.test(why)) {
        store.set(o.offerId, { ...store.get(o.offerId), failed: why, completed: undefined, txHex: undefined, at: Date.now() });
        throw new Error(`This listing can't be bought any more: the network refused the purchase (${why.split(': ').slice(1).join(': ').slice(0, 90)}). Nothing was paid.`);
      }
      throw err; // a network problem: kept, and sent again on the next refresh
    }
    lap('broadcast');
    // in a sweep, the wallet learns at once that its coins are spent, and the purchase's change: the next buy can
    // spend that change (it waits for the block server to have this purchase first, a few seconds; before, the next
    // buy found no coin at all when the RGB balance had only one: "Bought 1 of 3"). A single buy doesn't wait: the
    // wallet's next refresh learns the same (2.31.1)
    if (!quick) {
      await this.waitKnown(txid, 15_000);
      try { await this.wallet.sync(online); } catch { /* the next refresh */ }
    }
    await this.instantPost(o.offerId, store, { justSent: true }).catch(() => false); // retried on refresh if it didn't get through
    await this.save();
    lap('handOver');
    console.info('[MASKED] Instant buy', { totalMs: Date.now() - t0, ...ms });
    return { txid };
  }
  /** Can this RGB engine mint a launchpad NFT in its claim (2.32.1)? */
  get canClaimMint() {
    return this.canCosign && ['udaGenesisFor', 'adoptUdaGenesis', 'coloredAddress'].every((f) => typeof this.wallet?.[f] === 'function');
  }
  /** Can this build mint a token-gift claim (co-seal an RGB20 onto the NFT in one transaction, via the cosign path)? */
  get canClaimMintGift() { return this.canClaimMint && this.canCosign; }
  /** …and one that takes several of the launchpad's per-NFT gift coins at once (an engine with the combined claim). */
  get canClaimMintGiftCombined() {
    const W = this.lib.WasmWallet;
    return this.canClaimMintGift && ['presignedCombinedClaim', 'checkCosignedCombinedPartial', 'psbtExtractHexCosignedCombined'].every((f) => typeof W?.[f] === 'function');
  }
  /** A gift claim's NFTs, checked: each recipe and its files, on the output `vout(i)` this wallet makes for it. */
  giftNftsChecked(list, vout) {
    const nfts = list.map((x, i) => {
      const r = x.recipe || {};
      if (!/^[A-Z0-9]{1,8}$/.test(String(r.ticker || '')) || !String(r.name || '') || String(r.name).length > 60) throw new Error('The claim\'s NFT has no valid name or ticker.');
      if (!IMAGE_MIME.test(String(x.media?.mime || ''))) throw new Error('The claim\'s picture isn\'t an image.');
      const media = unb64(String(x.media.data || ''));
      if (!media.length || media.length > 2_000_000) throw new Error('The claim\'s picture is missing or too large.');
      const atts = (x.attachments || []).map((a) => ({ bytes: unb64(String(a.data || '')), mime: String(a.mime || '') }));
      if (atts.length > 20 || atts.some((a) => !a.bytes.length || a.bytes.length > 2_000_000 || !/^[a-z]+\/[a-z0-9.+-]+$/.test(a.mime))) throw new Error('The claim\'s files are not valid.');
      if (r.preview === true && typeof this.wallet.udaPreview !== 'function') throw new Error('This collection\'s NFTs carry their picture inside: update MASKED to the latest version to mint them.');
      if (Number(x.sealVout) !== vout(i)) throw new Error('The claim asks for an output MASKED doesn\'t make.');
      return { r, media, mime: String(x.media.mime), atts };
    });
    if (new Set(nfts.map((x) => x.r.name)).size !== nfts.length) throw new Error('The claim has the same NFT twice.');
    return nfts;
  }
  /**
   * A launchpad claim that co-seals a token gift (SIGNET-DRAFT). One transaction, built on the co-signed-sale path:
   * the launchpad's input is a pre-signed gift coin holding exactly `perNft` of an RGB20, its sats returning to the
   * escrow (output 1); this wallet receives `perNft` onto the NFT's seal (output 2) and mints the NFT's UDA there too;
   * the price goes to the launchpad (output 3). The launchpad co-signs the gift coin while the claim holds. The UDA
   * genesis needs no commitment (output 0 carries only the gift transfer), so the one opret is the gift's.
   */
  async mintClaimGift({ offerId, network, offer, listing, feeRate, onStep = (_t) => {} }, store) {
    if (Array.isArray(listing?.mint?.gift?.coins)) return this.mintClaimGiftCombined({ offerId, network, offer, listing, feeRate, onStep }, store);
    if (!this.canClaimMintGift) throw new Error('This MASKED build can\'t mint this collection\'s token yet. Update MASKED, then try again.');
    this.checkNet(network);
    const id = String(offerId);
    const price = BigInt(String(offer?.priceSats ?? ''));
    if (!(price > 0n)) throw new Error('The claim has no price.');
    const m = listing.mint, g = m.gift;
    if (!g?.assetId || !g.claimPsbt || !g.consignment) throw new Error('The claim\'s token gift is incomplete.');
    if (Number(g.sealVout) !== 2) throw new Error('The claim asks for an output MASKED doesn\'t make.');
    const perNft = Number(g.perNft);
    if (!(perNft >= 1)) throw new Error('The claim\'s token gift amount is not valid.');
    // the NFTs: the first rides on the token's seal (output 2, the proven co-seal), carrying all `units` of the token;
    // the rest mint on their own outputs 4, 5, … A single-NFT claim is just the n=1 case (one NFT on output 2).
    const list = Array.isArray(g.nfts) && g.nfts.length ? g.nfts : [{ recipe: m.recipe, media: m.media, attachments: m.attachments, sealVout: 2 }];
    const units = Number(g.units || perNft * list.length);
    if (units !== perNft * list.length) throw new Error('The claim\'s token gift amount does not match the NFTs.');
    const vout = (i) => (i === 0 ? 2 : 3 + i); // first NFT shares the token seal (output 2); extras at 4, 5, …
    const done = store.get(id);
    if (done?.mint && done.txid && !done.failed) {
      if (await this.knowsTx(done.txid)) return { txid: done.txid };
      if (done.partialHex && Date.now() - Number(done.at || 0) < 10 * 60_000) return { txid: done.txid, contracts: (done.batch || [{ assetId: done.assetId, genesis: done.genesis, files: done.files }]).map((x, i) => ({ kind: 'uda-genesis', assetId: x.assetId, name: String(done.names?.[i] || ''), txid: done.txid, vout: vout(i), genesis: x.genesis, files: x.files })), mint: { tx: done.partialHex, genesis: done.genesis || done.batch?.[0]?.genesis, ...(done.batch ? { geneses: done.batch.map((x) => x.genesis) } : {}) } };
      store.del?.(id);
    }
    // every NFT (recipe + files); the first on output 2 (co-sealed), the rest on outputs 4, 5, …
    const nfts = this.giftNftsChecked(list, vout);
    if (!(Number(g.sealSats) >= 330)) throw new Error('The claim asks for an output MASKED doesn\'t make.');
    if (BigInt(g.price?.sats ?? -1) !== price) throw new Error('The claim pays another amount than its price.');
    if (!/^[0-9a-f]{4,200}$/.test(String(g.price?.script || '')) || !/^[0-9a-f]{4,200}$/.test(String(g.back?.script || ''))) throw new Error('The claim\'s outputs are not valid.');
    const online = this.requireOnline();
    // the pre-signed gift coin (the launchpad's input): it exists, with the sats the claim returns to the escrow
    const ci = await this.outpointInfo(String(g.coin?.outpoint || ''));
    if (BigInt(ci.sats) !== BigInt(g.back.sats) || BigInt(g.coin.sats) !== BigInt(ci.sats)) throw new Error('The launchpad\'s gift coin doesn\'t match the claim.');
    // VERIFY(signet): cosignedListingInfo on the gift coin's pre-signed template (templateTxid, payout/seller scripts)
    let info;
    try { info = plain(this.lib.WasmWallet.cosignedListingInfo(String(g.claimPsbt))); } catch (e) { throw new Error(`The gift coin's listing does not check out: ${e?.message || e}`); }
    if (String(info.sellerOutpoint) !== String(g.coin.outpoint)) throw new Error('The launchpad\'s gift coin doesn\'t match the claim.');
    const premium = giftPremium(info, g.salePriceSats);
    const rate = Math.max(BUY_FEE_MIN, Number(feeRate) || 1);
    const seal = BigInt(Number(g.sealSats));
    const ownScript = await this.ownScript();
    const extras = nfts.length - 1; // extra NFTs on their own outputs (4, 5, …); the first rides on the token seal (2)
    // the token's seal: a witness receive onto a fresh address = output 2, shared with the first NFT (the proven co-seal).
    // First sight of the token can be AssetNotFound, so fall back to a receive-any invoice, as the engine does for sends.
    onStep('Preparing your token…');
    let rr;
    try { rr = await this.onchainReceive({ assetId: g.assetId, amount: units, durationSeconds: 86400, witness: true }); }
    catch (e) { if (!/AssetNotFound/i.test(String(e?.message || e))) throw e; rr = await this.onchainReceive({ assetId: null, amount: units, durationSeconds: 86400, witness: true }); }
    const sealScript = this.lib.WasmWallet.witnessSealScript(rr.invoice);
    // size: the gift coin (seller) + this wallet's coins; outputs opret, payout(1), seal(2), price(3), extra NFT seals, change
    const nftOuts = Array.from({ length: extras }, () => P2TR_SCRIPT);
    const feeFor = (ins, change = true) => BigInt(Math.ceil(rate * txVbytes([info.sellerScript || ci.script || P2TR_SCRIPT, ...ins], [OPRET_SCRIPT, info.payoutScript || g.back.script, P2TR_SCRIPT, g.price.script, ...nftOuts, ...(change ? [P2TR_SCRIPT] : [])])));
    const perInput = feeFor([P2TR_SCRIPT, P2TR_SCRIPT]) - feeFor([P2TR_SCRIPT]);
    const base = price + seal * (1n + BigInt(extras)) + premium; // token+first-NFT seal + extra NFT seals + the coin's payout over its own sats
    let { all, confirmed } = await this.btcCoins({ skipSync: true });
    let pay = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT]), perInput);
    const unspent = async (p) => !!p && (await Promise.all(p.coins.map((c) => { const [t, v] = String(c.outpoint).split(':'); return this.outspend(t, v).then((s) => !s?.spent).catch(() => false); }))).every(Boolean);
    if (!(await unspent(pay))) { await this.wallet.sync(online); ({ all, confirmed } = await this.btcCoins({ skipSync: true })); pay = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT]), perInput); }
    if (!pay) throw new Error(`Your RGB wallet needs ${(base + feeFor([P2TR_SCRIPT])).toLocaleString('en-US')} sats in bitcoin for this. Tap Add Bitcoin under RGB balance on Home.`);
    const bis = await Promise.all(pay.coins.map((c) => this.outpointInfo(c.outpoint)));
    const paid = bis.reduce((t, b) => t + BigInt(b.sats), 0n);
    let change = paid - base - feeFor(bis.map((b) => b.script));
    if (change < 546n) change = 0n;
    if (paid - base - feeFor(bis.map((b) => b.script), change > 0n) < 0n) throw new Error('Not enough bitcoin for the price and the network fee.');
    const inputs = pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: bis[k].sats, script: bis[k].script, tx: bis[k].tx }));
    onStep(nfts.length > 1 ? `Minting your ${nfts.length} NFTs…` : 'Minting your NFT…');
    // build on the pre-signed template: [opret, payout(output 1 -> escrow), seal(output 2) = token + first NFT]. Add the
    // price (output 3), the extra NFT seals (outputs 4, 5, …), and the change. SIGHASH_SINGLE covers the gift coin's input
    // and output 1 only, so later outputs are free.
    let unsigned = this.lib.WasmWallet.presignedBuyPsbt(String(g.claimPsbt), inputs, sealScript, null, ci.tx || null);
    unsigned = withOutput(unsigned, String(g.price.script), Number(g.price.sats));
    const nftScript = this.coloredScript(); // extra NFTs on the RGB side: a plain bitcoin output could never take them in
    for (let i = 0; i < extras; i++) unsigned = withOutput(unsigned, nftScript, Number(seal));
    if (change > 0n) unsigned = withOutput(unsigned, ownScript, Number(change));
    const txid = String(this.lib.WasmWallet.psbtTxid(unsigned));
    // mint each NFT's UDA: the first onto output 2 (the token seal), the rest onto outputs 4, 5, …; UDA genesis needs no commitment
    const minted = nfts.map(({ r, media, mime, atts }, i) => {
      const args = [String(r.ticker), String(r.name), r.details == null || r.details === '' ? undefined : String(r.details), Number(r.precision) || 0, media, mime, atts, txid, vout(i)];
      const gg = r.preview === true ? this.wallet.udaGenesisFor(...args, true) : this.wallet.udaGenesisFor(...args);
      return { assetId: String(gg.assetId), genesis: b64(gg.consignment), files: [b64(media), ...atts.map((a) => b64(a.bytes))] };
    });
    const partialHex = this.lib.WasmWallet.psbtExtractHexCosigned(this.sign(unsigned));
    // the launchpad co-signs the gift coin; checkCosignedPartial refuses a transaction that broke the pre-signed output
    const checkTxid = this.lib.WasmWallet.checkCosignedPartial(String(g.claimPsbt), partialHex, sealScript);
    if (String(checkTxid) !== txid) throw new Error('The gift claim\'s transaction did not check out.');
    // the completed gift transfer (base64 consignment -> bytes), kept so this wallet receives the token once it is out
    this.lib.WasmWallet.completePresignedConsignment(unb64(String(g.consignment)), String(info.templateTxid), partialHex);
    const first = minted[0];
    this.journalAdd(minted.map((_, i) => `${txid}:${vout(i)}`));
    // the token on output 2 (shared with the first NFT) is accepted the same way a bought instant listing is: the completed
    // consignment is posted to this wallet's own gift invoice (postOwnV1) and the refresh takes it in, matching the
    // pre-signed seal without a derived blinding (expectPurchases). The NFTs are adopted separately (e.batch, idempotent).
    this.expectPurchases([...this.purchases, String(rr.recipientId)]);
    const giftAccept = { consignment: String(g.consignment), templateTxid: String(info.templateTxid), sealScript, assetId: String(g.assetId || '') };
    store.set(id, { role: 'buyer', mint: true, gift: true, assetId: first.assetId, amount: String(nfts.length), priceSats: String(price), txid, partialHex,
      ...(minted.length > 1 ? { batch: minted, assetIds: minted.map((x) => x.assetId) } : { genesis: first.genesis, files: first.files }),
      names: nfts.map((x) => String(x.r.name)), giftRecipientId: String(rr.recipientId), giftInvoice: String(rr.invoice), giftAccept, extrasColored: true, posted: false, at: Date.now() });
    this.spentNow(pay.coins.map((c) => c.outpoint));
    await this.save();
    const contracts = minted.map((x, i) => ({ kind: 'uda-genesis', assetId: x.assetId, name: String(nfts[i].r.name), txid, vout: vout(i), genesis: x.genesis, files: x.files }));
    return { txid, assetId: first.assetId, ...(minted.length > 1 ? { assetIds: minted.map((x) => x.assetId) } : {}), mint: { tx: partialHex, genesis: first.genesis, ...(minted.length > 1 ? { geneses: minted.map((x) => x.genesis) } : {}) }, contracts };
  }
  /**
   * A gift claim of k NFTs that takes k of the launchpad's per-NFT gift coins (2 to COMBINED_MAX), every coin's token
   * onto the one seal at output 2, which the first NFT shares (the proven co-seal); one pool size at the launchpad.
   * Layout (the engine's combined claim): inputs [this wallet's, coin 0, this wallet's, coin 1, coin 2, …, more of
   * this wallet's]; outputs [commitment, payout 0, seal, payout 1, …, payout k-1, price, extra NFTs, change]. The
   * launchpad's signatures are withheld until it co-signs, so a coin can't be spent outside the checked claim.
   */
  async mintClaimGiftCombined({ offerId, network, offer, listing, feeRate, onStep = (_t) => {} }, store) {
    if (!this.canClaimMintGiftCombined) throw new Error('This MASKED build can\'t mint this collection\'s token yet. Update MASKED, then try again.');
    this.checkNet(network);
    const id = String(offerId);
    const price = BigInt(String(offer?.priceSats ?? ''));
    if (!(price > 0n)) throw new Error('The claim has no price.');
    const m = listing.mint, g = m.gift;
    const coins = Array.isArray(g?.coins) ? g.coins : [];
    const n = coins.length;
    if (!g?.assetId || n < 2 || n > COMBINED_MAX || coins.some((c) => !c?.claimPsbt || !c?.consignment || !c?.outpoint)) throw new Error('The claim\'s token gift is incomplete.');
    if (new Set(coins.map((c) => String(c.outpoint))).size !== n) throw new Error('The claim\'s token gift is incomplete.');
    if (Number(g.sealVout) !== 2 || !(Number(g.sealSats) >= 330)) throw new Error('The claim asks for an output MASKED doesn\'t make.');
    const perNft = Number(g.perNft), units = Number(g.units);
    if (!(perNft >= 1) || units !== perNft * n) throw new Error('The claim\'s token gift amount is not valid.');
    const list = Array.isArray(g.nfts) ? g.nfts : [];
    if (list.length !== n) throw new Error('The claim\'s token gift amount does not match the NFTs.');
    const vout = (i) => (i === 0 ? 2 : n + 2 + i); // the first NFT shares the seal; extras after the price
    const done = store.get(id);
    if (done?.mint && done.txid && !done.failed) {
      if (await this.knowsTx(done.txid)) return { txid: done.txid };
      if (done.partialHex && Date.now() - Number(done.at || 0) < 10 * 60_000) return { txid: done.txid, contracts: (done.batch || []).map((x, i) => ({ kind: 'uda-genesis', assetId: x.assetId, name: String(done.names?.[i] || ''), txid: done.txid, vout: vout(i), genesis: x.genesis, files: x.files })), mint: { tx: done.partialHex, genesis: done.batch?.[0]?.genesis, geneses: (done.batch || []).map((x) => x.genesis) } };
      store.del?.(id);
    }
    const nfts = this.giftNftsChecked(list, vout);
    if (BigInt(g.price?.sats ?? -1) !== price) throw new Error('The claim pays another amount than its price.');
    if (!/^[0-9a-f]{4,200}$/.test(String(g.price?.script || ''))) throw new Error('The claim\'s outputs are not valid.');
    const online = this.requireOnline();
    // each coin: on chain with its sats, and its template names it (the engine checks the token on each when combining)
    const infos = [];
    for (const c of coins) {
      const ci = await this.outpointInfo(String(c.outpoint));
      if (BigInt(ci.sats) !== BigInt(c.sats)) throw new Error('The launchpad\'s gift coin doesn\'t match the claim.');
      let info;
      try { info = plain(this.lib.WasmWallet.cosignedListingInfo(String(c.claimPsbt))); } catch (e) { throw new Error(`The gift coin's listing does not check out: ${e?.message || e}`); }
      if (String(info.sellerOutpoint) !== String(c.outpoint)) throw new Error('The launchpad\'s gift coin doesn\'t match the claim.');
      giftPremium(info, c.salePriceSats);
      infos.push({ info, tx: ci.tx || null });
    }
    const rate = Math.max(BUY_FEE_MIN, Number(feeRate) || 1);
    const seal = BigInt(Number(g.sealSats));
    const ownScript = await this.ownScript();
    const extras = n - 1;
    onStep('Preparing your token…');
    let rr;
    try { rr = await this.onchainReceive({ assetId: g.assetId, amount: units, durationSeconds: 86400, witness: true }); }
    catch (e) { if (!/AssetNotFound/i.test(String(e?.message || e))) throw e; rr = await this.onchainReceive({ assetId: null, amount: units, durationSeconds: 86400, witness: true }); }
    const sealScript = this.lib.WasmWallet.witnessSealScript(rr.invoice);
    // size from the real scripts: every coin and this wallet's inputs; the commitment, payouts, seal, price, NFTs, change
    const sellers = infos.map((x) => x.info.sellerScript || P2TR_SCRIPT), payouts = infos.map((x) => x.info.payoutScript || P2TR_SCRIPT);
    const nftOuts = Array.from({ length: extras }, () => P2TR_SCRIPT);
    const feeFor = (ins, change = true) => BigInt(Math.ceil(rate * txVbytes([...sellers, ...ins], [OPRET_SCRIPT, ...payouts, P2TR_SCRIPT, String(g.price.script), ...nftOuts, ...(change ? [P2TR_SCRIPT] : [])])));
    const perInput = feeFor([P2TR_SCRIPT, P2TR_SCRIPT, P2TR_SCRIPT]) - feeFor([P2TR_SCRIPT, P2TR_SCRIPT]);
    // this wallet pays: the price, the seal and the extra NFTs' outputs, and each coin's sale price (payout - coin)
    const salePrices = infos.reduce((t, x) => t + BigInt(x.info.payoutSats) - BigInt(x.info.sellerSats), 0n);
    const base = price + seal * BigInt(n) + salePrices;
    let { all, confirmed } = await this.btcCoins({ skipSync: true });
    const pick = () => {
      let p = payCoinsForCombined(confirmed, all, base + feeFor([P2TR_SCRIPT, P2TR_SCRIPT]), perInput);
      // input 2 must be this wallet's (output 2 is the seal): with one coin that covers it all, a spare empty RGB output
      // of this wallet is the second, as a combined purchase does
      if (!p) {
        const one = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT, P2TR_SCRIPT]), perInput);
        const spare = [...(this.spareOutputs() || [])].filter((op) => !this.reserved.has(op) && !this.justSpent().has(op));
        if (one?.coins?.length === 1 && spare.length >= 1) p = { coins: [one.coins[0], { outpoint: spare[0], sats: '0' }], total: BigInt(String(one.coins[0].sats)) };
      }
      return p;
    };
    let pay = pick();
    const unspent = async (p) => !!p && (await Promise.all(p.coins.map((c) => { const [t, v] = String(c.outpoint).split(':'); return this.outspend(t, v).then((s) => !s?.spent).catch(() => false); }))).every(Boolean);
    if (!(await unspent(pay))) { await this.wallet.sync(online); ({ all, confirmed } = await this.btcCoins({ skipSync: true })); pay = pick(); }
    if (!pay) throw new Error(`Your RGB wallet needs ${(base + feeFor([P2TR_SCRIPT, P2TR_SCRIPT])).toLocaleString('en-US')} sats in bitcoin, in two coins or more, for this. Tap Add Bitcoin under RGB balance on Home.`);
    const bis = await Promise.all(pay.coins.map((c) => this.outpointInfo(c.outpoint)));
    const paid = bis.reduce((t, b) => t + BigInt(b.sats), 0n);
    let change = paid - base - feeFor(bis.map((b) => b.script));
    if (change < 546n) change = 0n;
    if (paid - base - feeFor(bis.map((b) => b.script), change > 0n) < 0n) throw new Error('Not enough bitcoin for the price and the network fee.');
    const inputs = pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: bis[k].sats, script: bis[k].script, tx: bis[k].tx }));
    onStep(`Minting your ${n} NFTs…`);
    const nftScript = this.coloredScript(); // extra NFTs on the RGB side: a plain bitcoin output could never take them in
    const outputs = [{ script: String(g.price.script), sats: Number(price) }, ...nftOuts.map(() => ({ script: nftScript, sats: Number(seal) })), ...(change > 0n ? [{ script: ownScript, sats: Number(change) }] : [])];
    const templates = coins.map((c) => String(c.claimPsbt));
    const res = this.lib.WasmWallet.presignedCombinedClaim(templates, coins.map((c) => unb64(String(c.consignment))), inputs, sealScript, outputs, infos.map((x) => x.tx));
    const txid = String(res.txid);
    const minted = nfts.map(({ r, media, mime, atts }, i) => {
      const args = [String(r.ticker), String(r.name), r.details == null || r.details === '' ? undefined : String(r.details), Number(r.precision) || 0, media, mime, atts, txid, vout(i)];
      const gg = r.preview === true ? this.wallet.udaGenesisFor(...args, true) : this.wallet.udaGenesisFor(...args);
      return { assetId: String(gg.assetId), genesis: b64(gg.consignment), files: [b64(media), ...atts.map((a) => b64(a.bytes))] };
    });
    const partialHex = this.lib.WasmWallet.psbtExtractHexCosignedCombined(this.sign(String(res.psbt)), n);
    // the launchpad co-signs every coin; this refuses a transaction that broke any coin's pre-signed output
    if (String(this.lib.WasmWallet.checkCosignedCombinedPartial(templates, partialHex, sealScript)) !== txid) throw new Error('The gift claim\'s transaction did not check out.');
    const consignment = Uint8Array.from(res.consignment);
    this.lib.WasmWallet.completePresignedConsignment(consignment, txid, partialHex);
    this.journalAdd(minted.map((_, i) => `${txid}:${vout(i)}`));
    // the token (every coin's, on output 2) is taken in like a single gift: the combined consignment posted to this
    // wallet's own invoice once the claim is out (instantPost, before the NFTs: output 2 is the receive's)
    this.expectPurchases([...this.purchases, String(rr.recipientId)]);
    const giftAccept = { consignment: b64(consignment), templateTxid: txid, sealScript, assetId: String(g.assetId || '') };
    store.set(id, { role: 'buyer', mint: true, gift: true, assetId: minted[0].assetId, amount: String(n), priceSats: String(price), txid, partialHex,
      batch: minted, assetIds: minted.map((x) => x.assetId),
      names: nfts.map((x) => String(x.r.name)), giftRecipientId: String(rr.recipientId), giftInvoice: String(rr.invoice), giftAccept, extrasColored: true, posted: false, at: Date.now() });
    this.spentNow(pay.coins.map((c) => c.outpoint));
    await this.save();
    const contracts = minted.map((x, i) => ({ kind: 'uda-genesis', assetId: x.assetId, name: String(nfts[i].r.name), txid, vout: vout(i), genesis: x.genesis, files: x.files }));
    return { txid, assetId: minted[0].assetId, assetIds: minted.map((x) => x.assetId), mint: { tx: partialHex, genesis: minted[0].genesis, geneses: minted.map((x) => x.genesis) }, contracts };
  }
  /**
   * A launchpad claim minted by this wallet (2.32.1): the launchpad sends the NFT's recipe (its picture, attachments,
   * name, traits) and the claim's outputs; MASKED builds the claim's transaction (its coins, the launchpad's claim
   * coin, the price, the coin back, an output of its own for the NFT), mints the NFT onto that output, signs its part
   * and hands both to the launchpad, which checks them and adds the last signature while the claim holds. Nothing goes
   * out here. Once the transaction is out, instantPost takes the NFT in.
   */
  async mintClaim({ offerId, network, offer, listing, feeRate, onStep = (_t) => {} }, store) {
    if (!this.canClaimMint) throw new Error('This MASKED build can\'t complete this claim yet. Update MASKED, then try again.');
    this.checkNet(network);
    const id = String(offerId);
    const price = BigInt(String(offer?.priceSats ?? ''));
    if (!(price > 0n)) throw new Error('The claim has no price.');
    const done = store.get(id);
    if (done?.mint && done.txid && !done.failed) {
      if (await this.knowsTx(done.txid)) return { txid: done.txid };
      if (done.partialHex && Date.now() - Number(done.at || 0) < 10 * 60_000) return { txid: done.txid, contracts: (done.batch || [{ assetId: done.assetId, genesis: done.genesis, files: done.files }]).map((x, i) => ({ kind: 'uda-genesis', assetId: x.assetId, name: String(done.names?.[i] || ''), txid: done.txid, vout: 3 + i, genesis: x.genesis, files: x.files })), mint: { tx: done.partialHex, genesis: done.genesis || done.batch?.[0]?.genesis, ...(done.batch ? { geneses: done.batch.map((x) => x.genesis) } : {}) } };
      store.del?.(id);
    }
    const m = listing.mint;
    try { console.info('[MASKED] claim path', { gift: !!m.gift, offerId: id }); } catch { /* no console */ }
    // token gift (SIGNET-DRAFT): a claim that co-seals an RGB20 allocation onto the NFT, minted in one transaction via
    // the co-signed-sale path (the launchpad's input is a pre-signed gift coin). Its layout differs from a plain claim.
    if (m.gift) return this.mintClaimGift({ offerId, network, offer, listing, feeRate, onStep }, store);
    // one NFT, or a batch (2.32.2): several NFTs, each on its own output (3, 4, 5…) of the one transaction
    const list = Array.isArray(m.nfts) && m.nfts.length ? m.nfts : [{ recipe: m.recipe, media: m.media, attachments: m.attachments, sealVout: m.sealVout }];
    if (list.length > MINT_BATCH_MAX) throw new Error(`A claim mints ${MINT_BATCH_MAX} NFTs at most.`);
    const nfts = list.map((x, i) => {
      const r = x.recipe || {};
      if (!/^[A-Z0-9]{1,8}$/.test(String(r.ticker || '')) || !String(r.name || '') || String(r.name).length > 60) throw new Error('The claim\'s NFT has no valid name or ticker.');
      if (!IMAGE_MIME.test(String(x.media?.mime || ''))) throw new Error('The claim\'s picture isn\'t an image.');
      const media = unb64(String(x.media.data || ''));
      if (!media.length || media.length > 2_000_000) throw new Error('The claim\'s picture is missing or too large.');
      const atts = (x.attachments || []).map((a) => ({ bytes: unb64(String(a.data || '')), mime: String(a.mime || '') }));
      if (atts.length > 20 || atts.some((a) => !a.bytes.length || a.bytes.length > 2_000_000 || !/^[a-z]+\/[a-z0-9.+-]+$/.test(a.mime))) throw new Error('The claim\'s files are not valid.');
      if (Number(x.sealVout) !== 3 + i) throw new Error('The claim asks for an output MASKED doesn\'t make.');
      return { r, media, mime: String(x.media.mime), atts };
    });
    if (new Set(nfts.map((x) => x.r.name)).size !== nfts.length) throw new Error('The claim has the same NFT twice.');
    if (!(Number(m.sealSats) >= 330)) throw new Error('The claim asks for an output MASKED doesn\'t make.');
    if (BigInt(m.payout?.sats ?? -1) !== price) throw new Error('The claim pays another amount than its price.');
    if (!/^[0-9a-f]{4,200}$/.test(String(m.payout?.script || '')) || !/^[0-9a-f]{4,200}$/.test(String(m.back?.script || ''))) throw new Error('The claim\'s outputs are not valid.');
    onStep(`Checking the claim on ${hostOf(this.indexer)}…`);
    // the launchpad's claim coin: it exists, with the amount the claim gives back
    const ci = await this.outpointInfo(String(m.coin?.outpoint || ''));
    if (BigInt(ci.sats) !== BigInt(m.back.sats) || ci.script !== String(m.coin.script)) throw new Error('The launchpad\'s claim coin doesn\'t match the claim.');
    const online = this.requireOnline();
    const seal = BigInt(m.sealSats);
    const rate = Math.max(BUY_FEE_MIN, Number(feeRate) || 1);
    const seals = nfts.map(() => P2TR_SCRIPT);
    const feeFor = (ins, change = true) => BigInt(Math.ceil(rate * txVbytes([...ins, ci.script], [OPRET_SCRIPT, m.payout.script, m.back.script, ...seals, ...(change ? [P2TR_SCRIPT] : [])])));
    const perInput = feeFor([P2TR_SCRIPT, P2TR_SCRIPT]) - feeFor([P2TR_SCRIPT]);
    const base = price + seal * BigInt(nfts.length);
    let { all, confirmed } = await this.btcCoins({ skipSync: true });
    let pay = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT]), perInput);
    const unspent = async (p) => !!p && (await Promise.all(p.coins.map((c) => { const [t, v] = String(c.outpoint).split(':'); return this.outspend(t, v).then((x) => !x?.spent).catch(() => false); }))).every(Boolean);
    if (!(await unspent(pay))) {
      await this.wallet.sync(online);
      ({ all, confirmed } = await this.btcCoins({ skipSync: true }));
      pay = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT]), perInput);
    }
    if (!pay) throw new Error(`Your RGB wallet needs ${(base + feeFor([P2TR_SCRIPT])).toLocaleString('en-US')} sats in bitcoin for this. Tap Add Bitcoin under RGB balance on Home.`);
    const bis = await Promise.all(pay.coins.map((c) => this.outpointInfo(c.outpoint)));
    const paid = bis.reduce((t, b) => t + BigInt(b.sats), 0n);
    let change = paid - base - feeFor(bis.map((b) => b.script));
    if (change < 546n) change = 0n;
    if (paid - base - feeFor(bis.map((b) => b.script), change > 0n) < 0n) throw new Error('Not enough bitcoin for the price and the network fee.');
    // the NFT's output: an address of this wallet's RGB side, so it's its own once the transaction is out
    const net = this.net === 'Mainnet' ? btc.NETWORK : btc.TEST_NETWORK;
    const sealScript = hex.encode(btc.OutScript.encode(btc.Address(net).decode(String(this.wallet.coloredAddress()))));
    // inputs: one coin of this wallet, then the launchpad's claim coin (input 1, signed by the launchpad last), then the rest
    const mine = pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: bis[k].sats, script: bis[k].script, tx: bis[k].tx }));
    const inputs = [mine[0], { outpoint: String(m.coin.outpoint), sats: ci.sats, script: ci.script, tx: ci.tx }, ...mine.slice(1)];
    const outs = [{ script: m.payout.script, sats: Number(price) }, { script: m.back.script, sats: Number(m.back.sats) }, ...nfts.map(() => ({ script: sealScript, sats: Number(seal) })), ...(change > 0n ? [{ script: await this.ownScript(), sats: Number(change) }] : [])];
    const unsigned = this.lib.WasmWallet.newSwapPsbt(inputs, outs);
    const txid = String(this.lib.WasmWallet.psbtTxid(unsigned));
    onStep(nfts.length > 1 ? `Minting your ${nfts.length} NFTs…` : 'Minting your NFT…');
    // a collection whose NFTs carry their picture inside their contract (RGB21 preview): this engine must put it there
    // (2.32.14), else the launchpad's check refuses the NFT and nothing is paid; say so before anything is signed
    if (nfts.some(({ r }) => r.preview === true) && typeof this.wallet.udaPreview !== 'function') throw new Error('This collection\'s NFTs carry their picture inside: update MASKED to the latest version to mint them.');
    const minted = nfts.map(({ r, media, mime, atts }, i) => {
      const args = [String(r.ticker), String(r.name), r.details == null || r.details === '' ? undefined : String(r.details), Number(r.precision) || 0, media, mime, atts, txid, 3 + i];
      const g = r.preview === true ? this.wallet.udaGenesisFor(...args, true) : this.wallet.udaGenesisFor(...args);
      return { assetId: String(g.assetId), genesis: b64(g.consignment), files: [b64(media), ...atts.map((a) => b64(a.bytes))] };
    });
    const partialHex = this.lib.WasmWallet.psbtExtractHexCosigned(this.sign(unsigned));
    const [first] = minted;
    store.set(id, {
      role: 'buyer', mint: true, assetId: first.assetId, amount: String(minted.length), priceSats: String(price), txid, partialHex,
      ...(minted.length > 1 ? { batch: minted, assetIds: minted.map((x) => x.assetId) } : { genesis: first.genesis, files: first.files }),
      names: nfts.map((x) => String(x.r.name)),
      posted: false, at: Date.now(),
    });
    // its coins are taken: a second claim right after pays with others
    this.spentNow(pay.coins.map((c) => c.outpoint));
    await this.save();
    // each NFT's contract, for the wallet's contract vault: saved there before the claim goes to the launchpad
    const contracts = minted.map((x, i) => ({ kind: 'uda-genesis', assetId: x.assetId, name: String(nfts[i].r.name), txid, vout: 3 + i, genesis: x.genesis, files: x.files }));
    this.journalAdd(contracts.map((c) => `${txid}:${c.vout}`));
    return { txid, assetId: first.assetId, ...(minted.length > 1 ? { assetIds: minted.map((x) => x.assetId) } : {}), mint: { tx: partialHex, genesis: first.genesis, ...(minted.length > 1 ? { geneses: minted.map((x) => x.genesis) } : {}) }, contracts };
  }
  /** Can this RGB engine complete co-signed launchpad claims (the seller signs last; 2.32)? */
  get canCosign() { return this.canPresign && ['cosignedListingInfo', 'psbtExtractHexCosigned', 'checkCosignedPartial'].every((f) => typeof this.lib.WasmWallet?.[f] === 'function'); }
  /** Can this RGB engine buy several Instant listings in one transaction (2.30)? */
  get canCombine() { return this.canPresign && typeof this.lib.WasmWallet?.presignedCombinedBuy === 'function' && typeof this.lib.WasmWallet?.checkPresignedCombinedFinal === 'function'; }
  /**
   * Buyer: 2 to COMBINED_MAX Instant listings of one token in one transaction (about 100 vB per extra listing
   * instead of a whole purchase each). Every listing is checked like a single purchase, and the combined transfer
   * too (every listing's tokens on the one seal). Returns `{ txid, offerIds }`, or `{ notPaid: why }` when it can't
   * combine them (one coin only, a listing gone, an older engine…): nothing was paid, and the caller buys them one
   * by one. Throws only once the purchase may have gone out (kept, and sent again on the next refresh).
   */
  async instantBuyCombined({ items, network, feeRate, onStep = (_t) => {} }, store) {
    this.requirePresign(); this.checkNet(network);
    const notPaid = (why) => { const w = String(why?.message || why); try { console.info('[MASKED] Combined buy not possible, buying one by one:', w); } catch { /* no console */ } return { notPaid: w }; };
    if (!this.canCombine) return notPaid('This RGB engine buys listings one at a time.');
    if (!Array.isArray(items) || items.length < 2 || items.length > COMBINED_MAX) return notPaid(`A combined purchase takes 2 to ${COMBINED_MAX} listings.`);
    let os, checked, pay, bis, r, seal, prices, total, change, templates, txHex, txid, completed;
    try {
      os = items.map((x) => readOffer(x.offer, x.offerId));
      if (os.some((o) => o.state && o.state !== 'OPEN')) return notPaid('A listing is not open any more.');
      // a listing with a royalty (2.32.17) is bought on its own, with the royalty's output
      if (items.some((x) => x.listing?.royalty)) return notPaid('A listing with a royalty is bought on its own.');
      if (new Set(os.map((o) => o.assetId)).size !== 1) return notPaid('A combined purchase is for one token.');
      if (new Set(os.map((o) => o.offerId)).size !== os.length) return notPaid('The same listing twice.');
      // one of them bought before from this wallet: one by one, which finds that purchase
      if (os.some((o) => { const d = store.get(o.offerId); return d?.txid && !d.failed; })) return notPaid('Bought before.');
      const online = this.requireOnline();
      onStep(`Checking your bitcoin on ${hostOf(this.indexer)}…`);
      await this.wallet.sync(online);
      checked = [];
      for (let k = 0; k < os.length; k++) {
        onStep(`Checking listing ${k + 1} of ${os.length}…`);
        checked.push(await this.instantListingChecked(os[k], items[k].listing || {}));
      }
      if (new Set(checked.map((c) => String(c.info.sellerOutpoint))).size !== checked.length) return notPaid('Two listings sell the same output.');
      // the size from the real scripts: every seller's coin and the buyer's; the commitment, every payout, the seal, change
      const rate = Math.max(BUY_FEE_MIN, Number(feeRate) || 1);
      const sellers = checked.map((c) => c.info.sellerScript || P2TR_SCRIPT), payouts = checked.map((c) => c.info.payoutScript || P2TR_SCRIPT);
      const feeFor = (ins, withChange = true) => BigInt(Math.ceil(rate * txVbytes([...sellers, ...ins], [OPRET_SCRIPT, ...payouts, P2TR_SCRIPT, ...(withChange ? [P2TR_SCRIPT] : [])])));
      const perInput = feeFor([P2TR_SCRIPT, P2TR_SCRIPT, P2TR_SCRIPT]) - feeFor([P2TR_SCRIPT, P2TR_SCRIPT]);
      prices = os.reduce((t, o) => t + o.priceSats, 0n);
      total = os.reduce((t, o) => t + o.amount, 0n);
      const base = prices + BigInt(INSTANT_SEAL_SATS);
      const { all, confirmed } = await this.btcCoins();
      pay = payCoinsForCombined(confirmed, all, base + feeFor([P2TR_SCRIPT, P2TR_SCRIPT]), perInput);
      // a combined purchase needs two coins of the buyer's (the seal is output 2, so input 2 is the buyer's). With one
      // coin that covers everything, a spare empty RGB output of this wallet is the second: its few sats come back in
      // the change (2.31.1; before, three listings with one coin went as three transactions)
      if (!pay) {
        const one = payCoinsFor(confirmed, all, base + feeFor([P2TR_SCRIPT, P2TR_SCRIPT]), perInput);
        const spare = [...(this.spareOutputs() || [])].filter((op) => !this.reserved.has(op) && !this.justSpent().has(op));
        if (one?.coins?.length === 1 && spare.length >= 2) pay = { coins: [one.coins[0], { outpoint: spare[0], sats: '0' }], total: BigInt(String(one.coins[0].sats)) };
      }
      if (!pay) return notPaid('Not enough bitcoin coins to combine the purchases.');
      bis = await Promise.all(pay.coins.map((c) => this.outpointInfo(c.outpoint)));
      const paid = bis.reduce((t, b) => t + BigInt(b.sats), 0n);
      change = paid - base - feeFor(bis.map((b) => b.script));
      if (change < 546n) change = 0n;
      if (paid - base - feeFor(bis.map((b) => b.script), change > 0n) < 0n) return notPaid('Not enough bitcoin for the prices and the network fee.');
      r = await this.onchainReceive({ assetId: null, amount: Number(total), durationSeconds: 86400, witness: true });
      seal = this.lib.WasmWallet.witnessSealScript(r.invoice);
      const inputs = pay.coins.map((c, k) => ({ outpoint: c.outpoint, sats: bis[k].sats, script: bis[k].script, tx: bis[k].tx }));
      templates = items.map((x) => String(x.listing.psbt));
      onStep(`Combining ${os.length} listings in one transaction…`);
      const res = this.lib.WasmWallet.presignedCombinedBuy(templates, checked.map((c) => c.consignment), inputs, seal, change > 0n ? { script: await this.ownScript(), sats: Number(change) } : null, checked.map((c) => c.si.tx || null));
      txHex = this.extractHex(this.sign(String(res.psbt)));
      txid = this.lib.WasmWallet.checkPresignedCombinedFinal(templates, txHex, seal);
      this.journalAdd(`${txid}:2`);
      if (txid !== String(res.txid)) return notPaid('The signed transaction is not the combined one.');
      completed = this.lib.WasmWallet.completePresignedConsignment(Uint8Array.from(res.consignment), txid, txHex);
      checked[0].check(completed, txid, total);
    } catch (e) { return notPaid(e); }
    // kept with the first listing (the transfer, posted once); the others point to it
    const lead = os[0].offerId, ids = os.map((o) => o.offerId), at = Date.now();
    store.set(lead, { role: 'buyer', assetId: os[0].assetId, amount: String(total), priceSats: String(prices), recipientId: r.recipientId, invoice: r.invoice, txid, txHex, completed: b64(completed), posted: false, combined: ids, at });
    for (const o of os.slice(1)) store.set(o.offerId, { role: 'buyer', assetId: o.assetId, amount: String(o.amount), priceSats: String(o.priceSats), txid, txHex, posted: true, combinedIn: lead, at });
    this.expectPurchases([...this.purchases, r.recipientId]);
    onStep('Sending the purchase to the Bitcoin network…');
    try { await this.broadcastAll(txHex, txid); this.spentNow(pay.coins.map((c) => c.outpoint)); } catch (err) {
      const why = String(err?.message || err);
      if (/no block server accepted it/.test(why)) {
        for (const id of ids) store.set(id, { ...store.get(id), failed: why, completed: undefined, txHex: undefined, at: Date.now() });
        return notPaid(`The network refused the combined purchase (${why.split(': ').slice(1).join(': ').slice(0, 90)}).`);
      }
      throw err; // a network problem: kept, and sent again on the next refresh
    }
    await this.waitKnown(txid, 15_000);
    try { await this.wallet.sync(this.requireOnline()); } catch { /* the next refresh */ }
    await this.instantPost(lead, store);
    await this.save();
    return { txid, offerIds: ids };
  }
  /** Buyer: give this wallet the transfer (through the transfer server, like any incoming one). Retried on refresh. */
  async instantPost(offerId, store, { justSent = false } = {}) {
    let e = store.get(String(offerId));
    if (!e || e.role !== 'buyer' || e.posted || e.failed) return false;
    if (e.mint) {
      try { console.info('[MASKED] mint post', { txid: String(e.txid || '').slice(0, 12), gift: !!e.gift, hasAccept: !!e.giftAccept, giftDone: !!e.giftDone }); } catch { /* no console */ }
      // an NFT this wallet minted in a launchpad claim: once the launchpad sent the claim, it's taken in (its output
      // must be known to the wallet: after the next sync)
      if (!(await this.knowsTx(e.txid))) {
        try { console.info('[MASKED] mint wait: the block server doesn\'t have the claim tx yet', String(e.txid || '').slice(0, 12), this.indexer || this.indexers()[0]); } catch { /* no console */ }
        if (Date.now() - Number(e.at || 0) > 30 * 60_000) store.set(String(offerId), { ...e, failed: 'The launchpad never completed this claim: nothing was paid.', partialHex: undefined, genesis: undefined, files: undefined, batch: undefined, at: Date.now() });
        return false;
      }
      // a gift mint co-sealed a token onto output 2, the first NFT's seal: take the token in FIRST. Output 2 pays this
      // wallet's witness-receive script, which the engine only counts as one of its outputs once that receive is taken
      // in, so adopting the NFT on it before the token would wait forever. The escrow never posted the transfer to a
      // server (the co-seal consignment is local): complete it with the claim transaction and post it to this wallet's own
      // gift invoice (postOwnV1); the refresh takes it in like any incoming transfer (expectPurchases). Retried next refresh.
      if (e.giftAccept && !e.giftDone && !(e.giftRecipientId && e.giftInvoice && this.engineV1)) {
        try { console.warn('[MASKED] gift accept skipped', String(e.txid || '').slice(0, 12), { invoice: !!e.giftInvoice, recipient: !!e.giftRecipientId, engineV1: !!this.engineV1 }); } catch { /* no console */ }
      }
      if (e.giftAccept && !e.giftDone && e.giftRecipientId && e.giftInvoice && this.engineV1) {
        try {
          const online = this.requireOnline();
          const full = (await (await this.esplora(`/tx/${e.txid}/hex`)).text()).trim();
          const completed = this.lib.WasmWallet.completePresignedConsignment(unb64(String(e.giftAccept.consignment)), String(e.giftAccept.templateTxid), full);
          this.expectPurchases([...this.purchases, String(e.giftRecipientId)]);
          await this.postOwnV1({ invoice: String(e.giftInvoice), recipientId: String(e.giftRecipientId), completed: b64(completed), media: [] });
          try { await this.wallet.refresh(online, null, [], false); } catch { /* assigned on the next refresh */ }
          try { console.info('[MASKED] gift accepted', String(e.txid || '').slice(0, 12)); } catch { /* no console */ }
          e = { ...e, giftDone: true };
          store.set(String(offerId), e);
        } catch (e2) { console.warn('[MASKED] gift accept failed', e?.txid || '', String(e2?.message || e2)); } // the NFTs still go in below; the token is retried next refresh
      }
      // a batch: each NFT taken in once, in order (how many are in is kept, so a refresh halfway goes on from there)
      const parts = e.batch || [{ genesis: e.genesis, files: e.files }];
      try {
        try { await this.wallet.sync(this.requireOnline()); } catch { /* the adoption says if the output isn't known yet */ }
        for (let k = Number(e.adopted || 0); k < parts.length; k++) {
          this.wallet.adoptUdaGenesis(unb64(String(parts[k].genesis)), (parts[k].files || []).map((f) => unb64(String(f))));
          e = { ...e, adopted: k + 1 };
          store.set(String(offerId), e);
        }
      } catch (err) {
        if (/isn't in this wallet yet/.test(String(err?.message || err))) {
          if (e.gift && !e.extrasColored && Number(e.adopted || 0) >= 1 && Date.now() - Number(e.at || 0) > 24 * 3600_000) {
            try { console.warn('[MASKED] mint stranded: NFTs', Number(e.adopted) + 1, 'to', parts.length, 'of', String(e.txid || '').slice(0, 12), 'sit on plain bitcoin outputs (gift claim before 2.32.51), not retried'); } catch { /* no console */ }
            store.set(String(offerId), { ...e, posted: true, stranded: parts.length - Number(e.adopted), partialHex: undefined, genesis: undefined, files: undefined, at: Date.now() });
            await this.save(); return true;
          }
          try { console.info('[MASKED] mint wait: NFT', Number(e.adopted || 0) + 1, 'of', parts.length, 'isn\'t on an output this wallet knows yet', String(e.txid || '').slice(0, 12)); } catch { /* no console */ }
          await this.save(); return false;
        }
        throw err;
      }
      // every NFT is in; a gift whose token isn't in yet keeps the claim open so the next refresh tries the token again
      if (e.giftAccept && !e.giftDone && e.giftRecipientId && e.giftInvoice && this.engineV1) { await this.save(); return false; }
      store.set(String(offerId), { ...e, posted: true, partialHex: undefined, genesis: undefined, files: undefined, batch: undefined });
      await this.keepMedia?.();
      await this.save();
      return true;
    }
    if (e.cosign && !e.completed) {
      // a co-signed claim: once the launchpad sent it, the whole transaction (with its signature) goes in the transfer
      if (!(await this.knowsTx(e.txid))) {
        // never sent: the claim lapsed, nothing was paid
        if (Date.now() - Number(e.at || 0) > 30 * 60_000) store.set(String(offerId), { ...e, failed: 'The launchpad never completed this claim: nothing was paid.', partialHex: undefined, consignment: undefined, at: Date.now() });
        return false;
      }
      try {
        const full = (await (await this.esplora(`/tx/${e.txid}/hex`)).text()).trim();
        const completed = this.lib.WasmWallet.completePresignedConsignment(unb64(String(e.consignment)), String(e.templateTxid), full);
        e = { ...e, completed: b64(completed), partialHex: undefined, consignment: undefined };
        store.set(String(offerId), e);
      } catch { return false; }
    }
    // the tokens are only expected once a block server has the purchase: send it (again) first (not right after this
    // wallet sent it: a block server accepted it a moment ago, asking again only cost a second)
    if (e.txHex && !justSent && !(await this.knowsTx(e.txid))) {
      try { await this.ensureBroadcast(e.txHex, e.txid); } catch (err) {
        const why = String(err?.message || err);
        if (/no block server accepted it/.test(why)) store.set(String(offerId), { ...e, failed: why, completed: undefined, txHex: undefined, at: Date.now() });
        return false;
      }
    }
    try {
      if (this.engineV1) await this.postOwnV1(e);
      else await this.wallet.postOwnConsignment(this.transport, e.recipientId, unb64(e.completed), e.txid, INSTANT_SEAL_OUTPUT);
    } catch (err) { if (!/already used|already paid|quota/i.test(String(err?.message || err))) return false; }
    // the signed purchase is kept until it confirms: a refresh sends it again if the network dropped it
    store.set(String(offerId), { ...e, posted: true, completed: undefined, at: Date.now() });
    return true;
  }

  /**
   * Protocol 1.0: post a bought listing's transfer to this wallet's own invoice, as its sender would (encrypted for
   * the invoice key, signed with a one-off key). The engine then takes it like any incoming transfer; the seal was
   * made by the seller before the buyer was known, so the wallet matches it without the derived blinding
   * (expectPurchases).
   */
  async postOwnV1(e) {
    if (!e.invoice) throw new Error('This purchase has no invoice to post to.');
    this.expectPurchases([...this.purchases, e.recipientId]);
    const q = readInvoiceV1(e.invoice);
    const d = await this.decodeRGBInvoice({ invoice: e.invoice });
    const invoiceId = invoiceIdOf(q.beneficiary, q.pk);
    const picked = await pickEndpoint(q.endpoints.length ? q.endpoints : d.transportEndpoints, invoiceId);
    const sender = newSenderKey();
    const { key, kmid } = sharedKeys(sender.seed, q.pk);
    // an NFT's files came with its listing: posted next to its transfer, as its seller would
    const medias = (e.media || []).map((m) => ({ digest: String(m.digest), bytes: unb64(String(m.data)) }));
    await deliverConsignment({ invoice: q, picked, sender, key, kmid, medias, consignment: unb64(e.completed) });
  }
  /**
   * NFTs bought with MASKED up to 2.32.4 that this wallet refused: their listing went out with the NFT's picture only,
   * without its metadata.json, so the wallet failed the receive though the purchase TX had paid and put the NFT on its
   * output. Each one is rebuilt from the sold listing the market keeps (its transfer and every file of the NFT) and
   * the purchase TX, and its receive opened again: the next refresh checks the transfer from scratch, as on its first
   * arrival. Files are checked against their digests and the transfer against the chain, so the market is trusted
   * with nothing. `soldUrl`: the market's sold listings (…/<offerId>). Returns how many were opened again.
   * @param {{ all: () => Record<string, any>, get: (k: string) => any, set: (k: string, v: any) => void }} store
   */
  async recoverRefusedPurchases(store, soldUrl, fetchFn = fetch) {
    if (!soldUrl || typeof this.wallet?.reopenPresignedReceive !== 'function' || typeof this.wallet?.addMediaFile !== 'function') return 0;
    const buys = Object.entries(store.all() || {}).filter(([, e]) => e?.role === 'buyer' && !e.mint && !e.cosign && e.posted && !e.failed && e.recipientId && e.txid && Array.isArray(e.media) && !e.reopened);
    if (!buys.length) return 0;
    let refused;
    try { refused = new Set((plain(this.engineTransfers(null)) || []).filter((t) => String(t?.status) === 'Failed' && t?.recipientId).map((t) => String(t.recipientId))); } catch { return 0; }
    let n = 0;
    for (const [offerId, e] of buys) {
      if (!refused.has(String(e.recipientId))) continue;
      try {
        const r = await fetchFn(`${soldUrl}/${encodeURIComponent(offerId)}`);
        if (!r.ok) continue;
        const sold = await r.json();
        if (String(sold?.txid || '').toLowerCase() !== String(e.txid).toLowerCase()) continue;
        const media = listingMedia({ media: sold.media });
        const full = (await (await this.esplora(`/tx/${e.txid}/hex`)).text()).trim();
        const completed = this.lib.WasmWallet.completePresignedConsignment(unb64(String(sold.consignment)), String(sold.templateTxid), full);
        for (const m of media) this.wallet.addMediaFile(unb64(m.data));
        this.expectPurchases([...this.purchases, String(e.recipientId)]);
        this.wallet.reopenPresignedReceive(String(e.recipientId), Uint8Array.from(completed));
        store.set(offerId, { ...e, reopened: Date.now() });
        n++;
      } catch (err) { console.warn('[MASKED] A refused NFT purchase could not be opened again', offerId, err); }
    }
    if (n) { await this.keepMedia?.(); await this.save(); }
    return n;
  }
  /**
   * 2.32.54: Instant purchases this wallet lost every record of (an older backup, another copy of the wallet, a state
   * saved before the buy): no invoice waits for them, so nothing above finds them. What's left is on chain: a bare
   * 330-sat output of this wallet at output 2 of some transaction, holding nothing the wallet knows of. Once a day the
   * wallet scans every address it could own (a plain sync only checks the ones its state remembers), then asks the
   * market about each such output's TX and recovers what the market sold there, as Recover by transaction ID does. An
   * output already asked about is asked again only after a day; the transfer is checked from scratch as on arrival.
   * @param {{ get: (k: string) => any, set: (k: string, v: any) => void }} store
   * @returns {Promise<Array<{ txid: string, assetId: string }>>} the purchases recovered
   */
  async recoverLostPurchases(store, soldUrl, { fetchFn = fetch, now = Date.now(), max = 10 } = {}) {
    if (!soldUrl || typeof this.wallet?.recoverWitnessPurchase !== 'function' || typeof this.wallet?.listUnspents !== 'function') return [];
    const DAY = 86_400_000;
    if (now - Number(store.get('lostScan:at')?.at || 0) > DAY) {
      try { await this.syncWallet({ full: true }); } catch (e) { console.warn('[MASKED] lost purchases: full scan', String(e?.message || e)); return []; }
      store.set('lostScan:at', { at: now });
    }
    let unspents = [];
    try { unspents = plain(this.wallet.listUnspents(false)) || []; } catch { return []; }
    const asked = (t) => now - Number(store.get(`lost:${t}`)?.at || 0) < DAY;
    const txids = [...new Set(unspents
      .filter((u) => !(u.rgbAllocations || []).length && Number(u.utxo?.outpoint?.vout) === INSTANT_SEAL_OUTPUT && Number(u.utxo?.btcAmount ?? 0) === INSTANT_SEAL_SATS)
      .map((u) => String(u.utxo.outpoint.txid).toLowerCase())
      .filter((t) => /^[0-9a-f]{64}$/.test(t) && !asked(t)))].slice(0, max);
    if (!txids.length) return [];
    // asked once each (no retries): most such outputs aren't market purchases, and this runs in the background
    const res = await this.recoverPurchasesByTxids(soldUrl, txids, { fetchFn, tries: 1, store });
    // not a market purchase: asked again in a day; recovered: checked again in an hour, in case the transfer was refused
    const got = new Set(res.recovered.map((r) => r.txid));
    for (const t of txids) store.set(`lost:${t}`, { at: got.has(t) ? now - DAY + 3_600_000 : now });
    if (res.recovered.length) console.info('[MASKED] Lost purchases recovered', res.recovered.length);
    return res.recovered.map((r) => ({ txid: r.txid, assetId: r.assetId }));
  }
  /**
   * 2.32.37: Instant purchases whose transfer never reached this wallet. The purchase TX paid and put the tokens on this
   * wallet's output 2, but the wallet never posted the listing's transfer to its own invoice: the window that bought
   * was closed first, or this browser's record of the purchase was lost (another copy of the wallet, a cleared or new
   * browser profile). The invoice still waits, and its output shows "pending witness". For each witness invoice still
   * waiting, the transaction paying its seal at output 2 is looked up on the chain; the market's sold listing for that
   * TX (`soldUrl`/<txid>) gives the transfer, completed with the TX and posted to the invoice as on the day of the
   * purchase. The next refresh checks it from scratch (history, this seal, the token), so the market is trusted with
   * nothing. A record of the purchase is kept so the wallet takes it in after a restart too.
   * @param {{ all: () => Record<string, any>, get: (k: string) => any, set: (k: string, v: any) => void }} store
   * @returns {Promise<Array<{ txid: string, assetId: string }>>} the purchases posted again
   */
  async recoverUnpostedPurchases(store, soldUrl, { fetchFn = fetch, minAgeMs = 15 * 60_000 } = {}) {
    if (!soldUrl || typeof this.lib.WasmWallet?.witnessSealScript !== 'function' || typeof this.lib.WasmWallet?.completePresignedConsignment !== 'function') return [];
    let list = [];
    try { list = plain(this.engineTransfers(null)) || []; } catch { return []; }
    const sec = (v) => Number(v || 0) * (Number(v) < 1e12 ? 1000 : 1);
    const known = new Set(Object.values(store.all() || {}).filter((e) => e?.role === 'buyer' && e.recipientId && e.posted).map((e) => String(e.recipientId)));
    const waiting = list.filter((t) => String(t?.kind) === 'ReceiveWitness' && String(t?.status) === 'WaitingCounterparty' && t?.recipientId && t?.invoiceString
      && !known.has(String(t.recipientId)) && Date.now() - sec(t.createdAt) > minAgeMs);
    if (!waiting.length) return [];
    const codec = this.netCodec();
    const done = [];
    for (const t of waiting) {
      try {
        const invoice = String(t.invoiceString), recipientId = String(t.recipientId);
        const script = String(this.lib.WasmWallet.witnessSealScript(invoice)).toLowerCase();
        let address;
        try { address = codec.encode(btc.OutScript.decode(hex.decode(script))); } catch { continue; }
        // the purchase: a transaction paying this seal at the Instant seal output
        const txs = await (await this.esplora(`/address/${address}/txs`)).json();
        const tx = (Array.isArray(txs) ? txs : []).find((x) => String(x?.vout?.[INSTANT_SEAL_OUTPUT]?.scriptpubkey || '').toLowerCase() === script);
        if (!tx?.txid) continue;
        const r = await fetchFn(`${soldUrl}/${encodeURIComponent(tx.txid)}`);
        if (!r.ok) continue; // not a MASKED market purchase, or the market doesn't keep it: left as it is
        const sold = await r.json();
        if (String(sold?.txid || '').toLowerCase() !== String(tx.txid).toLowerCase() || !sold.consignment || !sold.templateTxid) continue;
        const full = (await (await this.esplora(`/tx/${tx.txid}/hex`)).text()).trim();
        const completed = this.lib.WasmWallet.completePresignedConsignment(unb64(String(sold.consignment)), String(sold.templateTxid), full);
        const media = Array.isArray(sold.media) && sold.media.length ? listingMedia({ media: sold.media }) : [];
        const e = { role: 'buyer', recovered: true, assetId: String(sold.assetId || ''), amount: String(sold.amount || '1'), recipientId, invoice, txid: String(tx.txid), completed: b64(completed), media, posted: false, confirmed: !!tx.status?.confirmed, at: Date.now() };
        const key = `recovered:${tx.txid}`;
        store.set(key, e);
        this.expectPurchases([...this.purchases, recipientId]);
        try {
          if (this.engineV1) await this.postOwnV1(e);
          else await this.wallet.postOwnConsignment(this.transport, recipientId, completed, String(tx.txid), INSTANT_SEAL_OUTPUT);
        } catch (err) {
          // posted before (the wallet only lost its record): the invoice has it, and the wallet now takes it in
          if (!/already used|already paid/i.test(String(err?.message || err))) throw err;
        }
        store.set(key, { ...e, posted: true, completed: undefined });
        done.push({ txid: String(tx.txid), assetId: e.assetId });
      } catch (err) {
        console.warn('[MASKED] A purchase that never arrived could not be posted again', t?.recipientId, err);
      }
    }
    if (done.length) await this.save();
    return done;
  }

  /**
   * 2.32.44: recover one Instant purchase this wallet lost the record of (a cleared or new browser profile, or the
   * buy window closed before the transfer was saved), which the automatic recovery can't see because there is no
   * pending invoice to match. The asset is already on this wallet's output 2 of `txid`; the market still serves the
   * transfer by its TX (soldByTx). This fetches it, completes it with the on-chain transaction, adds the NFT's files,
   * hands the owned output and the completed transfer to the engine, and refreshes to validate and assign it. The
   * market is trusted with nothing: the transfer is checked against the chain and the files against their digests.
   * Returns { txid, assetId }. Throws a plain, user-facing message on any problem.
   * @param {string} soldUrl the market's sold listings by TX (…/<txid>)
   * @param {string} txid the purchase transaction ID
   */
  async recoverPurchaseByTxid(soldUrl, txid, { fetchFn = fetch, doRefresh = true, have = null, tries = 3, store = null } = {}) {
    const t = String(txid || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(t)) throw new Error('Enter the purchase transaction ID (64 hex characters).');
    if (!soldUrl || typeof this.wallet?.recoverWitnessPurchase !== 'function' || typeof this.lib.WasmWallet?.completePresignedConsignment !== 'function') {
      throw new Error('This version can\'t recover a purchase by its transaction ID. Update MASKED.');
    }
    const online = this.requireOnline();
    // 2.32.53: the market can miss an answer for a moment (a restart, a busy engine): ask up to 3 times before giving up
    let r = null;
    for (let i = 0; i < tries; i++) {
      try { r = await fetchFn(`${soldUrl}/${encodeURIComponent(t)}`); if (r.ok) break; } catch { r = null; }
      if (i < tries - 1) await new Promise((ok) => setTimeout(ok, 1500 * (i + 1)));
    }
    if (!r?.ok) throw new Error('No purchase for that transaction ID on the market.');
    const sold = await r.json();
    if (String(sold?.txid || '').toLowerCase() !== t || !sold.consignment || !sold.templateTxid) {
      throw new Error('The market has no recoverable data for that transaction ID.');
    }
    const assetId = String(sold.assetId || '');
    // already in this wallet (its NFT shows): nothing to recover, so report it as present instead of failing
    if (assetId && (have ? have.has(assetId) : await this.isNftAsset(assetId))) return { txid: t, assetId, status: 'present' };
    // complete the pre-signed transfer with the final transaction, as the automatic recovery does
    const full = (await (await this.esplora(`/tx/${t}/hex`)).text()).trim();
    const completed = this.lib.WasmWallet.completePresignedConsignment(unb64(String(sold.consignment)), String(sold.templateTxid), full);
    // the asset is on output 2; its script tells the engine which owned coin to recover onto
    const tx = await (await this.esplora(`/tx/${t}`)).json();
    const script = String(tx?.vout?.[INSTANT_SEAL_OUTPUT]?.scriptpubkey || '');
    if (!script) throw new Error('That transaction has no RGB output to recover.');
    // the NFT's files must be in the engine before it validates the transfer
    const media = Array.isArray(sold.media) && sold.media.length ? listingMedia({ media: sold.media }) : [];
    for (const m of media) this.wallet.addMediaFile(unb64(m.data));
    // stage the receive for the owned output; the refresh validates and assigns it (and settles once confirmed)
    const rid = String(await this.wallet.recoverWitnessPurchase(online, t, INSTANT_SEAL_OUTPUT, script, this.transport, completed) || '');
    // 2.32.56: a purchase of this wallet, for good. The engine matches a bought seal without its blinding only for
    // receives in its purchase list, and that list is set again (expectPurchases) by other recoveries and on every
    // open: without this, the recovered receive dropped out of it and the next refresh refused the transfer.
    if (rid) {
      this.expectPurchases([...this.purchases, rid]);
      store?.set(`recovered:${t}`, { role: 'buyer', recovered: true, recipientId: rid, txid: t, assetId, posted: true, at: Date.now() });
    }
    if (doRefresh) { try { await this.wallet.refresh(online, null, [], false); } catch { /* assigned on the next refresh */ } await this.save(); }
    return { txid: t, assetId, status: 'recovered' };
  }

  /**
   * 2.32.44: recover several lost Instant purchases at once (a buyer who bought many and lost the record of them all,
   * e.g. a wiped browser). Stages each by its TX, then refreshes once so the whole set validates and assigns together.
   * Returns { recovered: [{ txid, assetId }], failed: [{ txid, error }] }. One bad TX never stops the rest.
   * @param {string} soldUrl the market's sold listings by TX
   * @param {string[]} txids the purchase transaction IDs
   */
  async recoverPurchasesByTxids(soldUrl, txids, { fetchFn = fetch, tries = 3, store = null } = {}) {
    const list = [...new Set((Array.isArray(txids) ? txids : []).map((x) => String(x || '').trim().toLowerCase()).filter((x) => /^[0-9a-f]{64}$/.test(x)))];
    if (!list.length) throw new Error('Paste one or more purchase transaction IDs (64 hex characters each).');
    // the NFTs this wallet already holds: those txids are reported as "already in your wallet", not as failures
    const have = new Set();
    try { for (const x of plain(this.wallet.listAssets([]) || {})?.uda || []) if (x?.assetId) have.add(String(x.assetId)); } catch { /* none known: every txid is tried */ }
    const recovered = [], already = [], notMine = [], failed = [];
    const tryAll = async (ids) => {
      const unseen = [];
      for (const t of ids) {
        try {
          const res = await this.recoverPurchaseByTxid(soldUrl, t, { fetchFn, doRefresh: false, have, tries, store });
          (res.status === 'present' ? already : recovered).push(res);
        } catch (e) {
          const msg = String(e?.message || e);
          console.warn('[MASKED recover]', t, '→', msg); // 2.32.47: surface the raw engine error in the console for support
          // the engine refuses an output that isn't this wallet's: a valid TX, just someone else's purchase, not a bad ID
          if (/not this wallet'?s|nothing to recover onto/i.test(msg)) notMine.push({ txid: t, error: msg });
          else if (UNSEEN_OUTPUT.test(msg)) unseen.push({ txid: t, error: msg });
          else failed.push({ txid: t, error: msg });
        }
      }
      return unseen;
    };
    let unseen = await tryAll(list);
    // 2.32.53: the bought output is this wallet's but its sync never saw it: an address the saved state doesn't track
    // (an older backup, a state saved before the buy). A full scan finds it; then those purchases are tried once more.
    if (unseen.length) {
      try { await this.syncWallet({ full: true }); unseen = await tryAll(unseen.map((u) => u.txid)); } catch (e) { console.warn('[MASKED recover] full scan', String(e?.message || e)); }
      failed.push(...unseen);
    }
    // one refresh validates and assigns everything staged above, instead of one per purchase
    if (recovered.length) {
      try {
        const r = plain(await this.wallet.refresh(this.requireOnline(), null, [], false)) || {};
        // 2.32.56: say why a recovered transfer was refused, for support
        for (const [idx, x] of Object.entries(r)) if (x?.failure) console.warn('[MASKED recover] refresh', idx, JSON.stringify(x.failure).slice(0, 300));
      } catch (e) { console.warn('[MASKED recover] refresh', String(e?.message || e)); }
      await this.save();
    }
    return { recovered, already, notMine, failed };
  }
  /** @type {Set<string>} */
  get purchases() { return this._purchases || new Set(); }
  /** The invoices of this wallet's Instant purchases (see postOwnV1). */
  expectPurchases(list) {
    this._purchases = new Set((list || []).map(String));
    if (typeof this.wallet?.setPresignedReceives === 'function') this.wallet.setPresignedReceives([...this._purchases]);
  }

  /** Check that an RGB transfer server answers and speaks a protocol this engine supports. Throws the reason. */
  async checkProxy(url) {
    try { await this.lib.checkProxyUrl(url); } catch (e) {
      // a protocol 1.0 server: fine when this engine can pay its invoices (onchainSendV1)
      if (!/protocol version: 1\.0/i.test(String(e?.message || e)) || !this.canProxyV1) throw e;
      const info = await rpc(endpointUrl(url), 'server.info');
      if (info.result?.protocol_version !== PROXY_V1) throw e;
    }
  }

  /** Can this RGB engine read NFTs out of a backup (2.32.19)? */
  get canRecoverNfts() { return typeof this.lib.WasmWallet?.udaGenesesInBackup === 'function' && typeof this.wallet?.adoptUdaGenesis === 'function'; }
  /**
   * NFTs an RGB backup (bytes, encrypted with `password`) has and this wallet doesn't: each taken in again, when its
   * output is this wallet's. A claimer-minted NFT's contract holds a random seal secret, so a wallet that lost it
   * (another copy of the wallet loaded over it) gets it back only from a backup or state that still has it.
   * Returns { found, added: [{ assetId, name }], waiting: [{ assetId, name }], broken: [{ assetId, name, error }] }
   * (waiting: its output isn't known to this wallet: another wallet's NFT, or not synced yet). Nothing is sent, and NFTs this wallet has are left alone.
   */
  async recoverUdaFrom(bytes, password) {
    if (!this.canRecoverNfts) throw new Error('This RGB engine can\'t recover NFTs: update MASKED.');
    const r = this.lib.WasmWallet.udaGenesesInBackup(bytes, password);
    const nfts = Array.isArray(r?.nfts) ? r.nfts : [];
    const media = (Array.isArray(r.media) ? r.media : []).map(([, b]) => { try { return unb64(String(b)); } catch { return null; } }).filter(Boolean);
    return this.adoptMissingUda(nfts.map((n) => ({ assetId: n?.assetId, name: n?.name, contract: () => hex.decode(String(n.consignment)) })), media);
  }
  /** The NFTs (asset IDs) an RGB backup knows, read only; null when this engine can't tell (2.32.31). */
  udaIdsIn(bytes, password) {
    if (!this.canRecoverNfts) return null;
    const r = this.lib.WasmWallet.udaGenesesInBackup(bytes, password);
    return (Array.isArray(r?.nfts) ? r.nfts : []).map((n) => String(n?.assetId || '')).filter(Boolean);
  }
  /**
   * The contracts of the NFTs this wallet holds on the output they were minted to (read out of its own state), for
   * the contract vault: [{ kind, assetId, name, txid, vout, genesis (base64), files: [base64] }]. Each NFT's files
   * are the pictures and attachments its wallet holds (the engine doesn't say which file is whose: all go with each
   * batch the caller uploads). Nothing changes.
   */
  ownUdaContracts() {
    if (!this.canRecoverNfts || typeof this.wallet?.backup !== 'function') return { nfts: [], files: [] };
    const pw = b64(crypto.getRandomValues(new Uint8Array(24)));
    const r = this.lib.WasmWallet.udaGenesesInBackup(this.wallet.backup(pw), pw);
    const nfts = (Array.isArray(r?.nfts) ? r.nfts : []).filter((n) => n?.assetId && n.consignment).map((n) => ({ kind: 'uda-genesis', assetId: String(n.assetId), name: String(n.name || ''), txid: String(n.txid || ''), vout: Number(n.vout), genesis: b64(hex.decode(String(n.consignment))) }));
    const files = (Array.isArray(r?.media) ? r.media : []).map(([, b]) => String(b)).filter(Boolean);
    return { nfts, files };
  }
  /**
   * NFTs whose contracts the launchpad kept (it checked them when they were minted): the ones this wallet lacks are
   * taken in, when their output is its own. `nfts`: [{ assetId, name, genesis (base64), files: [base64] }].
   */
  async recoverUdaFromContracts(nfts) {
    if (typeof this.wallet?.adoptUdaGenesis !== 'function') throw new Error('This RGB engine can\'t recover NFTs: update MASKED.');
    const list = (Array.isArray(nfts) ? nfts : []).filter((n) => n?.assetId && typeof n.genesis === 'string');
    const media = [];
    for (const n of list) for (const f of n.files || []) { try { media.push(unb64(String(f))); } catch { /* skipped */ } }
    return this.adoptMissingUda(list.map((n) => ({ assetId: n.assetId, name: n.name, contract: () => unb64(String(n.genesis)) })), media);
  }
  /** Take in each of `nfts` this wallet doesn't have (see recoverUdaFrom); a full scan for outputs it never saw. */
  async adoptMissingUda(nfts, media) {
    const have = new Set();
    try { for (const x of plain(this.wallet.listAssets([]) || {})?.uda || []) if (x?.assetId) have.add(String(x.assetId)); } catch { /* none */ }
    const missing = nfts.filter((n) => n?.assetId && !have.has(String(n.assetId)));
    const out = { found: nfts.length, added: [], waiting: [], broken: [] };
    if (!missing.length) return out;
    const adopt = (n) => this.wallet.adoptUdaGenesis(n.contract(), media);
    const notYet = (e) => /isn't in this wallet yet/.test(String(e?.message || e));
    const one = (n) => ({ assetId: String(n.assetId), name: String(n.name || '') });
    // one NFT that can't be taken in (its contract unreadable) doesn't stop the others
    const broke = (n, e) => out.broken.push({ ...one(n), error: String(e?.message || e).slice(0, 160) });
    try { await this.syncWallet(); } catch { /* the adoption says if an output isn't known yet */ }
    let left = [];
    for (const n of missing) {
      try { adopt(n); out.added.push(one(n)); }
      catch (e) { if (notYet(e)) left.push(n); else broke(n, e); }
    }
    // an output this wallet's state never saw (the other copy minted it): a full scan finds it, then once more
    if (left.length) {
      try { await this.syncWallet({ full: true }); } catch { /* below */ }
      const again = left; left = [];
      for (const n of again) {
        try { adopt(n); out.added.push(one(n)); }
        catch (e) { if (notYet(e)) left.push(n); else broke(n, e); }
      }
    }
    out.waiting = left.map(one);
    if (out.added.length) await this.save();
    return out;
  }
  async createBackup({ password }) { this.lastBackupBytes = this.wallet.backup(password); }
  getLastBackupBytes() { return this.lastBackupBytes; }
  /**
   * Restore an RGB backup. The 0.11.2 engine also reads backups made before the upgrade (MASKED 2.28 and older); one
   * naming an old transaction only by its id is restored with a block server, trying each in turn.
   */
  async restoreFromBackupBytes(bytes, password) {
    if (typeof this.wallet.restoreBackupOnline !== 'function') { this.wallet.restoreBackup(bytes, password); await this.save(); return; }
    try { this.wallet.restoreBackup(bytes, password); } catch (e) {
      if (!/needs the block server/i.test(String(e?.message || e))) throw e;
      const servers = [...new Set([this.indexer, ...this.indexers()].filter(Boolean))];
      let last = e;
      for (const url of servers) {
        try { await this.wallet.restoreBackupOnline(bytes, password, url); last = null; break; } catch (err) { last = err; }
      }
      if (last) throw last;
    }
    await this.save();
  }
}
