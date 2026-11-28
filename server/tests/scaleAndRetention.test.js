import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Workspace from '../src/models/Workspace.js';
import Room from '../src/models/Room.js';
import Message from '../src/models/Message.js';
import AuditEvent from '../src/models/AuditEvent.js';
import { createRetentionSweeper } from '../src/services/retention/retentionSweeper.js';

describe('Phase 16: Scale, Workspace Retention Sweeper & Metrics', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      Workspace.syncIndexes(),
      Room.syncIndexes(),
      Message.syncIndexes(),
      AuditEvent.syncIndexes(),
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      Workspace.deleteMany({}),
      Room.deleteMany({}),
      Message.deleteMany({}),
      AuditEvent.deleteMany({}),
    ]);
  });

  it('sweeps only messages older than workspace retentionDays, cleans attachments, and isolates other workspaces', async () => {
    const deletedKeys = [];
    const mockStorage = {
      deleteObject: vi.fn(async (key) => {
        deletedKeys.push(key);
      }),
    };

    const wsWithRetention = await Workspace.create({
      name: 'Retain7',
      slug: 'retain-7',
      ownerId: new mongoose.Types.ObjectId(),
      settings: { retentionDays: 7 },
    });
    const wsNoRetention = await Workspace.create({
      name: 'RetainForever',
      slug: 'retain-forever',
      ownerId: new mongoose.Types.ObjectId(),
      settings: { retentionDays: null },
    });

    const roomId1 = new mongoose.Types.ObjectId();
    const roomId2 = new mongoose.Types.ObjectId();
    const senderId = new mongoose.Types.ObjectId();
    const now = new Date('2026-06-15T00:00:00.000Z');
    const oldDate = new Date('2026-06-01T00:00:00.000Z'); // 14 days old
    const recentDate = new Date('2026-06-12T00:00:00.000Z'); // 3 days old

    // Old message in wsWithRetention -> should be swept + attachment deleted
    await Message.create({
      workspace: wsWithRetention._id,
      room: roomId1,
      sender: senderId,
      senderName: 'Alice',
      text: 'Expired message',
      attachments: [
        {
          key: `uploads/${roomId1}/old.png`,
          name: 'old.png',
          contentType: 'image/png',
          size: 512,
        },
      ],
      createdAt: oldDate,
      updatedAt: oldDate,
    });

    // Recent message in wsWithRetention -> must NOT be swept
    await Message.create({
      workspace: wsWithRetention._id,
      room: roomId1,
      sender: senderId,
      senderName: 'Alice',
      text: 'Recent message',
      createdAt: recentDate,
      updatedAt: recentDate,
    });

    // Old message in wsNoRetention -> must NOT be swept
    await Message.create({
      workspace: wsNoRetention._id,
      room: roomId2,
      sender: senderId,
      senderName: 'Bob',
      text: 'Forever message',
      createdAt: oldDate,
      updatedAt: oldDate,
    });

    const sweeper = createRetentionSweeper({
      storageService: mockStorage,
      nowFn: () => now,
    });

    const result = await sweeper.sweepAllWorkspaces();
    expect(result.sweptCount).toBe(1);
    expect(deletedKeys).toEqual([`uploads/${roomId1}/old.png`]);

    expect(
      await Message.countDocuments({ workspace: wsWithRetention._id })
    ).toBe(1);
    expect(
      await Message.countDocuments({ workspace: wsNoRetention._id })
    ).toBe(1);

    const auditEvt = await AuditEvent.findOne({ action: 'workspace.retention_swept' }).lean();
    expect(auditEvt).toBeTruthy();

    // Second sweep changes nothing (idempotent)
    const second = await sweeper.sweepAllWorkspaces();
    expect(second.sweptCount).toBe(0);
  });
});
