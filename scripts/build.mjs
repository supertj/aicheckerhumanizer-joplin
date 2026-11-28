import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { create } from 'tar';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const publish = join(root, 'publish');
const manifestPath = join(root, 'src', 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

function publishCommit() {
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim();
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
    const commit = git('rev-parse', 'HEAD');
    return `${branch === 'HEAD' ? 'master' : branch}:${commit}`;
  } catch {
    return '';
  }
}

await rm(dist, { recursive: true, force: true });
await rm(publish, { recursive: true, force: true });
await mkdir(publish, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'iife',
  target: 'node18',
  alias: { api: join(root, 'api') },
});
await build({
  absWorkingDir: root,
  entryPoints: ['src/editor-window.cts'],
  outfile: 'dist/editor-window.js',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
});

const icons = Object.values(manifest.icons);
await cp(manifestPath, join(dist, 'manifest.json'));
for (const icon of icons) {
  const target = join(dist, icon);
  await mkdir(dirname(target), { recursive: true });
  await cp(join(root, icon), target);
}

const archive = join(publish, `${manifest.id}.jpl`);
await create({ cwd: dist, file: archive, portable: true, strict: true }, ['index.js', 'editor-window.js', 'manifest.json', ...icons]);
const hash = createHash('sha256').update(await readFile(archive)).digest('hex');
await writeFile(join(publish, `${manifest.id}.json`), JSON.stringify({
  ...manifest,
  _publish_hash: `sha256:${hash}`,
  _publish_commit: publishCommit(),
}, null, '\t'));
