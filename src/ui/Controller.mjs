import { rgbFundParts } from '../rgb/WalletRgb.mjs';
import { nftPicLoaded } from './views/RgbViews.mjs';
// User input: one listener per event type on the document, routed by data attributes (data-go, data-set,
// data-tok, …) and by button id. Each handler changes state through the app's services and re-renders.
import { copyText } from './copy.mjs';
import { walletLog } from '../app/WalletLog.mjs';
import { setLang, tr, trHtml } from '../i18n/translate.mjs';
import * as sp from '../crypto/sp-core.mjs';
import { fromHex } from '../core/bytes.mjs';
import { fmtBtc, fmtRate, friendly, parseBtc, short } from '../core/format.mjs';
import { TxPolicy } from '../bitcoin/RawTransaction.mjs';
import { FEE_MAX, FEE_MIN, FeeOracle } from '../net/FeeOracle.mjs';
import { EsploraPool } from '../net/EsploraPool.mjs';
import { Keyring } from '../wallet/Keyring.mjs';
import { fmtLeaf } from '../tokens/leaf.mjs';
import { normalizeMint, peekToken } from '../ecash/EcashBook.mjs';
import { SendView } from './views/SendView.mjs';
import { AirdropView } from './views/AirdropView.mjs';
import { SettingsView } from './views/SettingsView.mjs';
import { TokenSendView } from './views/TokenSendView.mjs';
import { EcashView } from './views/EcashView.mjs';

import { $, $$ } from './dom.mjs';
import { I } from './html.mjs';
const { b2n } = sp.util;

/** Which status line an error goes to, by view. */
const ERROR_SLOT = { ordinals: 'ord', ecash: 'ecash', send: 'send', shield: 'send', leaf: 'leaf', drop: 'drop', mint: 'mint', settings: 'wallet', activity: 'scan', relay: 'relay' };

export class Controller {
  /** @param {import('../app/MaskedApp.mjs').MaskedApp} app */
  constructor(app) {
    this.app = app;
  }

  get state() { return this.app.state; }
  get f() { return this.app.state.f; }
  render() { this.app.render(); }
  toast(t, ms) { this.app.toast(t, ms); }

  attach(doc = document) {
    doc.addEventListener('input', (e) => this.onInput(e));
    doc.addEventListener('change', (e) => this.onChange(e));
    doc.addEventListener('click', (e) => this.onClick(e));
    // 2.32.35: NFT pictures: pixel art drawn with sharp pixels (load doesn't bubble: caught on the way down)
    doc.addEventListener('load', (e) => nftPicLoaded(/** @type {any} */ (e.target)), true);
    doc.addEventListener('keydown', (e) => { if (e.key === 'Enter' && /** @type {any} */ (e.target).id === 'pwUnlock') this.app.lock.unlock(); });
  }

  // ---- typing: update the bound field and the hints next to it, without a full render ----
  onInput(e) {
    const rgbField = e.target.dataset?.rgbField;
    if (rgbField) { this.app.rgb.fields[rgbField] = e.target.value; this.app.rgb.pending = null; return; }
    const b = e.target.dataset?.bind;
    if (!b) return;
    const { state, f } = this, codec = this.app.account.codec;
    f[b] = e.target.value;
    const kindHint = (sel, note) => {
      const k = codec.kind(e.target.value), el = $(sel);
      if (el) { el.className = `addr-kind k-${k.kind}`; el.innerHTML = trHtml(note(k)); }
    };
    if (b === 'sendTo') kindHint('#sendKind', SendView.kindNote);
    if (b === 'tsTo') kindHint('#tsKind', TokenSendView.kindNote);
    if (b === 'mintTick') { clearTimeout(this.tickTimer); this.tickTimer = setTimeout(() => { if (state.view === 'mint') this.render(); }, 450); }
    if (b === 'mintOther') { const k = codec.kind(e.target.value), el = $('#mintKind'); if (el) { el.className = `addr-kind k-${k.kind}`; el.textContent = tr(k.text || ''); } }
    if (b === 'feeCustom') this.customFeeHint(e.target.value);
    if (b === 'ordTo') { const el = $('#ordKind'), v = e.target.value.trim(); if (el) { const k = this.app.account.codec.kind(v); el.className = `addr-kind k-${k.kind}`; el.textContent = tr(k.kind === 'empty' ? '' : v === this.app.account.shieldAddr() ? 'Your own Shielded address' : k.text); } }
    if (b === 'ecLock') { this.state.f.ecLockOk = false; const el = $('#ecLockNote'); if (el) el.textContent = tr(EcashView.lockNote(e.target.value)); }
    if (b === 'dropText') { const el = $('#dropCount'); if (el) { const pv = this.app.ui.view('send').drop.preview(); el.innerHTML = trHtml(AirdropView.countNote(pv)); el.className = `addr-kind ${pv.n ? 'k-shielded' : ''}`; } }
    if (b === 'dropText' || b === 'dropEach') { clearTimeout(this.dropTimer); this.dropTimer = setTimeout(() => { if (state.view === 'send') this.render(); }, 400); }
    if (state.status.drop) state.status.drop = null;
    if (state.status.send) state.status.send = null;
  }

  customFeeHint(v) {
    const rates = this.app.fees.rates;
    const el = $('#feeNote'), c = FeeOracle.custom(this.f.feeCustom);
    if (el) {
      const bad = v !== '' && !c, high = c > Math.max(50, rates.fast * 5);
      el.className = `fee-note ${bad ? 'bad' : high ? 'warn' : ''}`;
      el.textContent = tr(bad ? `Enter ${FEE_MIN} to ${FEE_MAX} sat/vB. Using Avg (${fmtRate(rates.normal)}) until then.` : high ? 'That is much higher than needed right now.' : `Using ${fmtRate(c || rates.normal)} sat/vB.`);
    }
    const cb = $('.fee.custom');
    if (cb) cb.innerHTML = trHtml(`<b>Custom</b>${c ? `<span class="r"><em>${fmtRate(c)}</em> sat/vB</span>` : ''}`);
  }

