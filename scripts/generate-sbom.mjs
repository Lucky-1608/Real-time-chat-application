import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(ROOT, 'docs', 'SBOM.cdx.json');

function toPurl(name, version) {
  if (name.startsWith('@') && name.includes('/')) {
    const slashIdx = name.indexOf('/');
    const scope = name.slice(0, slashIdx);
    const pkg = name.slice(slashIdx + 1);
    return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(pkg)}@${encodeURIComponent(version)}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
}

function extractFromLockfile(lockPath, workspaceTag) {
  const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const packages = raw.packages || {};
  const map = new Map();

  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath || !pkgPath.includes('node_modules/')) continue;
    const name = meta.name || pkgPath.split('node_modules/').pop();
    if (!name || !meta.version) continue;
    const key = `${name}@${meta.version}`;
    if (!map.has(key)) {
      const comp = {
        type: 'library',
        name,
        version: meta.version,
        purl: toPurl(name, meta.version),
        scope: meta.dev ? 'optional' : 'required',
        properties: [{ name: 'pulsechat:workspace', value: workspaceTag }],
      };
      if (meta.license) {
        comp.licenses = [{ license: { id: String(meta.license) } }];
      }
      if (meta.integrity && String(meta.integrity).startsWith('sha512-')) {
        const hex = Buffer.from(meta.integrity.slice('sha512-'.length), 'base64').toString('hex');
        comp.hashes = [{ alg: 'SHA-512', content: hex }];
      }
      map.set(key, comp);
    } else {
      const existing = map.get(key);
      if (!existing.properties.some((p) => p.value === workspaceTag)) {
        existing.properties.push({ name: 'pulsechat:workspace', value: workspaceTag });
      }
      if (!meta.dev) existing.scope = 'required';
    }
  }
  return map;
}

function buildSbom() {
  const serverMap = extractFromLockfile(path.join(ROOT, 'server', 'package-lock.json'), 'server');
  const clientMap = extractFromLockfile(path.join(ROOT, 'client', 'package-lock.json'), 'client');

  const merged = new Map(serverMap);
  for (const [k, comp] of clientMap.entries()) {
    if (!merged.has(k)) {
      merged.set(k, comp);
    } else {
      const existing = merged.get(k);
      for (const prop of comp.properties) {
        if (!existing.properties.some((p) => p.value === prop.value)) {
          existing.properties.push(prop);
        }
      }
      if (comp.scope === 'required') existing.scope = 'required';
    }
  }

  const components = Array.from(merged.values()).sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)
  );

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      component: {
        type: 'application',
        name: 'pulsechat',
        version: '1.0.0',
      },
    },
    components,
  };
}

const sbomJson = `${JSON.stringify(buildSbom(), null, 2)}\n`;

if (process.argv.includes('--check')) {
  if (!fs.existsSync(OUT_PATH)) {
    console.error('[sbom] Missing docs/SBOM.cdx.json. Run: npm run sbom:generate');
    process.exit(1);
  }
  const existing = fs.readFileSync(OUT_PATH, 'utf8').replace(/\r\n/g, '\n');
  if (existing !== sbomJson) {
    console.error('[sbom] docs/SBOM.cdx.json is out of date. Run: npm run sbom:generate');
    process.exit(1);
  }
  console.log('[sbom] docs/SBOM.cdx.json is up to date.');
} else {
  fs.writeFileSync(OUT_PATH, sbomJson, 'utf8');
  console.log(`[sbom] Generated docs/SBOM.cdx.json (${JSON.parse(sbomJson).components.length} components).`);
}
