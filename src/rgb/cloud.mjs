// Encrypted cloud backup for RGB (mainnet, and the test networks on paths of their own).
//
// What leaves the browser is the RGB backup MASKED already makes (encrypted with a key from the recovery phrase),
// encrypted a second time with a cloud key, padded to a fixed size and signed. The server stores opaque bytes under
// a random-looking ID; it never sees the phrase, the keys, the tokens or the addresses.
//
// Keys, all from the recovery phrase (and passphrase) on their own path, never MASKED's coin keys:
//   material = SHA-256("MASKED/rgb-cloud/v1\n" + words + "\n" + passphrase)
//   encKey   = HMAC-SHA256(material, "enc")    AES-256-GCM
//   signKey  = HMAC-SHA256(material, "sign")   BIP340 Schnorr (secp256k1)
//   id       = x-only public key of signKey    (the storage name; the server checks signatures against it)
// Every upload has a version that only goes up. The server refuses an older or equal version, so it can't be
// replaced by a replay; the browser refuses a version older than the last one it saved or restored, and the
// version is bound into the encryption (AAD), so the server can't relabel an old backup as new.
import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { bytesToHex, concatBytes } from '@noble/hashes/utils';
import { b64, unb64 } from './bytes.mjs';

export const CLOUD_URL = 'https://scan.maskedwallet.com/rgb-vault/v1/backup/';
export const CLOUD_KEY = 'masked.rgb.cloud'; // '0' = switched off; anything else = on (the default)
const DOMAIN = 'MASKED rgb cloud v1';
const te = new TextEncoder(), td = new TextDecoder();
/** Padded sizes: the server learns only roughly how big a backup is. */
// above 8 MB in 2 MB steps (it was 8 then 16): a 13 MB backup uploads 14 MB, not 16. Any size opens in any version.
const BUCKETS = [64, 256, 1024, 2048, 4096, 8192, 10240, 12288, 14336, 16384, 20480, 24576, 28672, 32768].map((k) => k * 1024);
export const CLOUD_MAX = BUCKETS[BUCKETS.length - 1] - 4;
/**
 * Up to 2.32.8 the biggest backup was 16 MB, not compressed. A backup that no longer fits that is gzipped (and may use
 * the 24 and 32 MB sizes); smaller ones stay exactly as before, so an older MASKED still opens them. Opening tells
 * them apart by the gzip header (a plain backup is JSON: it starts with "{").
 */
const PLAIN_MAX = 16384 * 1024 - 4;
const GZ = (a) => a.length > 2 && a[0] === 0x1f && a[1] === 0x8b;
async function gz(bytes, kind) {
  const S = kind === 'gzip' ? CompressionStream : DecompressionStream;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new S('gzip'))).arrayBuffer());
}
export async function packPlain(json) {
  const raw = te.encode(json);
  return raw.length <= PLAIN_MAX ? raw : gz(raw, 'gzip');
}
export async function unpackPlain(bytes) { return td.decode(GZ(bytes) ? await gz(bytes, 'gunzip') : bytes); }

/**
 * The cloud key material (32 bytes, hex) from the recovery phrase. It opens only the RGB cloud backup of one network:
 * mainnet keeps its original path; each test network has its own, so their backups never meet.
 * @param {{ words: string, passphrase?: string }} secret @param {string} [net] RGB profile id ('mainnet', 'public', …)
 */
export function cloudMaterial(secret, net = 'mainnet') {
  if (!secret?.words) throw new Error('Unlock your wallet first.');
  const label = net === 'mainnet' ? 'MASKED/rgb-cloud/v1' : `MASKED/rgb-cloud/v1/${net}`;
  return bytesToHex(sha256(te.encode(`${label}\n${secret.words}\n${secret.passphrase || ''}`)));
}

/** @param {{ words: string, passphrase?: string }} secret @param {string} [net] */
export async function cloudKeys(secret, net = 'mainnet') { return cloudKeysFrom(cloudMaterial(secret, net)); }