  onChange(e) {
    const t = e.target, app = this.app;
    if (t.hasAttribute?.('data-rbf')) { TxPolicy.save(app.store, t.checked); this.toast(t.checked ? 'RBF on' : 'RBF off'); return; }
    if (t.hasAttribute?.('data-poisonok')) { this.f.poisonOk = t.checked; this.render(); return; }
    if (t.hasAttribute?.('data-eclockok')) { this.f.ecLockOk = t.checked; this.render(); return; }
    if (t.hasAttribute?.('data-rgbbeta')) { this.app.rgb.betaOk = t.checked; this.render(); return; }
    if (t.hasAttribute?.('data-leafscan')) { app.leaf.setScanShielded(t.checked); this.render(); return; }
    if (t.hasAttribute?.('data-backed')) { this.f.backed = t.checked; this.render(); return; }
    if (t.id === 'autoLockSel') { app.vault.setAutoLock(t.value); app.lock.refreshSession(); this.toast(`Auto-lock: ${t.selectedOptions[0].text}`); return; }
    if (t.hasAttribute?.('data-sharekeep')) { if (this.app.approvals?.active) this.app.approvals.active.remember = t.checked; this.render(); return; }
    if (t.hasAttribute?.('data-risk')) { this.f.apRisk = t.checked; this.state.status.approve = null; this.render(); return; }
    if (t.id === 'netSel2') app.setNet(t.value);
  }

  async onClick(e) {
    const t = e.target.closest('button, a');
    if (!t) return;
    // Chrome only shows a permission prompt when it is asked straight from the click, before any await:
    // ask now for the server typed in Settings, and let the save wait for the answer.
    this.permAsk = null;
    const typed = { btnSrvSave: 'srvUrl', btnScanSave: 'scanUrl', btnIdxSave: 'idxUrl' }[t.id];
    if (typed) {
      const u = String(/** @type {HTMLInputElement|null} */ (document.getElementById(typed))?.value || '').trim();
      if (/^https?:\/\/[^/\s]+/.test(u)) { const p = this.app.platform.requestOrigin(u); p.catch(() => {}); this.permAsk = p; }
    }
    try {
      if (await this.onData(t, e)) return;
      await this.onButton(t);
    } catch (err) {
      const key = this.state.view === 'send' && this.f.sendMode === 'airdrop' ? 'drop' : ERROR_SLOT[this.state.view];
      if (key) this.app.setStatus(key, friendly(err.message), 'err'); else this.toast(err.message);
    }
  }

