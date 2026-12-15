// Wallet log: the wallet's own status lines ([MASKED] …) kept in memory so Settings can show them without the
// browser console. Only lines tagged [MASKED] are kept; nothing is stored or sent, and it's gone when MASKED closes.
// A line that looks like it carries a secret is dropped, never shown.

const MAX = 300;
const SECRET = /\b[xtyzuv]prv|\b(mnemonic|seed phrase|recovery phrase|private key|privkey|wif)\b/i;

/** @param {any} a */
const fmt = (a) => {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.message;
  try { return JSON.stringify(a); } catch { return String(a); }
};

export class WalletLog {
  constructor(max = MAX) {
    this.max = max;
    /** @type {{t:number, level:string, text:string}[]} */
    this.list = [];
  }

  /** Keep one console call if it's a [MASKED] line. Returns true when kept. */
  add(level, args) {
    if (!args?.length || typeof args[0] !== 'string' || !args[0].startsWith('[MASKED]')) return false;
    const text = args.map(fmt).join(' ').replace(/^\[MASKED\]\s*/, '').slice(0, 600);
    if (SECRET.test(text)) return false;
    this.list.push({ t: Date.now(), level, text });
    if (this.list.length > this.max) this.list.splice(0, this.list.length - this.max);
    return true;
  }

  /** Newest first. */
  lines(n = this.max) { return this.list.slice(-n).reverse(); }

  clear() { this.list = []; }

  /** Plain text, oldest first, for copying. */
  text() { return this.list.map((x) => `${new Date(x.t).toISOString()} ${x.level} ${x.text}`).join('\n'); }

  /** Wrap console.log/info/warn/error once; every call still reaches the real console. */
  install(con = globalThis.console) {
    const c = /** @type {any} */ (con);
    if (!c || c.__maskedLog) return this;
    for (const level of ['log', 'info', 'warn', 'error']) {
      const orig = typeof c[level] === 'function' ? c[level].bind(c) : null;
      if (!orig) continue;
      c[level] = (...args) => { try { this.add(level, args); } catch { /* never break logging */ } return orig(...args); };
    }
    c.__maskedLog = this;
    return this;
  }
}

export const walletLog = new WalletLog();
