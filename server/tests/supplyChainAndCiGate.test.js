import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

describe('Sub-phase 18.5: Supply Chain SBOM & Threat-Model CI Gate', () => {
  // THREAT: T-SUPPLY-01
  it('generates and verifies a CycloneDX 1.5 SBOM synced with server and client lockfiles', () => {
    const sbomPath = path.join(ROOT, 'docs', 'SBOM.cdx.json');
    expect(fs.existsSync(sbomPath)).toBe(true);

    const sbom = JSON.parse(fs.readFileSync(sbomPath, 'utf8'));
    expect(sbom.bomFormat).toBe('CycloneDX');
    expect(sbom.specVersion).toBe('1.5');
    expect(Array.isArray(sbom.components)).toBe(true);
    expect(sbom.components.length).toBeGreaterThan(50);

    for (const comp of sbom.components.slice(0, 20)) {
      expect(comp.name).toBeTruthy();
      expect(comp.version).toBeTruthy();
      expect(comp.purl).toMatch(/^pkg:npm\//);
    }

    // Check script exits 0 when in sync
    execSync('node scripts/generate-sbom.mjs --check', { cwd: ROOT, stdio: 'pipe' });
  });

  // THREAT: T-CI-01
  it('enforces 100% threat-to-test mapping via scripts/check-threat-model.mjs', () => {
    const out = execSync('node scripts/check-threat-model.mjs', {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(out).toContain('All');
    expect(out).toContain('explicit threat IDs have matching test annotations');
  });
});