  /** Clicks routed by data attributes. Returns true when handled. */
  async onData(t, e) {
    const { app, state, f } = this, d = t.dataset;
    const { account, tokens, deploys } = app;
    const tryMint = async (build) => {
      try { state.mint = { stage: 'review', built: await build() }; state.status.mint = null; } catch (err) { state.status.mint = [friendly(err.message), 'err']; }
      this.render();
    };
    if (d.rgb) { await app.rgb.action(d.rgb, d.rgbArg || ''); return true; }
    if (t.hasAttribute?.('data-rgb-pick')) { app.rgb.fields.recvAsset = d.rgbPick || ''; app.rgb.fields.recvAmt = ''; app.rgb.invoice = ''; this.render(); return true; }
    if (t.id === 'netChip') { state.view = 'settings'; this.render(); return true; }
    if (t.hasAttribute('data-pwtoggle')) {
      const i = /** @type {HTMLInputElement} */ ($('#pwUnlock'));
      const show = i.type === 'password';
      i.type = show ? 'text' : 'password';
      t.innerHTML = show ? I.eyeOff : I.eye;
      t.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      i.focus();
      return true;
    }
    if (t.hasAttribute('data-rbfinfo')) { e.preventDefault(); f.rbfInfo = !f.rbfInfo; this.render(); return true; }
    // Switch account: switch, add, rename, hide (labels only; the keys come from the phrase)
    if (d.acctSwitch !== undefined) { app.switchAccount(Number(d.acctSwitch)); f.acctMenu = '-1'; state.view = 'home'; this.render(); return true; }
    if (t.hasAttribute('data-acct-add')) {
      const keys = account.keys;
      const e = app.accounts.add(keys.rootFp);
      app.switchAccount(e.i); f.acctMenu = String(e.i); this.render();
      this.toast(`${e.name} added`);
      return true;
    }
    if (d.acctRename !== undefined) {
      app.accounts.rename(account.keys.rootFp, Number(d.acctRename), /** @type {HTMLInputElement} */ ($('#acctName'))?.value || '');
      f.acctMenu = '-1'; this.render(); this.toast('Name saved'); return true;
    }
    if (d.acctHide !== undefined) { app.accounts.hide(account.keys.rootFp, Number(d.acctHide)); f.acctMenu = '-1'; this.render(); return true; }
    if (d.acctUnhide !== undefined) { app.accounts.hide(account.keys.rootFp, Number(d.acctUnhide), false); f.acctMenu = '-1'; this.render(); return true; }
    if (d.side) { app.side.set(d.side); this.render(); return true; }
    if (d.updateLater !== undefined) { app.update?.later(); return true; }
    if (d.updateInstall !== undefined) { app.update?.install(); return true; }
    if (d.updateAllow !== undefined) { app.update?.allowInstalls(); return true; }
    if (d.updateCheck !== undefined) { this.toast('Checking…'); app.update?.check(true).then((up) => this.toast(up ? `MASKED ${up.version} is out` : 'You have the latest version')); return true; }
    // the open-source note on Home: gone once tapped (Follow still opens X: a link's click isn't cancelled here)
    if (d.devOk !== undefined) { try { localStorage.setItem('masked.dev-hint', '1'); } catch { /* */ } setTimeout(() => this.render(), 0); return true; }
    if (d.lang) { setLang(d.lang); try { localStorage.setItem('masked.lang-hint', '1'); } catch { /* */ } this.render(); return true; }
    if (d.wlog) {
      if (d.wlog === 'copy') this.toast((await copyText(walletLog.text())) ? 'Copied' : 'Copy failed — select and copy manually');
      else { walletLog.clear(); this.render(); }
      return true;
    }
    if (d.copy != null) {
      this.toast((await copyText(d.copy)) ? 'Copied' : 'Copy failed — select and copy manually');
      return true;
    }
    if (d.go) { this.go(t); return true; }
    if (d.set) {
      f[d.set] = d.val; state.status.send = null; app.rgb.message = '';
      if (['ecMode', 'ecMint', 'ecVia', 'ecFrom'].includes(d.set)) { state.ecash = {}; state.status.ecash = null; }
      if (d.set === 'mintMode') state.status.mint = null;
      this.render();
      if (d.set === 'fee' && d.val === 'custom') $('#feeCustom')?.focus();
      return true;
    }
    if (d.leafself) { f.leafTo = d.leafself === 'shielded' ? account.shieldAddr() : account.pubAddr(); state.status.leaf = null; this.render(); return true; }
    if (t.hasAttribute('data-leafrefresh')) { app.leaf.refresh(true); this.render(); return true; }
    if (t.hasAttribute('data-leafback')) { state.leafSend = { stage: 'form' }; state.status.leaf = null; this.render(); return true; }
    if (t.hasAttribute('data-leafmax')) {
      const l = app.leaf, m = f.leafFrom === 'shielded' ? l.maxShieldedOnce() : l.available('public');
      f.leafAmt = m > 0n ? fmtLeaf(m).replace(/,/g, '') : ''; this.render(); return true;
    }
    if (t.hasAttribute('data-fillself')) { f.sendTo = account.shieldAddr(); this.render(); return true; }
    if (d.max) { const m = app.coins.maxSendable(state.view === 'shield' ? 'public' : d.max, app.feeRate()); f.sendAmount = m ? fmtBtc(m) : ''; this.render(); return true; }
    if (t.hasAttribute('data-reviewback')) { state.send = { stage: 'form' }; this.render(); return true; }
    if (t.hasAttribute('data-mintback')) { state.mint = { stage: 'form' }; this.render(); return true; }
    if (t.hasAttribute('data-lock-now')) { app.lock.lockNow(); return true; }
    if (t.hasAttribute('data-forgot')) { state.obReturn = 'locked'; state.lockState = 'onboard-cancel'; f.obMode = 'restore'; this.render(); return true; }
    if (t.hasAttribute('data-obcancel')) { state.lockState = state.obReturn || 'open'; this.render(); return true; }
    if (d.replace) { state.obReturn = 'open'; state.lockState = 'onboard-cancel'; f.obMode = d.replace; state.status.onboard = null; this.render(); return true; }
    if (t.hasAttribute('data-approve')) { app.approvals.approve(); return true; }
    if (t.hasAttribute('data-ap-topup')) { await app.approvals.topUp(); return true; }
    if (t.hasAttribute('data-ap-fix')) { await app.approvals.fix(t.getAttribute('data-ap-fix')); return true; }
    if (t.hasAttribute('data-reject')) { app.approvals.reject(); return true; }
    // an expired request's Close (no inline onclick: the extension's page rules block it)
    if (t.hasAttribute('data-ap-close')) { try { window.close(); } catch { /* a tab: nothing to close */ } return true; }
    if (d.unsite) { await app.sites.disconnect(d.unsite); this.render(); return true; }
    if (t.hasAttribute('data-dropback')) { state.drop = { stage: 'form' }; this.render(); return true; }
    if (d.offrm) { app.offline.remove(d.offrm); this.render(); return true; }
    if (d.mintall) {
      const dep = deploys.find(d.mintall);
      f.mintMode = 'mint'; f.mintTick = dep.tick; f.mintAmt = String(Number(dep.max) - tokens.mintedSoFar(dep.tick)); f.mintTo = 'self';
      await tryMint(() => app.tokenTx.mint({ from: f.mintFrom, tick: dep.tick, amt: f.mintAmt, recipient: account.shieldAddr(), rate: app.feeRate() }));
      return true;
    }
    if (d.recover) { await this.recoverReservation(d.recover); return true; }
    if (d.lock) { app.coins.toggleLock(d.lock); this.render(); return true; }
    // Ordinals
    if (d.ordsel) { state.ord = { sel: d.ordsel }; state.status.ord = null; f.ordTo = ''; f.poisonOk = false; this.render(); window.scrollTo?.(0, 0); return true; }
    if (t.hasAttribute('data-ordback')) { state.ord = {}; state.status.ord = null; this.render(); return true; }
    if (t.hasAttribute('data-ordreviewback')) { state.ord = { sel: state.ord.sel }; this.render(); return true; }
    if (t.hasAttribute('data-ordrefresh')) { const r = app.gallery.refresh(); this.render(); await r; this.render(); return true; }
    if (t.hasAttribute('data-ordself')) { f.ordTo = account.shieldAddr(); this.render(); return true; }
    // Ecash
    if (t.hasAttribute('data-ecnew')) { state.ecash = {}; state.status.ecash = null; app.ecash.stopWatching(); this.render(); return true; }
    if (d.ecaddmint !== undefined) { f.ecNewMint = d.ecaddmint; await this.addEcashMint(); return true; }
    if (d.ecrmmint) { await app.ecash.removeMint(d.ecrmmint); this.render(); this.toast('Mint removed'); return true; }
    if (d.ecreclaim) {
      try { const r = await app.ecash.reclaim(d.ecreclaim); this.toast(`${r.amount} sats back`); } catch (err) { this.toast(friendly(err.message), 3200); }
      this.render(); return true;
    }
    if (t.hasAttribute('data-eccheck')) { await app.ecash.checkSent(); this.render(); this.toast(app.ecash.unclaimed().length ? 'Some tokens are not claimed yet' : 'All claimed'); return true; }
    if (t.hasAttribute('data-eccheckdep')) {
      let s = 0;
      for (const p of app.ecash.pendingDeposits()) s += await app.ecash.claimQuote(p.quote).catch(() => 0);
      if (s) this.ecashPaid(s); else this.toast('Not confirmed yet. It usually takes 10–30 minutes.');
      return true;
    }
    if (d.eccheckq) {
      const s = await app.ecash.claimQuote(d.eccheckq);
      if (s) this.ecashPaid(s); else app.setStatus('ecash', 'Not paid yet. It shows up here a few seconds after you pay.', '');
      return true;
    }
    if (d.relock) { app.coins.relockSmall(d.relock); this.render(); this.toast('Protected again'); return true; }
    if (d.unlock) {
      const [txid, vout] = d.unlock.split(':');
      const c = app.coins.publicThenShielded().find((x) => x.txid === txid && x.vout === +vout);
      if (!c) return true;
      if (c.pending) { this.toast('Wait for a block, then unlock it.'); return true; }
      this.toast('Checking with ord…');
      const r = await app.coins.unlockSmall(c);
      this.render();
      this.toast({ freed: 'Unlocked: Send can use it now', inscription: 'ord found an inscription or rune on it. It stays protected.', leaf: 'This coin holds LEAF. It stays protected.', unchecked: "ord didn't answer. Try again in a minute." }[r], 3200);
      return true;
    }
    if (d.rescan === 'stop') { app.sync.stopHistory(); this.toast('History scan stopped'); this.render(); return true; }
    if (d.rescan) {
      const msg = app.sync.rescan(d.rescan);
      this.toast(msg);
      if (msg === 'Rescanning…') this.render();
      return true;
    }
    if (d.tok) {
      if (state.view !== 'mint') state.tokFrom = state.view === 'activity' ? 'activity' : 'home';
      state.mint = { stage: 'form' }; state.tokTick = d.tok; f.tokTab = 'history'; state.view = 'token';
      this.render(); return true;
    }
    if (d.tinsc) { if (state.view !== 'mint') state.tokFrom = state.tokFrom || 'home'; this.openMint('transfer', () => { f.trTick = d.tinsc; f.trAmt = ''; }); return true; }
    if (t.hasAttribute?.('data-trmax')) { f.trAmt = String(tokens.transferAvail(f.trTick)); this.render(); return true; }
    if (d.tmint) { this.openMint('mint', () => { f.mintTick = d.tmint; }); return true; }
    if (d.tsend) { this.openMint('send', () => { f.tsTick = d.tsend; }); return true; }
    if (t.hasAttribute('data-tsmax')) { const m = tokens.heldMaxSingle(f.tsTick); f.tsAmt = m ? String(m) : ''; this.render(); return true; }
    if (t.hasAttribute('data-tsself')) { f.tsTo = account.shieldAddr(); this.render(); return true; }
    if (d.pick) {
      f.mintTick = d.pick;
      const dep = deploys.find(d.pick);
      if (dep) f.mintAmt = dep.selfMint ? String(Math.max(0, Number(dep.max) - tokens.mintedSoFar(dep.tick))) : dep.lim;
      state.status.mint = null; this.render(); return true;
    }
    if (d.setnet) { app.setNet(d.setnet); return true; }
    if (d.mintof) { f.mintMode = 'mint'; f.mintTick = d.mintof; const dep = deploys.find(d.mintof); if (dep) f.mintAmt = dep.lim; this.render(); return true; }
    if (d.deploy) {
      await tryMint(() => app.tokenTx.deploy(deploys.find(d.deploy), { from: f.depFrom, recipient: account.shieldAddr(), rate: app.feeRate() }));
      return true;
    }
    if (d.dellabel) { state.labels = state.labels.filter((l) => l.m !== +d.dellabel); this.render(); return true; }
    if (t.hasAttribute('data-rmin')) { t.closest('.inrow').remove(); return true; }
    return false;
  }

