import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin') throw new Error('Build macOS releases on macOS.');
const stage = path.join(root, '.release-staging', 'resources');
// Heavy translate/typography runtime ships as a separate on-demand download.
const pack = path.join(root, '.release-staging', 'translate-pack');
fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(pack, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.mkdirSync(pack, { recursive: true });
const pythonRoot = path.join(root, '.retain-python');
const installed = fs.existsSync(pythonRoot) && fs.readdirSync(pythonRoot).find(name => name.startsWith('cpython-3.12.14-'));
if (!installed) throw new Error('Run npm run setup:runtime before packaging.');
fs.cpSync(path.join(pythonRoot, installed), path.join(pack, 'python'), { recursive: true, dereference: false, verbatimSymlinks: true });
const venvSite = path.join(root, '.retain-runtime', 'lib', 'python3.12', 'site-packages');
fs.cpSync(venvSite, path.join(pack, 'python', 'lib', 'python3.12', 'site-packages'), { recursive: true });
// Trim content the bundled pipeline never loads: tk/IDLE/venv bootstrap, doc
// caches, build metadata and every bytecode cache in the copied runtime.
const pythonStage = path.join(pack, 'python');
for (const rel of ['lib/python3.12/test', 'lib/python3.12/tkinter', 'lib/python3.12/idlelib',
  'lib/python3.12/ensurepip', 'lib/python3.12/venv', 'lib/python3.12/turtledemo',
  'lib/python3.12/pydoc_data', 'lib/python3.12/lib2to3', 'include', 'share']) {
  fs.rmSync(path.join(pythonStage, rel), { recursive: true, force: true });
}
const pruneBytecode = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    if (entry.name === '__pycache__' || entry.name === 'tests') fs.rmSync(child, { recursive: true, force: true });
    else pruneBytecode(child);
  }
};
pruneBytecode(pythonStage);
for (const [from, to] of [
  ['vendor/retainpdf/backend/pipeline', 'vendor/retainpdf/backend/pipeline'],
  ['vendor/retainpdf/backend/translation', 'vendor/retainpdf/backend/translation'],
  ['vendor/retainpdf/backend/base', 'vendor/retainpdf/backend/base'],
  ['vendor/retainpdf/backend/math', 'vendor/retainpdf/backend/math'],
  ['resources/rendering-engine', 'rendering-engine'], ['resources/fonts', 'fonts'],
  ['.retain-runtime/typst', 'typst'], ['scripts/render-translated-pdf.cjs', 'scripts/render-translated-pdf.cjs'],
  ['vendor/retainpdf/LICENSE', 'licenses/retainpdf-LICENSE'],
]) {
  fs.mkdirSync(path.dirname(path.join(pack, to)), { recursive: true });
  fs.cpSync(path.join(root, from), path.join(pack, to), {
    recursive: true,
    filter: file => !['__pycache__', 'node_modules', '.git', 'subset-chars.txt'].includes(path.basename(file)),
  });
}
// Subset the bundled fonts after resources/fonts is copied into pack/fonts:
// ~50 MB of full Source Han Serif drops to ~10 MB with coverage preserved for
// the translation overlay. Extend subset-chars.txt if documents need more.
{
  const charsetFile = path.join(root, 'resources', 'fonts', 'subset-chars.txt');
  const fontToolsTarget = path.join(root, '.retain-pytools');
  const venvPython = path.join(root, '.retain-runtime', 'bin', 'python3');
  const uv = process.env.READX_UV || 'uv';
  const pip = spawnSync(
    uv,
    ['pip', 'install', '--python', venvPython, '--target', fontToolsTarget, 'fonttools'],
    { stdio: 'inherit' },
  );
  if (pip.error || pip.status !== 0) throw new Error('Installing fonttools for font subsetting failed.');
  const subsetEnv = { ...process.env, PYTHONPATH: fontToolsTarget };
  for (const entry of fs.readdirSync(path.join(pack, 'fonts'))) {
    if (!/^SourceHanSerifSC-.*\.otf$/.test(entry)) continue;
    const source = path.join(pack, 'fonts', entry);
    const target = `${source}.subset`;
    const subset = spawnSync(venvPython, ['-m', 'fontTools.subset', source,
      `--text-file=${charsetFile}`, '--layout-features=*', '--glyph-names', '--notdef-outline',
      `--output-file=${target}`, '--drop-tables+=DSIG'], { stdio: 'inherit', env: subsetEnv });
    if (subset.error || subset.status !== 0) throw new Error(`Font subsetting failed for ${entry}.`);
    fs.renameSync(target, source);
    console.log(`Subset font: ${entry}`);
  }
}
fs.cpSync(path.join(root, 'resources/realtime-tex'), path.join(stage, 'realtime-tex'), { recursive: true });
fs.writeFileSync(path.join(pack, 'package.json'), JSON.stringify({ private: true, dependencies: {
  fontkit: '2.0.4', 'mathjax-full': '3.2.1', 'pdf-lib': '1.17.1',
} }, null, 2));
pruneBytecode(path.join(pack, 'vendor'));
const result = spawnSync('npm', ['install', '--prefix', pack, '--omit=dev', '--no-audit', '--no-fund'], { stdio: 'inherit' });
if (result.error || result.status !== 0) throw new Error('Installing release Node dependencies failed.');
// Ship only what the rendering engine requires at runtime: mathjax-full/js,
// pdf-lib/cjs and fontkit. The other builds of both packages are dead weight,
// and the RPR engine never loads mathjax's a11y layer (speech-rule-engine) or
// its context menu (mj-context-menu) — verified against the engine's import
// closure plus a TeX->SVG compile smoke test.
const releaseNodeModules = path.join(pack, 'node_modules');
for (const rel of ['mathjax-full/es5', 'mathjax-full/ts', 'mathjax-full/components', 'mathjax-full/mjs',
  'pdf-lib/dist', 'pdf-lib/es', 'pdf-lib/src', 'pdf-lib/ts3.4',
  'speech-rule-engine', 'mj-context-menu']) {
  fs.rmSync(path.join(releaseNodeModules, rel), { recursive: true, force: true });
}
// Reject missing binary dependencies before producing an installer.
const probe = spawnSync(path.join(pack, 'python', 'bin', 'python3'), ['-c', 'import PIL, fitz, pikepdf, requests; print("Bundled Python OK")'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0) throw new Error(probe.stderr || probe.error?.message);
console.log(probe.stdout.trim());
// Bundle the translate pack: tar.gz + SHA-256 sidecar, uploaded as release
// assets alongside the installer.
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8'));
const releaseDir = path.join(root, 'release');
fs.mkdirSync(releaseDir, { recursive: true });
const packArchive = path.join(releaseDir, `ReadX-Translate-Pack-darwin-${process.arch}-${version}.tar.gz`);
fs.rmSync(packArchive, { force: true });
const tar = spawnSync('tar', ['-czf', packArchive, '-C', path.join(root, '.release-staging'), 'translate-pack'], { stdio: 'inherit' });
if (tar.error || tar.status !== 0) throw new Error('Building the translate pack archive failed.');
const { createHash } = await import('node:crypto');
const packSha256 = createHash('sha256').update(fs.readFileSync(packArchive)).digest('hex');
fs.writeFileSync(`${packArchive}.sha256`, `${packSha256}\n`, 'utf8');
console.log(`Translate pack prepared: ${packArchive} (${packSha256})`);
console.log(`Release runtime prepared: ${stage}`);
