// MongoDB least-privilege roles and users for PulseChat (Sub-phase 18.2).
// Executed automatically by mongo:7 on fresh volume initialization, or idempotently.

const DB_NAME = process.env.MONGO_APP_DB || 'chat-app';
const appDb = db.getSiblingDB(DB_NAME);

const APP_COLLECTIONS = [
  'users',
  'rooms',
  'messages',
  'sessions',
  'workspaces',
  'workspacemembers',
  'workspaceinvites',
  'invitelinks',
  'reports',
  'bots',
  'incomingwebhooks',
  'outgoingwebhooks',
  'outgoingdeliveryjobs',
  'webhookdeliveries',
  'webhookidempotencies',
  'messageembeddings',
  'pushsubscriptions',
  'billingevents',
  'scheduledmessages',
  'starredmessages',
  'drafts',
  'featureflags',
];

function ensureRole(roleName, privileges, roles = []) {
  try {
    appDb.updateRole(roleName, { privileges, roles });
  } catch {
    appDb.createRole({ role: roleName, privileges, roles });
  }
}

function ensureUser(user, pwd, roles) {
  try {
    appDb.updateUser(user, { pwd, roles });
  } catch {
    appDb.createUser({ user, pwd, roles });
  }
}

// (a) App user: readWrite on app collections only — NO dropCollection, NO createIndex, NO dbAdmin, NO auditevents
ensureRole(
  'pulsechatAppRole',
  APP_COLLECTIONS.map((collection) => ({
    resource: { db: DB_NAME, collection },
    actions: ['find', 'insert', 'update', 'remove'],
  }))
);

// (b) Audit writer: insert and find ONLY on auditevents (append-only, separate pool)
ensureRole('pulsechatAuditRole', [
  {
    resource: { db: DB_NAME, collection: 'auditevents' },
    actions: ['insert', 'find'],
  },
]);

// (c) Migration user: schema/index privileges ONLY for migration CLI
ensureRole(
  'pulsechatMigrationRole',
  [
    {
      resource: { db: DB_NAME, collection: '' },
      actions: ['createIndex', 'dropIndex', 'collMod', 'listCollections', 'listIndexes'],
    },
  ],
  [{ role: 'readWrite', db: DB_NAME }, { role: 'dbAdmin', db: DB_NAME }]
);

const appPass = process.env.MONGO_APP_PASSWORD || 'pulsechat-app-local-pass';
const auditPass = process.env.MONGO_AUDIT_PASSWORD || 'pulsechat-audit-local-pass';
const migratorPass = process.env.MONGO_MIGRATOR_PASSWORD || 'pulsechat-migrator-local-pass';
const readonlyPass = process.env.MONGO_READONLY_PASSWORD || 'pulsechat-readonly-local-pass';

ensureUser('pulsechat_app', appPass, [{ role: 'pulsechatAppRole', db: DB_NAME }]);
ensureUser('pulsechat_audit', auditPass, [{ role: 'pulsechatAuditRole', db: DB_NAME }]);
ensureUser('pulsechat_migrator', migratorPass, [{ role: 'pulsechatMigrationRole', db: DB_NAME }]);
ensureUser('pulsechat_readonly', readonlyPass, [{ role: 'read', db: DB_NAME }]);
