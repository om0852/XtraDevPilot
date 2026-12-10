#!/usr/bin/env node
// One version for the whole product: the root package.json. This script copies it into
// every other place that states a version, and copies the agent-skill templates from
// cli/templates into the checked-in .agents/.cursor copies.
//   node scripts/sync-version.mjs          write
//   node scripts/sync-version.mjs --check  exit 1 if anything is out of sync
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// Keep each file's own line endings.
function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const problems = [];
function update(rel, transform) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  const before = fs.readFileSync(abs, 'utf8');
  const after = transform(before);
  if (after === before) return;
  if (CHECK) problems.push(rel);
  else fs.writeFileSync(abs, after, 'utf8');
}

const jsonVersion = (s) => s.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);

export const TARGETS = [
  ['mcp-server/package.json', jsonVersion],
  ['extension/manifest.json', jsonVersion],
  ['sdk/package.json', jsonVersion],
  ['README.md', (s) => s.replace(/(badge\/version-)[0-9][^-]*(-blue)/, `$1${version}$2`)],
  ['deploy/windows/install.ps1', (s) => s.replace(/(\$Version = ')[^']+(')/, `$1${version}$2`)],
  ['cli/index.js', (s) => s.replace(/(pkg\.version \|\| ')[^']+(')/, `$1${version}$2`).replace(/(console\.log\(')\d+\.\d+\.\d+[^']*('\);)/, `$1${version}$2`)]
];

for (const [rel, fn] of TARGETS) update(rel, fn);

// Generated copies of the bundled agent skill.
const COPIES = [
  ['cli/templates/SKILL.md', '.agents/skills/xtradevpilot/SKILL.md'],
  ['cli/templates/references/recipes.md', '.agents/skills/xtradevpilot/references/recipes.md'],
  ['cli/templates/references/tool_reference.md', '.agents/skills/xtradevpilot/references/tool_reference.md'],
  ['cli/templates/xtradevpilot.mdc', '.cursor/rules/xtradevpilot.mdc']
];
for (const [src, dst] of COPIES) {
  if (!fs.existsSync(path.join(ROOT, src))) continue;
  const content = readText(src);
  update(dst, () => content);
}

if (CHECK) {
  if (problems.length) {
    console.error(`Out of sync with package.json ${version}: ${problems.join(', ')}. Run: npm run version:sync`);
    process.exit(1);
  }
  console.log(`All versions match ${version}.`);
} else {
  console.log(`Synced to ${version}.`);
}
