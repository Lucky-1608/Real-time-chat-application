import Workspace from '../../models/Workspace.js';
import Message from '../../models/Message.js';
import MessageEmbedding from '../../models/MessageEmbedding.js';
import { defaultStorageService } from '../storage.js';
import { audit } from '../auditService.js';
import { isFeatureEnabled } from '../featureFlags.js';
import { retentionSweptCounter } from '../metricsService.js';

const BATCH_SIZE = 200;

export function createRetentionSweeper({
  storageService = defaultStorageService,
  nowFn = () => new Date(),
} = {}) {
  async function sweepWorkspace(workspaceDoc) {
    const days = workspaceDoc?.settings?.retentionDays;
    if (!days || days <= 0) return 0;

    const cutoff = new Date(nowFn().getTime() - days * 86_400_000);
    let totalSwept = 0;

    while (true) {
      const expired = await Message.find({
        workspace: workspaceDoc._id,
        createdAt: { $lt: cutoff },
      })
        .select({ _id: 1, attachments: 1 })
        .limit(BATCH_SIZE)
        .lean();

      if (expired.length === 0) break;

      for (const msg of expired) {
        for (const att of msg.attachments || []) {
          if (att.key) {
            await storageService.deleteObject(att.key).catch(() => {});
          }
        }
      }

      const ids = expired.map((m) => m._id);
      await Promise.all([
        Message.deleteMany({ workspace: workspaceDoc._id, _id: { $in: ids } }),
        MessageEmbedding.deleteMany({ workspace: workspaceDoc._id, message: { $in: ids } }),
      ]);

      totalSwept += ids.length;
      if (expired.length < BATCH_SIZE) break;
    }

    if (totalSwept > 0) {
      retentionSweptCounter.inc(totalSwept);
      await audit('workspace.retention_swept', {
        targetType: 'Workspace',
        targetId: workspaceDoc._id.toString(),
        metadata: { retentionDays: days, sweptCount: totalSwept },
      });
    }

    return totalSwept;
  }

  async function sweepAllWorkspaces() {
    if (!(await isFeatureEnabled('retentionSweeper'))) {
      return { sweptCount: 0, workspacesChecked: 0 };
    }

    const workspaces = await Workspace.find(
      { 'settings.retentionDays': { $gt: 0 } },
      { _id: 1, 'settings.retentionDays': 1 }
    ).lean();

    let sweptCount = 0;
    for (const ws of workspaces) {
      sweptCount += await sweepWorkspace(ws);
    }

    return { sweptCount, workspacesChecked: workspaces.length };
  }

  return {
    sweepWorkspace,
    sweepAllWorkspaces,
  };
}

export const defaultRetentionSweeper = createRetentionSweeper();
