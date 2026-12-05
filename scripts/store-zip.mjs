// The Chrome Web Store / Edge package: npm run store-zip → ../masked-<version>-store.zip
// Builds extension/ first, then refuses unless the RGB engine is MASKED's own (vendor/rgb-lib-wasm from engine/build.sh,
// with the wallet upgrade and swaps). The npm engine would make RGB refuse to open for everyone who updates.
// The manifest `key` is left out: the Store gives the extension its own.
import { execFileSync } from 'node:child_process';
import { cp, readFile, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingEngineFeatures } from './check-engine.mjs';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (msg) => { console.error(`\nNOT MADE: ${msg}\n`); process.exit(1); };

if (!existsSync(resolve(root, 'vendor/rgb-lib-wasm/rgb_lib_wasm_bindings_bg.wasm'))) fail('vendor/rgb-lib-wasm is missing. Run: bash engine/build.sh');
execFileSync(process.execPath, [resolve(root, 'scripts/build-extension.mjs'), 'extension'], { cwd: root, stdio: 'inherit' });

const ext = resolve(root, 'extension');
const missing = await missingEngineFeatures(join(ext, 'rgb-lib.wasm'));
if (missing.length) fail(`the RGB engine in extension/ has no ${missing.join(', ')} functions: it is not MASKED's engine. Run: bash engine/build.sh`);

// a build path from the machine that built the engine (a home folder) must not ship inside it
const wasmBytes = await readFile(join(ext, 'rgb-lib.wasm'));
const home = (await import('node:os')).homedir();
if (home && home.length > 3 && wasmBytes.toString('latin1').includes(home)) fail(`the RGB engine contains this computer's home folder (${home}). Rebuild it with engine/build.sh (it strips local paths).`);

const manifest = JSON.parse(await readFile(join(ext, 'manifest.json'), 'utf8'));
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (manifest.version !== version) fail(`manifest says ${manifest.version}, package.json says ${version}`);

const tmp = await mkdtemp(join(tmpdir(), 'masked-store-'));
await cp(ext, tmp, { recursive: true });
delete manifest.key;
await writeFile(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const zip = resolve(root, '..', `masked-${version}-store.zip`);
await rm(zip, { force: true });
execFileSync('zip', ['-qr', '-X', zip, '.', '-x', '.*', '-x', '*/.*'], { cwd: tmp, stdio: 'inherit' });
await rm(tmp, { recursive: true, force: true });
// M-11: what this package was built from, kept next to it (and worth keeping with each release)
const sha = (b) => createHash('sha256').update(b).digest('hex');
let commit = 'unknown', dirty = '';
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(); dirty = execFileSync('git', ['status', '--porcelain', '--', 'src', 'scripts', 'engine', 'package.json', 'package-lock.json'], { cwd: root }).toString().trim(); } catch { /* not a git checkout */ }
const sums = [
  `MASKED ${version} Chrome Web Store package`,
  `built ${new Date().toISOString()}`,
  `source commit ${commit}${dirty ? ' (with uncommitted changes to src, scripts or engine)' : ''}`,
  `${sha(await readFile(zip))}  ${zip.split('/').pop()}`,
  `${sha(wasmBytes)}  rgb-lib.wasm (RGB engine)`,
  `${sha(await readFile(resolve(root, 'engine/masked-b5.patch')))}  engine/masked-b5.patch`,
].join('\n') + '\n';
await writeFile(resolve(root, '..', `masked-${version}-store.sha256.txt`), sums);
console.log(`\nStore zip: ${zip}\nversion ${version} · MASKED RGB engine (upgrade + swaps) · no manifest key\n${sums}`);
if (dirty) console.warn('WARNING: built with uncommitted changes to src, scripts or engine. Commit them so the release can be traced to its source.');
