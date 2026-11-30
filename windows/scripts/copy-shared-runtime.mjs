import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'packages', 'shared');
const target = path.join(root, 'apps', 'desktop', 'dist', 'node_modules', '@cbct', 'shared');

await mkdir(target, { recursive: true });
await cp(path.join(source, 'package.json'), path.join(target, 'package.json'));
await cp(path.join(source, 'dist'), path.join(target, 'dist'), { recursive: true });
