import crypto from 'node:crypto';
import env from '../config/env.js';

export const KEY_TYPES = ['jwt', 'encryption', 'webhook', 'pepper'];
export const KEY_STATES = ['active', 'verify-only', 'retired'];

function makeKid(type) {
  return `${type}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function defaultExpiry(ttlDays = 90) {
  return new Date(Date.now() + ttlDays * 86_400_000).toISOString();
}

function generateEd25519Material() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwk = publicKey.export({ format: 'jwk' });
  return { publicKey, privateKey, publicKeyPem, privateKeyPem, jwk };
}

function hydrateEd25519Entry(entry) {
  const publicKey = entry.publicKey || crypto.createPublicKey(entry.publicKeyPem);
  const privateKey =
    entry.privateKey || (entry.privateKeyPem ? crypto.createPrivateKey(entry.privateKeyPem) : null);
  const jwk = entry.jwk || publicKey.export({ format: 'jwk' });
  return {
    ...entry,
    publicKey,
    privateKey,
    publicKeyPem: entry.publicKeyPem || publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    jwk,
  };
}

function generateSymmetricMaterial() {
  return { secret: crypto.randomBytes(32).toString('hex') };
}

/**
 * Unified keyring managing active, verify-only, and retired keys across
 * JWT signing (Ed25519), field encryption, webhook signing, and session pepper.
 */
export function createKeyring({
  jwtKeys,
  encryptionKeys,
  webhookKeys,
  pepperKeys,
  defaultTtlDays = 90,
} = {}) {
  const store = {
    jwt: new Map(),
    encryption: new Map(),
    webhook: new Map(),
    pepper: new Map(),
  };

  function addInitial(type, entries) {
    if (!entries || entries.length === 0) {
      const kid = makeKid(type);
      const material = type === 'jwt' ? generateEd25519Material() : generateSymmetricMaterial();
      store[type].set(kid, {
        kid,
        type,
        state: 'active',
        createdAt: new Date().toISOString(),
        expiresAt: defaultExpiry(defaultTtlDays),
        ...material,
      });
      return;
    }
    for (const raw of entries) {
      const base = {
        type,
        state: raw.state || 'active',
        createdAt: raw.createdAt || new Date().toISOString(),
        expiresAt: raw.expiresAt || defaultExpiry(defaultTtlDays),
        ...raw,
      };
      store[type].set(base.kid, type === 'jwt' ? hydrateEd25519Entry(base) : base);
    }
  }

  addInitial('jwt', jwtKeys);
  addInitial('encryption', encryptionKeys);
  addInitial('webhook', webhookKeys);
  addInitial('pepper', pepperKeys);

  function assertType(type) {
    if (!KEY_TYPES.includes(type)) {
      throw new Error(`Unsupported key type: ${type}`);
    }
  }

  function getActiveKey(type) {
    assertType(type);
    for (const entry of store[type].values()) {
      if (entry.state === 'active') return entry;
    }
    throw new Error(`No active key configured for type: ${type}`);
  }

  function getKey(type, kid) {
    assertType(type);
    return store[type].get(kid) || null;
  }

  function getVerifiableKeys(type) {
    assertType(type);
    const list = [];
    for (const entry of store[type].values()) {
      if (entry.state === 'active' || entry.state === 'verify-only') {
        list.push(entry);
      }
    }
    // Active key first, then newest verify-only
    return list.sort((a, b) => {
      if (a.state === 'active' && b.state !== 'active') return -1;
      if (b.state === 'active' && a.state !== 'active') return 1;
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });
  }

  function listKeys(type) {
    assertType(type);
    return Array.from(store[type].values());
  }

  function rotateKey(type, { kid = makeKid(type), ttlDays = defaultTtlDays, material } = {}) {
    assertType(type);
    for (const existing of store[type].values()) {
      if (existing.state === 'active') {
        existing.state = 'verify-only';
      }
    }
    const keyMaterial =
      material || (type === 'jwt' ? generateEd25519Material() : generateSymmetricMaterial());
    const created = {
      kid,
      type,
      state: 'active',
      createdAt: new Date().toISOString(),
      expiresAt: defaultExpiry(ttlDays),
      ...keyMaterial,
    };
    const hydrated = type === 'jwt' ? hydrateEd25519Entry(created) : created;
    store[type].set(kid, hydrated);
    return hydrated;
  }

  async function retireKey(type, kid, { isKeyInUse } = {}) {
    assertType(type);
    const entry = store[type].get(kid);
    if (!entry) {
      throw new Error(`Unknown key id "${kid}" for type "${type}"`);
    }
    if (entry.state === 'active') {
      throw new Error(`Cannot retire active key "${kid}"; rotate to a new active key first`);
    }
    if (typeof isKeyInUse === 'function') {
      const inUse = await isKeyInUse(kid, entry);
      if (inUse) {
        throw new Error(
          `Cannot retire key "${kid}" (${type}): data or active tokens are still in use`
        );
      }
    }
    entry.state = 'retired';
    entry.retiredAt = new Date().toISOString();
    return entry;
  }

  function getJwks() {
    const keys = getVerifiableKeys('jwt').map((entry) => ({
      kty: entry.jwk.kty,
      crv: entry.jwk.crv,
      x: entry.jwk.x,
      kid: entry.kid,
      use: 'sig',
      alg: 'EdDSA',
    }));
    return { keys };
  }

  return {
    getActiveKey,
    getKey,
    getVerifiableKeys,
    listKeys,
    rotateKey,
    retireKey,
    getJwks,
  };
}

function buildDefaultKeyringFromEnv() {
  let jwtKeys = [];
  if (env.JWT_KEYRING_JSON) {
    try {
      const parsed = JSON.parse(env.JWT_KEYRING_JSON);
      if (Array.isArray(parsed)) jwtKeys = parsed;
    } catch {
      jwtKeys = [];
    }
  }

  const encryptionKeys = [
    { kid: env.ENCRYPTION_KEY_ID, state: 'active', secret: env.ENCRYPTION_KEY },
  ];
  if (env.ENCRYPTION_PREVIOUS_KEYS) {
    try {
      const prev = JSON.parse(env.ENCRYPTION_PREVIOUS_KEYS);
      for (const [kid, secret] of Object.entries(prev)) {
        if (kid && secret) encryptionKeys.push({ kid, state: 'verify-only', secret });
      }
    } catch {
      // ignore malformed previous keys JSON
    }
  }

  const webhookKeys = env.WEBHOOK_SIGNING_SECRET
    ? [{ kid: env.WEBHOOK_SIGNING_KEY_ID, state: 'active', secret: env.WEBHOOK_SIGNING_SECRET }]
    : [];
  if (env.WEBHOOK_PREVIOUS_SECRETS) {
    try {
      const prev = JSON.parse(env.WEBHOOK_PREVIOUS_SECRETS);
      for (const [kid, secret] of Object.entries(prev)) {
        if (kid && secret) webhookKeys.push({ kid, state: 'verify-only', secret });
      }
    } catch {
      // ignore
    }
  }

  const pepperKeys = [
    {
      kid: env.SESSION_PEPPER_ID,
      state: 'active',
      secret: env.SESSION_PEPPER || '',
    },
  ];
  if (env.SESSION_PREVIOUS_PEPPERS) {
    try {
      const prev = JSON.parse(env.SESSION_PREVIOUS_PEPPERS);
      for (const [kid, secret] of Object.entries(prev)) {
        if (kid && secret !== undefined) pepperKeys.push({ kid, state: 'verify-only', secret });
      }
    } catch {
      // ignore
    }
  }

  return createKeyring({
    jwtKeys,
    encryptionKeys,
    webhookKeys,
    pepperKeys,
  });
}

export const defaultKeyring = buildDefaultKeyringFromEnv();
