import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin') throw new Error('Build macOS releases on macOS.');
const stage = path.join(root, '.release-staging', 'resources');
// Bundle the full translate/typography runtime directly inside ReadX.app/Contents/Resources.
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
const pythonRoot = path.join(root, '.retain-python');
const installed = fs.existsSync(pythonRoot) && fs.readdirSync(pythonRoot).find(name => name.startsWith('cpython-3.12.14-'));
if (!installed) throw new Error('Run npm run setup:runtime before packaging.');
fs.cpSync(path.join(pythonRoot, installed), path.join(stage, 'python'), { recursive: true, dereference: false, verbatimSymlinks: true });
const venvSite = path.join(root, '.retain-runtime', 'lib', 'python3.12', 'site-packages');
fs.cpSync(venvSite, path.join(stage, 'python', 'lib', 'python3.12', 'site-packages'), { recursive: true });
// Trim content the bundled pipeline never loads: tk/IDLE/venv bootstrap, doc
// caches, build metadata and every bytecode cache in the copied runtime.
const pythonStage = path.join(stage, 'python');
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
  fs.mkdirSync(path.dirname(path.join(stage, to)), { recursive: true });
  fs.cpSync(path.join(root, from), path.join(stage, to), {
    recursive: true,
    filter: file => !['__pycache__', 'node_modules', '.git', 'subset-chars.txt'].includes(path.basename(file)),
  });
}
// Subset the bundled fonts after resources/fonts is copied into stage/fonts:
// ~50 MB of full Source Han Serif drops to ~10 MB with coverage preserved for
// the translation overlay. Extend subset-chars.txt if documents need more.
{
  const charsetFile = path.join(root, 'resources', 'fonts', 'subset-chars.txt');
  const fontToolsTarget = path.join(root, '.retain-pytools');
  const venvPython = path.join(root, '.retain-runtime', 'bin', 'python3');
  const subsetEnv = { ...process.env, PYTHONPATH: fontToolsTarget };
  const hasFontTools = spawnSync(venvPython, ['-c', 'import fontTools'], { env: subsetEnv, stdio: 'ignore' }).status === 0;
  if (!hasFontTools) {
    const uv = process.env.READX_UV || 'uv';
    let pip = spawnSync(
      uv,
      ['pip', 'install', '--python', venvPython, '--target', fontToolsTarget, 'fonttools'],
      { stdio: 'inherit' },
    );
    if (pip.error?.code === 'ENOENT') {
      pip = spawnSync(
        'python3',
        ['-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check', '--target', fontToolsTarget, 'fonttools'],
        { stdio: 'inherit' },
      );
    }
    if (pip.error || pip.status !== 0) throw new Error('Installing fonttools for font subsetting failed.');
  }
  for (const entry of fs.readdirSync(path.join(stage, 'fonts'))) {
    if (!/^SourceHanSerifSC-.*\.otf$/.test(entry)) continue;
    const source = path.join(stage, 'fonts', entry);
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
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ private: true, dependencies: {
  fontkit: '2.0.4', 'mathjax-full': '3.2.1', 'pdf-lib': '1.17.1',
} }, null, 2));
pruneBytecode(path.join(stage, 'vendor'));
const result = spawnSync('npm', ['install', '--prefix', stage, '--omit=dev', '--no-audit', '--no-fund'], { stdio: 'inherit' });
if (result.error || result.status !== 0) throw new Error('Installing release Node dependencies failed.');
// Ship only what the rendering engine requires at runtime: mathjax-full/js,
// pdf-lib/cjs and fontkit. The other builds of both packages are dead weight,
// and the RPR engine never loads mathjax's a11y layer (speech-rule-engine) or
// its context menu (mj-context-menu) — verified against the engine's import
// closure plus a TeX->SVG compile smoke test.
const releaseNodeModules = path.join(stage, 'node_modules');
for (const rel of ['mathjax-full/es5', 'mathjax-full/ts', 'mathjax-full/components', 'mathjax-full/mjs',
  'pdf-lib/dist', 'pdf-lib/es', 'pdf-lib/src', 'pdf-lib/ts3.4',
  'speech-rule-engine', 'mj-context-menu', '.bin']) {
  fs.rmSync(path.join(releaseNodeModules, rel), { recursive: true, force: true });
}
// Reject missing binary dependencies before producing an installer.
const probe = spawnSync(path.join(stage, 'python', 'bin', 'python3'), ['-c', 'import PIL, fitz, pikepdf, requests; print("Bundled Python OK")'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0) throw new Error(probe.stderr || probe.error?.message);
console.log(probe.stdout.trim());
console.log(`Release runtime prepared (translate runtime bundled): ${stage}`);