/** The cloud keys from their material (automatic sales back up without the recovery phrase). */
export async function cloudKeysFrom(materialHex) {
  if (!/^[0-9a-f]{64}$/.test(String(materialHex))) throw new Error('Bad cloud key material.');
  const material = Uint8Array.from(materialHex.match(/../g).map((b) => parseInt(b, 16)));
  const signKey = hmac(sha256, material, te.encode('sign'));
  const id = bytesToHex(schnorr.getPublicKey(signKey));
  const encKey = await crypto.subtle.importKey('raw', hmac(sha256, material, te.encode('enc')), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { id, signKey, encKey };
}

const putMessage = (id, version, iv, data) => sha256(te.encode(`${DOMAIN}\nPUT\n${id}\n${version}\n${bytesToHex(sha256(concatBytes(iv, data)))}`));
/** 2.32.35: the active-device lease (one copy of a wallet uses RGB at a time). */
export const leaseMessage = (id, device, at, mode) => sha256(te.encode(`${DOMAIN}\nLEASE\n${id}\n${device}\n${at}\n${mode}`));
const deleteMessage = (id, at) => sha256(te.encode(`${DOMAIN}\nDELETE\n${id}\n${at}`));
const aad = (id, version) => te.encode(`${DOMAIN}|${id}|${version}`);

export function pad(bytes) {
  const size = BUCKETS.find((b) => b >= bytes.length + 4);
  if (!size) throw new Error('This RGB backup is too large for the cloud. Save a backup file instead.');
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}
export function unpad(bytes) {
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (n > bytes.length - 4) throw new Error('Damaged cloud backup.');
  return bytes.slice(4, 4 + n);
}

/** Seal a backup envelope (the object SignetWallet.backup() returns) for upload. */
export async function seal(keys, envelope, version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Bad cloud backup version.');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(keys.id, version) }, keys.encKey, pad(await packPlain(JSON.stringify(envelope)))));
  const sig = schnorr.sign(putMessage(keys.id, version, iv, data), keys.signKey);
  return { v: 1, version, iv: b64(iv), data: b64(data), sig: bytesToHex(sig) };
}

/** Check and open what the server returned. Throws if it isn't ours, was changed, or is older than `minVersion`. */
export async function open(keys, body, minVersion = 0) {
  if (body?.v !== 1 || !Number.isSafeInteger(body.version) || body.version < 1) throw new Error('Not a MASKED RGB cloud backup.');
  if (body.version < minVersion) throw new Error('The cloud returned an older RGB backup than this browser last saved. Not restored.');
  const iv = unb64(body.iv), data = unb64(body.data);
  if (!schnorr.verify(body.sig, putMessage(keys.id, body.version, iv, data), keys.id)) throw new Error('The cloud backup signature does not match this wallet. Not restored.');
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(keys.id, body.version) }, keys.encKey, data); } catch { throw new Error('The cloud backup could not be decrypted with this wallet.'); }
  return JSON.parse(await unpackPlain(unpad(new Uint8Array(plain))));
}

// ---- the contract vault (add-only): each NFT contract on its own, never replaced, never deleted ----
// The same keys as the backups; what's signed is the SHA-256 of the encrypted upload (its name on the server).
const CONTRACT_DOMAIN = 'MASKED rgb contracts v1';
const contractKey = (iv, data) => bytesToHex(sha256(concatBytes(iv, data)));
const contractMessage = (id, key) => sha256(te.encode(`${CONTRACT_DOMAIN}\nPUT\n${id}\n${key}`));
const contractAad = (id) => te.encode(`${CONTRACT_DOMAIN}|${id}`);

/** Encrypt and sign one contract record (a plain object) for the vault. */
export async function sealContract(keys, record) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: contractAad(keys.id) }, keys.encKey, te.encode(JSON.stringify(record))));
  const key = contractKey(iv, data);
  return { v: 1, iv: b64(iv), data: b64(data), sig: bytesToHex(schnorr.sign(contractMessage(keys.id, key), keys.signKey)), key };
}
/** Check and open one contract the vault returned (throws if it isn't this wallet's or was changed). */
export async function openContract(keys, body) {
  if (body?.v !== 1) throw new Error('Not a MASKED contract.');
  const iv = unb64(body.iv), data = unb64(body.data);
  if (!schnorr.verify(body.sig, contractMessage(keys.id, contractKey(iv, data)), keys.id)) throw new Error('The contract\'s signature does not match this wallet.');
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: contractAad(keys.id) }, keys.encKey, data); } catch { throw new Error('The contract could not be decrypted with this wallet.'); }
  return JSON.parse(td.decode(plain));
}

export class CloudError extends Error {
  constructor(message, status = 0, latest = 0) { super(message); this.status = status; this.latest = latest; }
}

