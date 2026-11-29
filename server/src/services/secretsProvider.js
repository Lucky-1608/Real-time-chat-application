import fs from 'node:fs';
import path from 'node:path';

/**
 * Ensures production deployments never boot with file-based (.env) secrets.
 */
export function assertProductionSecretsSafe({
  nodeEnv = process.env.NODE_ENV,
  providerType = process.env.SECRETS_PROVIDER || 'env-file',
  envFileDetected = false,
} = {}) {
  if (nodeEnv !== 'production') return;

  if (providerType === 'env-file') {
    throw new Error(
      'Production boot refused: SECRETS_PROVIDER=env-file is only permitted in local development/test. Configure a managed secrets provider (e.g. vault).'
    );
  }
  if (envFileDetected) {
    throw new Error(
      'Production boot refused: a .env file was detected on disk. Remove .env and inject secrets via the managed secrets provider.'
    );
  }
}

export function detectDotEnvFile(cwd = process.cwd()) {
  return fs.existsSync(path.join(cwd, '.env'));
}

export class EnvFileSecretsProvider {
  constructor(initialEnv = process.env) {
    this.sourceType = 'env-file';
    this.cache = new Map(Object.entries(initialEnv).filter(([, v]) => v !== undefined));
  }

  getSecret(name) {
    return this.cache.get(name);
  }

  getAllSecrets() {
    return Object.fromEntries(this.cache.entries());
  }

  async refreshSecrets(nextEnv = process.env) {
    this.cache = new Map(Object.entries(nextEnv).filter(([, v]) => v !== undefined));
    return this.getAllSecrets();
  }
}

/**
 * HashiCorp Vault KV v2 HTTP secrets provider.
 * Chosen over cloud-specific SDKs because it works identically with self-hosted
 * Docker Vault, HCP Vault, and Kubernetes Vault Agent with zero extra SDK bloat.
 */
export class VaultSecretsProvider {
  constructor({
    vaultAddr = process.env.VAULT_ADDR,
    vaultToken = process.env.VAULT_TOKEN,
    secretPath = process.env.VAULT_SECRET_PATH || 'secret/data/pulsechat',
    fetchImpl = globalThis.fetch,
    timeoutMs = 5000,
  } = {}) {
    if (!vaultAddr) {
      throw new Error('VAULT_ADDR is required when SECRETS_PROVIDER=vault');
    }
    if (!vaultToken) {
      throw new Error('VAULT_TOKEN is required when SECRETS_PROVIDER=vault');
    }
    this.sourceType = 'vault';
    this.vaultAddr = vaultAddr.replace(/\/+$/, '');
    this.vaultToken = vaultToken;
    this.secretPath = secretPath.replace(/^\/+/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.cache = new Map();
    this.lastRefreshedAt = null;
  }

  getSecret(name) {
    return this.cache.get(name);
  }

  getAllSecrets() {
    return Object.fromEntries(this.cache.entries());
  }

  async refreshSecrets() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = `${this.vaultAddr}/v1/${this.secretPath}`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'X-Vault-Token': this.vaultToken,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Vault secrets fetch failed with status ${res.status}`);
      }
      const body = await res.json();
      const data = body?.data?.data;
      if (!data || typeof data !== 'object') {
        throw new Error('Vault response missing KV v2 data.data object');
      }
      const next = new Map();
      for (const [k, v] of Object.entries(data)) {
        if (v !== undefined && v !== null) {
          next.set(k, String(v));
        }
      }
      this.cache = next;
      this.lastRefreshedAt = new Date();
      return this.getAllSecrets();
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createSecretsProvider(rawEnv = process.env) {
  const providerType = rawEnv.SECRETS_PROVIDER || 'env-file';
  assertProductionSecretsSafe({
    nodeEnv: rawEnv.NODE_ENV,
    providerType,
    envFileDetected: rawEnv.NODE_ENV === 'production' ? detectDotEnvFile() : false,
  });

  if (providerType === 'vault') {
    return new VaultSecretsProvider({
      vaultAddr: rawEnv.VAULT_ADDR,
      vaultToken: rawEnv.VAULT_TOKEN,
      secretPath: rawEnv.VAULT_SECRET_PATH,
    });
  }
  return new EnvFileSecretsProvider(rawEnv);
}
