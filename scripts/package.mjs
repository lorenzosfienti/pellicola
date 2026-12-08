// Build the Chrome Web Store / Edge Add-ons upload: dist/pellicola-<version>.zip
// Only what the extension needs at runtime + licenses (Apache-2.0 requires shipping mux.js's).
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
if (pkg.version !== version) throw new Error(`Versioni diverse: manifest ${version}, package.json ${pkg.version}`);

const out = resolve(root, 'dist', `pellicola-${version}.zip`);
mkdirSync(resolve(root, 'dist'), { recursive: true });
rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', '-q', out, 'manifest.json', '_locales', 'icons', 'src', 'LICENSE', 'THIRD_PARTY_LICENSES.md', '-x', '*.DS_Store'], { cwd: root, stdio: 'inherit' });
console.log(execFileSync('unzip', ['-l', out]).toString().trim().split('\n').slice(-1)[0], '→', out);