  /** data-go: open another view (with the extra data-* that come with it). */
  go(t) {
    const { app, state, f } = this, d = t.dataset;
    app.rgb.message = ''; // RGB messages belong to the screen they were shown on
    if (d.go === 'home') { app.rgb.pending = null; app.rgb.sent = null; }
    if (d.recv) f.recvKind = d.recv;
    if (d.filter) f.coinFilter = d.filter;
    if (d.reset || ['send', 'shield'].includes(d.go)) { state.send = { stage: 'form' }; state.status.send = null; if (state.drop.stage !== 'review') state.drop = { stage: 'form' }; }
    if (d.reset || d.go === 'mint') { if (state.mint.stage === 'done') state.mint = { stage: 'form' }; state.status.mint = null; }
    // the Mint tab always opens Mint & deploy (Send / Inscribe are sub-pages of a token)
    if (t.closest('#nav') && d.go === 'mint' && ['send', 'transfer'].includes(f.mintMode)) { f.mintMode = 'mint'; state.mint = { stage: 'form' }; }
    if (d.go === 'shield') f.sendAmount = '';
    if (d.reset || d.go === 'ordinals') { if (state.ord?.done || d.go === 'ordinals') state.ord = {}; state.status.ord = null; }
    if (d.go === 'leaf') { if (d.leafside) f.leafFrom = d.leafside; state.leafSend = { stage: 'form' }; state.status.leaf = null; }
    if (d.go === 'mint' && f.mintMode === 'send') f.mintMode = 'mint';
    state.view = d.go;
    if (d.go === 'settings') app.sites.loadSites().then(() => this.render());
    this.render();
  }