/** The small HTTP client. `fetchFn` and `base` are swappable for tests. */
export class RgbCloud {
  constructor({ fetchFn = (url, init) => globalThis.fetch(url, init), base = CLOUD_URL, timeout = 20000 } = {}) {
    this.fetchFn = fetchFn; this.base = base; this.timeout = timeout;
    /** @type {number|null} Optional override for the retry wait on a 502/503/504 (ms); defaults to 1500. */
    this.retryMs = null;
  }
  /**
   * 2.32.35: a big upload gets time for its size (20 s, plus 15 s a MB, at most 5 minutes): over a slow VPN a 10 MB
   * backup took longer than 20 s, was cut off and reported "not saved", though it often reached the server. A read
   * that fails to connect, or meets a busy server (502, 503, 504), is tried once more after a short wait.
   */
  async call(method, id, body, base = this.base) {
    const text = body ? JSON.stringify(body) : undefined;
    const ms = Math.min(300_000, this.timeout + Math.ceil((text?.length || 0) / 1048576) * 15_000);
    const once = async () => {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
      try {
        const res = await this.fetchFn(base + id, { method, signal: ctl.signal, headers: text ? { 'content-type': 'application/json' } : {}, body: text, cache: 'no-store', credentials: 'omit' });
        const json = await res.json().catch(() => ({}));
        return { status: res.status, json };
      } catch { return null; }
      finally { clearTimeout(t); }
    };
    let r = await once();
    // only reads again: an upload that timed out may have arrived (the pending note tells), and a second one would collide
    if (method === 'GET' && (!r || [502, 503, 504].includes(r.status))) { await new Promise((ok) => setTimeout(ok, this.retryMs ?? 1500)); r = await once(); }
    if (!r) throw new CloudError('Could not reach the MASKED backup server.');
    return r;
  }
  /** The lease address (next to the backups'). */
  get leaseBase() { return this.base.replace(/backup\/?$/, 'lease/'); }
  /** Who uses RGB now: { device, until, since } (device '' when free). */
  async leaseGet(id) {
    const { status, json } = await this.call('GET', id, undefined, this.leaseBase);
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return { device: String(json?.device || ''), until: Number(json?.until) || 0, since: Number(json?.since) || 0 };
  }
  /**
   * Claim (or renew), take (from another device, on purpose) or release the lease. Returns { mine, device, until,
   * since, took }: mine = false when another device holds it (a claim only). A server without leases: mine, quietly.
   * @param {{ id: string, signKey: Uint8Array }} keys @param {string} device @param {'claim'|'take'|'release'} mode
   */
  async leasePut(keys, device, mode) {
    const at = Math.max(Date.now(), (this.leaseAt || 0) + 1); this.leaseAt = at;
    const sig = bytesToHex(schnorr.sign(leaseMessage(keys.id, device, at, mode), keys.signKey));
    const { status, json } = await this.call('PUT', keys.id, { v: 1, device, at, mode, sig }, this.leaseBase);
    if (status === 404 || status === 405) return { mine: true, device, until: 0, since: 0, took: '', none: true };
    if (status !== 200 && status !== 409) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return { mine: status === 200 && (mode === 'release' || json?.device === device), device: String(json?.device || ''), until: Number(json?.until) || 0, since: Number(json?.since) || 0, took: String(json?.took || '') };
  }
  /** @returns {Promise<any|null>} the latest stored backup body, or null if there is none */
  async latest(id) {
    const { status, json } = await this.call('GET', id);
    if (status === 404) return null;
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return json;
  }
  /**
   * The latest version number stored (0: none). Asks for the head only (`?head=1`); a server without that answers
   * with the whole backup, and its version is read from it.
   */
  async version(id) {
    let { status, json } = await this.call('GET', `${id}?head=1`);
    // a server that doesn't know ?head=1 may not find the path with it: ask plainly
    if (status === 404 || status === 400) ({ status, json } = await this.call('GET', id));
    if (status === 404) return 0;
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return Number(json?.version) || 0;
  }
  /** Every stored version: [{ version, at, bytes }] newest first ([] when none, or a server that keeps no list). */
  async list(id) {
    const { status, json } = await this.call('GET', `${id}?list=1`);
    if (status === 404) return [];
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return Array.isArray(json?.versions) ? json.versions : [];
  }
  /** One stored version's body, or null. */
  async get(id, version) {
    const { status, json } = await this.call('GET', `${id}?version=${Number(version)}`);
    if (status === 404) return null;
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return json;
  }
  async put(id, sealed) {
    const { status, json } = await this.call('PUT', id, sealed);
    if (status === 409) throw new CloudError('A newer RGB cloud backup was saved from another browser.', 409, Number(json?.latest) || 0);
    if (status !== 200 && status !== 201) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return json;
  }
  /** The contract vault's address (next to the backups'). */
  get contractsBase() { return this.base.replace(/backup\/?$/, 'contracts/'); }
  async callContracts(method, path, body) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), this.timeout);
    try {
      const res = await this.fetchFn(this.contractsBase + path, { method, signal: ctl.signal, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'omit' });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    } catch { throw new CloudError('Could not reach the MASKED backup server.'); }
    finally { clearTimeout(t); }
  }
  /** Store one sealed contract (sealContract). Stored before, or now: fine. */
  async contractPut(id, sealed) {
    const { key, ...body } = sealed;
    const { status, json } = await this.callContracts('PUT', id, body);
    if (status !== 200 && status !== 201) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return json;
  }
  /** Every stored contract: [{ key, at, bytes }] ([] on a server without the vault). */
  async contractList(id) {
    const { status, json } = await this.callContracts('GET', id);
    if (status === 404) return [];
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return Array.isArray(json?.items) ? json.items : [];
  }
  async contractGet(id, key) {
    const { status, json } = await this.callContracts('GET', `${id}/${key}`);
    if (status === 404) return null;
    if (status !== 200) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
    return json;
  }
  /** Delete every stored version (signed, timestamped). */
  async remove(keys) {
    const at = Date.now();
    const sig = bytesToHex(schnorr.sign(deleteMessage(keys.id, at), keys.signKey));
    const { status, json } = await this.call('DELETE', keys.id, { at, sig });
    if (status !== 200 && status !== 404) throw new CloudError(json?.error || `Backup server error (${status}).`, status);
  }
}
export const _msg = { putMessage, deleteMessage, leaseMessage };
