import mongoose from 'mongoose';
import env from '../config/env.js';
import IncomingWebhook from '../models/IncomingWebhook.js';
import OutgoingWebhook from '../models/OutgoingWebhook.js';
import PushSubscription from '../models/PushSubscription.js';
import Report from '../models/Report.js';
import User from '../models/User.js';
import { rotateEncryptedField } from '../services/cryptoService.js';
import { defaultKeyring, KEY_TYPES } from '../services/keyring.js';

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        flags[arg.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      }
    }
  }
  return flags;
}

export async function isEncryptionKeyInUse(kid) {
  const prefix = new RegExp(`^${kid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);
  const checks = await Promise.all([
    User.exists({ $or: [{ twoFactorSecretEnc: prefix }, { twoFactorPendingSecretEnc: prefix }] }),
    Report.exists({ noteEnc: prefix }),
    PushSubscription.exists({ keysEnc: prefix }),
    IncomingWebhook.exists({ secretEnc: prefix }),
    OutgoingWebhook.exists({ secretEnc: prefix }),
  ]);
  return checks.some(Boolean);
}

export async function reencryptAllFields({
  keyring = defaultKeyring,
} = {}) {
  const active = keyring.getActiveKey('encryption');
  const keysById = new Map(keyring.getVerifiableKeys('encryption').map((k) => [k.kid, k.secret]));
  let updatedCount = 0;

  const rotateIfNeeded = (val) => {
    if (!val || typeof val !== 'string' || val.startsWith(`${active.kid}:`)) return null;
    return rotateEncryptedField(val, { keysById, newKeyId: active.kid, newKey: active.secret });
  };

  for await (const user of User.find({
    $or: [{ twoFactorSecretEnc: { $ne: null } }, { twoFactorPendingSecretEnc: { $ne: null } }],
  })) {
    const nextSecret = rotateIfNeeded(user.twoFactorSecretEnc);
    const nextPending = rotateIfNeeded(user.twoFactorPendingSecretEnc);
    if (nextSecret || nextPending) {
      if (nextSecret) user.twoFactorSecretEnc = nextSecret;
      if (nextPending) user.twoFactorPendingSecretEnc = nextPending;
      await user.save();
      updatedCount += 1;
    }
  }

  for await (const report of Report.find({ noteEnc: { $ne: null } })) {
    const nextNote = rotateIfNeeded(report.noteEnc);
    if (nextNote) {
      report.noteEnc = nextNote;
      await report.save();
      updatedCount += 1;
    }
  }

  for await (const sub of PushSubscription.find({ keysEnc: { $ne: null } })) {
    const nextKeys = rotateIfNeeded(sub.keysEnc);
    if (nextKeys) {
      sub.keysEnc = nextKeys;
      await sub.save();
      updatedCount += 1;
    }
  }

  for await (const hook of IncomingWebhook.find({ secretEnc: { $ne: null } })) {
    const nextSec = rotateIfNeeded(hook.secretEnc);
    if (nextSec) {
      hook.secretEnc = nextSec;
      await hook.save();
      updatedCount += 1;
    }
  }

  for await (const hook of OutgoingWebhook.find({ secretEnc: { $ne: null } })) {
    const nextSec = rotateIfNeeded(hook.secretEnc);
    if (nextSec) {
      hook.secretEnc = nextSec;
      await hook.save();
      updatedCount += 1;
    }
  }

  return { activeKid: active.kid, updatedCount };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (command === 'rotate') {
    const type = flags.type;
    if (!KEY_TYPES.includes(type)) {
      console.error(`Usage: npm run keys:rotate -- --type=<${KEY_TYPES.join('|')}>`);
      process.exit(1);
    }
    const previous = defaultKeyring.getActiveKey(type);
    const created = defaultKeyring.rotateKey(type);
    console.log(
      JSON.stringify(
        {
          action: 'rotate',
          type,
          newActiveKid: created.kid,
          demotedVerifyOnlyKid: previous.kid,
          createdAt: created.createdAt,
          expiresAt: created.expiresAt,
          note: 'Persist the new key material in your Secrets Provider (Vault) without logging secret bytes.',
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'retire') {
    const { type, kid } = flags;
    if (!KEY_TYPES.includes(type) || !kid) {
      console.error(`Usage: npm run keys:retire -- --type=<${KEY_TYPES.join('|')}> --kid=<kid>`);
      process.exit(1);
    }
    if (type === 'encryption') {
      await mongoose.connect(env.MONGO_URI);
    }
    try {
      const retired = await defaultKeyring.retireKey(type, kid, {
        isKeyInUse: type === 'encryption' ? isEncryptionKeyInUse : undefined,
      });
      console.log(JSON.stringify({ action: 'retire', type, kid: retired.kid, state: retired.state }));
    } finally {
      if (mongoose.connection.readyState === 1) await mongoose.disconnect();
    }
    return;
  }

  if (command === 'reencrypt') {
    await mongoose.connect(env.MONGO_URI);
    try {
      const summary = await reencryptAllFields();
      console.log(JSON.stringify({ action: 'reencrypt', ...summary }));
    } finally {
      await mongoose.disconnect();
    }
    return;
  }

  console.error('Unknown command. Use: rotate | retire | reencrypt');
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('keysCli.js')) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
