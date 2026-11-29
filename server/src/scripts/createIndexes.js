import mongoose from 'mongoose';
import env from '../config/env.js';

// Import all models so Mongoose registers every schema & index definition
import '../models/AuditEvent.js';
import '../models/BillingEvent.js';
import '../models/Bot.js';
import '../models/Draft.js';
import '../models/FeatureFlag.js';
import '../models/IncomingWebhook.js';
import '../models/InviteLink.js';
import '../models/Message.js';
import '../models/MessageEmbedding.js';
import '../models/OutgoingDeliveryJob.js';
import '../models/OutgoingWebhook.js';
import '../models/PushSubscription.js';
import '../models/Report.js';
import '../models/Room.js';
import '../models/ScheduledMessage.js';
import '../models/Session.js';
import '../models/StarredMessage.js';
import '../models/User.js';
import '../models/WebhookDelivery.js';
import '../models/WebhookIdempotency.js';
import '../models/Workspace.js';
import '../models/WorkspaceInvite.js';
import '../models/WorkspaceMember.js';

async function main() {
  const migrationUri = env.MONGO_MIGRATION_URI || env.MONGO_URI;
  await mongoose.connect(migrationUri, { autoIndex: true });
  try {
    const names = mongoose.modelNames();
    for (const name of names) {
      await mongoose.model(name).createIndexes();
    }
    console.log(JSON.stringify({ action: 'migrate:indexes', models: names.length }));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('[migrate:indexes] Failed:', err.message);
  process.exit(1);
});
