import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const threatDoc = fs.readFileSync(path.join(ROOT, 'docs', 'THREAT_MODEL.md'), 'utf8');

const threatIds = new Set();
for (const match of threatDoc.matchAll(/\*\*(T-[A-Z0-9-]+):/g)) {
  threatIds.add(match[1]);
}

function collectTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      collectTestFiles(full, out);
    } else if (entry.isFile() && /\.test\.[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const testFiles = [
  ...collectTestFiles(path.join(ROOT, 'server', 'tests')),
  ...collectTestFiles(path.join(ROOT, 'client', 'src')),
];

const coveredIds = new Set();
for (const file of testFiles) {
  const src = fs.readFileSync(file, 'utf8');
  for (const match of src.matchAll(/\/\/\s*THREAT:\s*(T-[A-Z0-9-]+)/g)) {
    coveredIds.add(match[1]);
  }
}

const missing = [...threatIds].filter((id) => !coveredIds.has(id));
if (missing.length > 0) {
  console.error('[threat-check] Missing test coverage for threat IDs:', missing.join(', '));
  process.exit(1);
}

console.log(`[threat-check] All ${threatIds.size} explicit threat IDs have matching test annotations.`);
