import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skipDocker = process.argv.includes('--no-docker');
const skipHeaders = process.argv.includes('--no-headers');

function runStep(name, cmd, args, cwd = ROOT) {
  console.log(`\n=== [security:scan] ${name} ===`);
  const useShell = process.platform === 'win32' && cmd === 'npm';
  const res = spawnSync(useShell ? 'npm' : cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: useShell,
  });
  if (res.status !== 0) {
    console.error(`[security:scan] FAILED: ${name} (exit ${res.status})`);
    return false;
  }
  return true;
}

let allPassed = true;

allPassed = runStep('npm audit (server)', 'npm', ['audit', '--audit-level=high'], path.join(ROOT, 'server')) && allPassed;
allPassed = runStep('npm audit (client)', 'npm', ['audit', '--audit-level=high'], path.join(ROOT, 'client')) && allPassed;

if (!skipDocker) {
  allPassed =
    runStep('gitleaks (full git history)', 'docker', [
      'run',
      '--rm',
      '-v',
      `${ROOT}:/repo`,
      'zricethezav/gitleaks:latest',
      'detect',
      '--source',
      '/repo',
      '--config',
      '/repo/.gitleaks.toml',
    ]) && allPassed;

  allPassed =
    runStep('semgrep (owasp-top-ten, nodejs, react, typescript, jwt)', 'docker', [
      'run',
      '--rm',
      '-v',
      `${ROOT}:/src`,
      'semgrep/semgrep',
      'semgrep',
      '--config',
      'p/owasp-top-ten',
      '--config',
      'p/nodejs',
      '--config',
      'p/react',
      '--config',
      'p/typescript',
      '--config',
      'p/jwt',
      '--error',
      '--quiet',
      '/src/server/src',
      '/src/client/src',
    ]) && allPassed;

  allPassed =
    runStep('trivy (server image)', 'docker', [
      'run',
      '--rm',
      '-v',
      '/var/run/docker.sock:/var/run/docker.sock',
      'aquasec/trivy:latest',
      'image',
      '--severity',
      'HIGH,CRITICAL',
      '--ignore-unfixed',
      '--exit-code',
      '1',
      'real-timechatapplication-server',
    ]) && allPassed;

  allPassed =
    runStep('trivy (client image)', 'docker', [
      'run',
      '--rm',
      '-v',
      '/var/run/docker.sock:/var/run/docker.sock',
      'aquasec/trivy:latest',
      'image',
      '--severity',
      'HIGH,CRITICAL',
      '--ignore-unfixed',
      '--exit-code',
      '1',
      'real-timechatapplication-client',
    ]) && allPassed;
}

if (!skipHeaders) {
  allPassed =
    runStep('response security headers', 'node', ['scripts/check-headers.mjs', '--strict']) &&
    allPassed;
}

if (!allPassed) {
  process.exit(1);
}
console.log('\n[security:scan] All enabled security checks passed.');