  /** The Mint view in one of its modes, from a token page. */
  openMint(mode, setup) {
    const { state, f } = this;
    state.view = 'mint'; f.mintMode = mode; setup();
    state.mint = { stage: 'form' }; state.status.mint = null;
    this.render();
  }

  async recoverReservation(outpoint) {
    const { app, state, f } = this;
    const [txid, vout] = outpoint.split(':');
    const coin = app.coins.shieldedThenPublic().find((c) => c.txid === txid && c.vout === +vout);
    state.status.recover = ['Checking…', ''];
    this.render();
    try {
      const tick = await app.tokenTx.recoverReservation(coin, { tick: f.recTick, max: f.depMax, lim: f.depLim, selfMint: f.depWho === 'self', salt: f.recSalt });
      state.status.recover = null; f.recTick = ''; f.recSalt = '';
      this.toast(`${tick.toUpperCase()} reservation recovered`);
      await app.deploys.refresh();
    } catch (err) { state.status.recover = [friendly(err.message), 'err']; }
    this.render();
  }

  /** Clicks on buttons with an id. */
  async onButton(t) {
    const { app, state, f } = this;
    const { account, sync } = app;
    const review = async (slot, build) => { state[slot] = { stage: 'review', built: await build() }; state.status[slot] = null; this.render(); };
    switch (t.id) {
      case 'btnSync': sync.run(8); break;
      case 'btnOlder': sync.run(24, { older: true }); break;
      case 'btnReviewSend': {
        const shield = state.view === 'shield';
        f.poisonOk = false;
        // to the RGB balance: in a few coins (see rgbFundParts)
        const toRgb = !shield && !!app.rgb?.data?.address && String(f.sendTo).trim() === app.rgb.data.address;
        const amt = parseBtc(f.sendAmount, account.unit);
        await review('send', () => app.builder.send({ from: shield ? 'public' : f.sendFrom, to: shield ? 'self' : f.sendTo, amount: amt, rate: app.feeRate(), parts: toRgb ? rgbFundParts(amt) : 1 }));
        break;
      }
      case 'btnOrdReview': {
        const x = app.gallery.find(state.ord.sel);
        if (!x) throw new Error('That inscription is no longer in this wallet.');
        if (f.ordTo.trim() && app.lookAlike(f.ordTo.trim())) f.poisonOk = false;
        state.busy = true; state.status.ord = null; this.render();
        try {
          const built = await app.builder.sendInscription({ coinKey: x.coinKey, to: f.ordTo.trim() === account.shieldAddr() ? 'self' : f.ordTo, rate: app.feeRate() });
          state.ord = { sel: x.id, built };
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnOrdSend': {
        const b = state.ord.built;
        if (!b.toSelf && app.lookAlike(b.recipient) && !f.poisonOk) throw new Error('Tick the box to confirm the look-alike address.');
        state.busy = true; this.render();
        try {
          await app.broadcast(b.hex);
          if (!b.toSelf) app.rememberRecipient(b.recipient);
          app.afterBroadcast(b.spent, [b.txid]);
          app.gallery.items = app.gallery.items.filter((x) => x.coinKey !== b.coin.key);
          state.ord = { done: { txid: b.txid, kind: b.kind } }; f.ordTo = '';
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcAddMint': await this.addEcashMint(); break;
      case 'btnEcReceive': {
        const peek = peekToken(f.ecToken);
        if (!app.ecash.mints.some((m) => m.url === peek.mint)) await app.platform.requestOrigin(peek.mint);
        state.busy = true; state.status.ecash = null; this.render();
        try {
          const r = await app.ecash.receive(f.ecToken);
          f.ecToken = '';
          this.toast(`Received ${r.amount.toLocaleString('en-US')} sats`, 3000);
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcSend': {
        if (f.ecLock && app.lookAlike(f.ecLock.trim()) && !f.ecLockOk) throw new Error('This address looks like one you used before but is different. Check every character, then tick the box to lock to it anyway.');
        state.busy = true; state.status.ecash = null; this.render();
        try {
          const r = await app.ecash.send({ url: f.ecMint, amount: f.ecAmt, lockTo: f.ecLock.trim() });
          state.ecash = { sent: { token: r.token, amount: r.amount, lockTo: f.ecLock.trim() } };
          if (f.ecLock.trim()) app.rememberRecipient(f.ecLock.trim());
          f.ecAmt = ''; f.ecLock = '';
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcBtcReview': {
        const oc = app.ecash.onchain(f.ecMint), amt = Math.floor(Number(f.ecAmt));
        if (!(amt > 0)) throw new Error('Enter an amount in sats.');
        if (oc?.min && amt < oc.min) throw new Error(`This mint takes deposits of at least ${oc.min.toLocaleString('en-US')} sats.`);
        if (oc?.max && amt > oc.max) throw new Error(`This mint takes deposits of at most ${oc.max.toLocaleString('en-US')} sats.`);
        state.busy = true; state.status.ecash = ['Getting your deposit address…', '']; this.render();
        try {
          const d = await app.ecash.depositAddress(f.ecMint);
          const from = f.ecFrom === 'shielded' ? 'shielded' : 'public';
          const built = await app.builder.send({ from, to: d.request, amount: amt, rate: app.feeRate() });
          state.ecash = { btc: { built, from, url: f.ecMint, address: d.request, quote: d.quote } };
          state.status.ecash = null;
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcBtcSend': {
        const b = state.ecash.btc;
        state.busy = true; this.render();
        try {
          await app.broadcast(b.built.hex);
          app.afterBroadcast(b.built.spent || [b.built.coin.key], [b.built.txid]);
          await app.ecash.noteDeposit(b.quote, { txid: b.built.txid, amount: b.built.amount });
          app.ecash.watchQuote(b.quote, (s) => this.ecashPaid(s), { every: 30e3, forMs: 12 * 3600e3 });
          state.ecash = {}; f.ecAmt = '';
          this.toast('Sent. Your ecash appears once it confirms.', 3200);
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcTopUp': {
        state.busy = true; state.status.ecash = null; this.render();
        try {
          const q = await app.ecash.topUp({ url: f.ecMint, amount: f.ecAmt });
          state.ecash = { quote: q }; f.ecAmt = '';
          app.ecash.watchQuote(q.quote, (s) => this.ecashPaid(s));
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcQuote': {
        state.busy = true; state.status.ecash = null; this.render();
        try { state.ecash = { pay: await app.ecash.quotePay({ url: f.ecMint, invoice: f.ecInvoice }) }; } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcPay': {
        state.busy = true; state.status.ecash = null; this.render();
        try {
          const r = await app.ecash.pay(state.ecash.pay);
          state.ecash = {}; f.ecInvoice = '';
          this.toast(`Paid ${r.paid.toLocaleString('en-US')} sats${r.fee > 0 ? ` · fee ${r.fee}` : ''}`, 3000);
        } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnEcRestore': {
        state.busy = true; state.status.ecmint = ['Asking your mints…', '']; this.render();
        try {
          const found = await app.ecash.restore();
          state.status.ecmint = [found ? `Found ${found.toLocaleString('en-US')} sats of ecash.` : 'Nothing new found. Your ecash is all here.', 'ok'];
        } catch (err) { state.status.ecmint = [friendly(err.message), 'err']; } finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnLeafReview':
        f.poisonOk = false;
        state.status.leaf = ['Building…', '']; this.render();
        state.leafSend = { stage: 'review', built: await app.leaf.build({ from: f.leafFrom === 'shielded' ? 'shielded' : 'public', to: f.leafTo, amount: f.leafAmt, rate: app.feeRate() }) };
        state.status.leaf = null; this.render(); break;
      case 'btnLeafConfirm': {
        const b = state.leafSend.built;
        state.busy = true; this.render();
        try { await app.leaf.confirm(b); state.leafSend = { stage: 'done', built: b }; f.leafAmt = ''; f.leafTo = ''; }
        finally { state.busy = false; this.render(); }
        break;
      }
      case 'btnConfirmSend': await this.confirmSend(); break;
      case 'btnReviewDrop': await review('drop', () => app.airdrop.build({ from: f.dropFrom, text: f.dropText, each: Number(String(f.dropEach || '').replace(/[^\d]/g, '')), rate: app.feeRate() })); break;
      case 'btnConfirmDrop': await this.confirmDrop(); break;
      case 'btnSignOffline': {
        const b = state.send.built;
        if (!b.toSelf && app.lookAlike(b.recipient) && !f.poisonOk) throw new Error('Tick the box to confirm the look-alike address.');
        if (!b.toSelf) app.rememberRecipient(b.recipient);
        app.offline.keepSigned(b);
        state.send = { stage: 'offline', built: b };
        f.sendAmount = ''; f.sendTo = '';
        this.render();
        app.offline.flush();
        break;
      }
      case 'btnRelay': {
        try {
          const { payment, toPublic, isNew } = app.offline.addFromText(f.relayText);
          f.relayText = '';
          state.status.relay = [isNew ? `Payment of ${fmtBtc(payment.amount)} ${account.unit} added.${toPublic ? ` ${fmtBtc(toPublic)} goes to your Public address.` : ''} It goes out as soon as you're online.` : 'You already have this payment.', 'ok'];
        } catch (err) { state.status.relay = [err.message, 'err']; }
        this.render();
        app.offline.flush();
        break;
      }
      case 'btnReviewMint': {
        const recipient = f.mintTo === 'self' ? account.shieldAddr() : f.mintOther.trim();
        await review('mint', () => app.tokenTx.mint({ from: f.mintFrom, tick: f.mintTick, amt: f.mintAmt, recipient, rate: app.feeRate() }));
        break;
      }
      case 'btnReviewTransfer': await review('mint', () => app.tokenTx.transferInscribe({ tick: f.trTick, amt: f.trAmt, from: f.trFrom, rate: app.feeRate() })); break;
      case 'btnReviewPredeploy': await review('mint', () => app.tokenTx.predeploy({ from: f.depFrom, tick: f.depTick, max: f.depMax, lim: f.depLim, rate: app.feeRate(), resTo: f.depResTo, selfMint: f.depWho === 'self' })); break;
      case 'btnReviewTSend': await review('mint', () => app.tokenTx.send({ tick: f.tsTick, amt: f.tsAmt, to: f.tsTo, from: f.tsFrom, rate: app.feeRate() })); break;
      case 'btnConfirmMint': await this.confirmMint(); break;
      case 'btnScan': this.scanPasted(); break;
      case 'btnResetScan': {
        // ask once more, then rebuild the list from the chain since the wallet was made (coins never vanish)
        if (!this.resetAsked || Date.now() - this.resetAsked > 8000) {
          this.resetAsked = Date.now();
          app.setStatus('scan', 'Tap Reset coin list again to confirm. MASKED then scans again from when this wallet was created; your coins come back as it goes.', 'err');
          break;
        }
        this.resetAsked = 0;
        const keys = account.keys, tip = sync.tip || sync.progress?.topHeight;
        sync.cancel(); sync.forgetProgress(); app.coins.forgetShielded();
        const since = keys?.birthday || Date.now() - 30 * 864e5;
        if (keys) keys.fresh = false;
        sync.tip = tip;
        const msg = tip ? sync.rescan(Math.min(3650, Math.ceil((Date.now() - since) / 864e5) + 1)) : '';
        app.setStatus('scan', tip ? `Coin list cleared. ${msg}` : 'Coin list cleared. Tap refresh to scan again.', 'ok');
        break;
      }
      case 'btnReveal': await app.lock.reveal(); break;
      case 'btnUnlock': await app.lock.unlock(); break;
      case 'btnIdxSave': {
        try { await this.permAsk; await app.tokens.saveIndexer($('#idxUrl').value); state.status.idx = [app.tokenServer.url() ? `Connected · block ${app.tokens.idx?.height?.toLocaleString()}` : 'Indexer turned off.', 'ok']; }
        catch (err) { state.status.idx = [err.message, 'err']; }
        this.render(); break;
      }
      case 'btnIdxOff': await app.tokens.saveIndexer(''); state.status.idx = ['Indexer turned off.', 'ok']; this.render(); break;
      case 'btnSrvSave':
        state.status.srv = ['Checking…', '']; this.render();
        try {
          await app.servers.saveCustom($('#srvUrl').value, { requestPermission: () => this.permAsk });
          app.rgb?.serversChanged?.();
          state.status.srv = [app.servers.custom() ? 'Saved. Your server is used first.' : 'Using public servers.', 'ok'];
        } catch (err) { state.status.srv = [friendly(err.message), 'err']; }
        this.render(); sync.run(4); break;
      case 'btnSrvOff': await app.servers.saveCustom(''); app.rgb?.serversChanged?.(); state.status.srv = ['Using public servers.', 'ok']; this.render(); break;
      case 'btnScanSave':
        state.status.scansrv = ['Checking…', '']; this.render();
        try {
          await app.scanServer.save($('#scanUrl').value, { requestPermission: () => this.permAsk });
          state.status.scansrv = [app.scanServer.url() ? 'Saved. Shielded scanning now uses your scan server.' : 'Scan server off.', 'ok'];
        } catch (err) { state.status.scansrv = [friendly(err.message), 'err']; }
        this.render(); break;
      case 'btnScanDefault':
        app.scanServer.useDefault();
        state.status.scansrv = [`Using ${EsploraPool.hostOf(app.scanServer.defaultUrl)}.`, 'ok']; this.render();
        sync.run(4); break;
      case 'btnScanOff': await app.scanServer.save(''); state.status.scansrv = ['Scan server off.', 'ok']; this.render(); break;
      case 'btnPanel': case 'panelBtn': await app.platform.openSidePanel(); break;
      case 'btnOnboard': await app.lock.onboard(); break;
      case 'btnMigrate': await app.lock.migrate(); break;
      case 'btnChangePw': await app.lock.changePassword(); break;
      case 'btnBackedUp': state.view = 'home'; app.lock.startWallet(); break;
      case 'btnRaw': this.loadRawKeys(); break;
      case 'btnExample': app.loadExample(); app.resetWallet(); this.f.scanText = JSON.stringify(app.example.tx); this.scanPasted(); state.view = 'home'; this.render(); break;
      case 'btnLabel': this.addLabel(); break;
      case 'btnAddIn': $('#sendInputs').insertAdjacentHTML('beforeend', SettingsView.inputRow()); break;
      case 'btnCalc': { try { state.calc = { out: this.computeOutputs() }; } catch (err) { state.calc = { err: err.message }; } this.render(); break; }
      default: break;
    }
  }

  async confirmDrop() {
    const { app, state, f } = this;
    const b = state.drop.built;
    state.busy = true; this.render();
    try {
      await app.broadcast(b.hex);
      state.drop = { stage: 'done', built: b };
      f.dropText = '';
      app.afterBroadcast(b.spent, [b.txid]);
    } finally { state.busy = false; this.render(); }
  }

  async confirmSend() {
    const { app, state, f } = this;
    const b = state.send.built;
    if (!b.toSelf && app.lookAlike(b.recipient) && !f.poisonOk) throw new Error('Tick the box to confirm the look-alike address.');
    state.busy = true; this.render();
    try {
      await app.broadcast(b.hex);
      state.send = { stage: 'done', built: b };
      f.sendAmount = ''; f.sendTo = ''; f.poisonOk = false;
      if (!b.toSelf) app.rememberRecipient(b.recipient);
      app.afterBroadcast(b.spent || [b.coin.key], [b.txid]);
    } finally { state.busy = false; this.render(); }
  }

  /** Broadcast a reviewed mint, reservation, deploy, transfer or token send, and record it. */
  async confirmMint() {
    const { app, state, f } = this;
    const { inscriptions: ins, deploys } = app;
    const b = state.mint.built;
    state.busy = true; this.render();
    try {
      await app.broadcast(b.commitHex);
      await app.broadcast(b.revealHex);
      if (b.op === 'tsend') {
        await app.broadcast(b.sendHex);
        if (b.fromKind === 'public') app.pending.add('send', b.tick, b.amt, b.revealTxid);
        app.transfers.addSend(b);
        ins.set(`${b.sendTxid}:0`, { brc20: true, op: 'transfer', tick: b.tick, amt: b.amt, id: b.inscriptionId });
        f.tsAmt = ''; f.tsTo = '';
        state.mint = { stage: 'done', built: b };
        app.afterBroadcast(b.spent, [b.commitTxid, b.revealTxid, b.sendTxid]);
        return;
      }
      ins.set(`${b.revealTxid}:${b.revealOut}`, { brc20: true, op: b.op, tick: b.tick, amt: b.amt, max: b.max, id: b.inscriptionId });
      if (b.op === 'mint') app.mints.prepend({ tick: b.tick, amt: b.amt, revealTxid: b.revealTxid, revealOut: b.revealOut, pkscript: b.recipientSpk, inscriptionId: b.inscriptionId, to: b.toSelf ? 'shielded' : b.recipient === app.account.pubAddr() ? 'public' : 'other', recipient: b.recipient, at: Date.now(), height: null });
      if (b.op === 'predeploy') deploys.save([...deploys.list(), { tick: b.tick, max: b.max, lim: b.lim, selfMint: !!b.selfMint, salt: b.salt, hash: b.hash, pkscript: b.pkscript, predeployTxid: b.revealTxid, predeployId: b.inscriptionId, height: null, status: 'reserved', at: Date.now() }]);
      if (b.op === 'deploy') deploys.update(b.tick, { status: 'deployed', deployTxid: b.revealTxid, deployId: b.inscriptionId, loc: { txid: b.revealTxid, vout: b.revealOut } });
      if (b.op === 'mint' && b.selfMint) {
        // the deploy inscription came back to us in output 0
        const dep = deploys.find(b.tick);
        deploys.update(b.tick, { loc: { txid: b.revealTxid, vout: 0 } });
        ins.set(`${b.revealTxid}:0`, { brc20: true, op: 'deploy', tick: b.tick, id: dep?.deployId });
      }
      if (b.op === 'deploy') ins.set(`${b.revealTxid}:0`, { brc20: true, op: 'predeploy', tick: b.tick, id: (deploys.find(b.tick) || {}).predeployId });
      if (b.op === 'predeploy') f.depTick = '';
      if (b.op === 'transfer') {
        ins.set(`${b.revealTxid}:${b.revealOut}`, { brc20: true, op: 'transfer', tick: b.tick, amt: b.amt, id: b.inscriptionId, ready: true });
        app.pending.add('transfer', b.tick, b.amt, b.revealTxid);
        f.trAmt = '';
      }
      state.mint = { stage: 'done', built: b };
      app.afterBroadcast(b.spent, [b.commitTxid, b.revealTxid]);
    } finally { state.busy = false; this.render(); }
  }

  /** Ecash: add the typed mint (asks Chrome for permission to reach it first, in the click). */
  async addEcashMint() {
    const { app, state, f } = this;
    try {
      const url = normalizeMint(f.ecNewMint);
      await app.platform.requestOrigin(url);
      state.status.ecmint = ['Connecting…', '']; this.render();
      await app.ecash.addMint(url);
      f.ecNewMint = ''; f.ecMint = url; state.status.ecmint = null;
      if (!f.ecMode) f.ecMode = 'topup';
      this.toast('Mint added');
    } catch (err) { state.status.ecmint = [friendly(err.message), 'err']; }
    this.render();
  }

  /** An ecash top-up invoice was paid. */
  ecashPaid(s) {
    const { state } = this;
    if (state.ecash?.quote) state.ecash = {};
    state.status.ecash = null;
    this.toast(`+${s.toLocaleString('en-US')} sats of ecash`, 3000);
    this.render();
  }

  /** Settings → Coins → Find a payment manually. */
  scanPasted() {
    const { app } = this;
    const text = String(this.f.scanText || '').trim();
    if (!text) return app.setStatus('scan', 'Paste transaction JSON first.', 'err');
    if (!app.account.keys) return app.setStatus('scan', 'Set up a wallet first.', 'err');
    try { JSON.parse(text); } catch { return app.setStatus('scan', 'That is not valid JSON.', 'err'); }
    const { count, hits, errs } = app.scanner.scanPasted(text);
    app.setStatus('scan', `Checked ${count} transaction${count === 1 ? '' : 's'} · ${hits} shielded payment${hits === 1 ? '' : 's'} found${errs ? ` · ${errs} unreadable` : ''}.`, hits ? 'ok' : errs ? 'err' : '');
    return undefined;
  }

  loadRawKeys() {
    const { app } = this;
    const s = $('#rawScan').value.trim(), p = $('#rawSpend').value.trim();
    if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error('Scan key must be 64 hex characters.');
    if (!/^([0-9a-fA-F]{64}|0[23][0-9a-fA-F]{64})$/.test(p)) throw new Error('Spend key must be 64-hex private or 66-hex public key.');
    this.state.wallet = Keyring.fromKeys(b2n(fromHex(s)), fromHex(p), 'keys');
    app.resetWallet();
    app.setStatus('wallet', this.state.wallet.bSpend === null ? 'Watch-only wallet loaded.' : 'Keys loaded.', 'ok');
    app.sync.run(6);
  }

  addLabel() {
    const { state } = this;
    const m = Number($('#labM').value);
    if (!Number.isInteger(m) || m < 1 || m > 0xffffffff) throw new Error('Label number must be 1 or higher.');
    if (state.labels.some((l) => l.m === m)) throw new Error(`Label ${m} already exists.`);
    state.labels.push({ m, note: $('#labNote').value.trim() });
    state.labels.sort((a, b) => a.m - b.m);
    this.render();
  }

  /** Advanced → Shielded output calculator: outputs for a transaction built in another wallet. */
  computeOutputs() {
    const codec = this.app.account.codec;
    const rows = $$('#sendInputs .inrow');
    const allOutpoints = [], eligible = [];
    rows.forEach((r, i) => {
      const op = $('[data-f=op]', r).value.trim();
      const m = op.match(/^([0-9a-fA-F]{64}):(\d+)$/);
      if (!m) throw new Error(`Input ${i + 1}: outpoint must look like <txid>:<vout>`);
      const type = $('[data-f=type]', r).value;
      allOutpoints.push({ txid: m[1].toLowerCase(), vout: +m[2] });
      if (type === 'other') return;
      const keyField = $('[data-f=key]', r).value;
      if (!keyField.trim()) throw new Error(`Input ${i + 1}: enter its private key, or set it to "Not eligible"`);
      eligible.push({ txid: m[1].toLowerCase(), vout: +m[2], privKey: Keyring.parsePriv(keyField), taproot: type === 'p2tr' });
    });
    if (!rows.length) throw new Error('Add at least one input');
    const recips = String(this.f.calcRecips || '').split(/[\s,]+/).filter(Boolean);
    if (!recips.length) throw new Error('Add at least one shielded address');
    for (const a of recips) if (codec.kind(a).kind !== 'shielded') throw new Error(`${short(a, 8)}: ${codec.kind(a).text || 'not a shielded address'}`);
    return sp.createOutputs(eligible, allOutpoints, recips);
  }
}

