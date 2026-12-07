import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentArtifactService as AgentArtifactServiceType } from '../agent-artifact.service.js';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-tower-artifacts-'));
const dataDir = path.join(testRoot, 'data');
const dbPath = path.join(dataDir, 'test.db');
const workspaceDir = path.join(testRoot, 'workspace');
process.env.AGENT_TOWER_DATABASE_URL = `file:${dbPath}`;
process.env.AGENT_TOWER_DATA_DIR = dataDir;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '../../..');
const schemaPath = path.join(serverRoot, 'prisma/schema.prisma');

let prisma: PrismaClient;
let service: AgentArtifactServiceType;

async function seedSession() {
  const project = await prisma.project.create({
    data: { name: 'Artifacts', repoPath: workspaceDir },
  });
  const task = await prisma.task.create({
    data: { title: 'Create deliverable', projectId: project.id },
  });
  const workspace = await prisma.workspace.create({
    data: {
      taskId: task.id,
      branchName: 'feature/artifacts',
      worktreePath: workspaceDir,
      workingDir: workspaceDir,
    },
  });
  return prisma.session.create({
    data: {
      workspaceId: workspace.id,
      agentType: 'CODEX',
      prompt: 'Create the report',
    },
  });
}

describe('AgentArtifactService', () => {
  beforeAll(async () => {
    await fs.mkdir(dataDir, { recursive: true });
    execFileSync(
      'pnpm',
      ['exec', 'prisma', 'db', 'push', '--skip-generate', `--schema=${schemaPath}`],
      {
        cwd: serverRoot,
        env: { ...process.env, AGENT_TOWER_DATABASE_URL: `file:${dbPath}` },
        stdio: 'pipe',
      },
    );
    const [{ AgentArtifactService }, utils] = await Promise.all([
      import('../agent-artifact.service.js'),
      import('../../utils/index.js'),
    ]);
    prisma = utils.prisma;
    service = new AgentArtifactService(dataDir);
  });

  beforeEach(async () => {
    await prisma.agentMessageArtifact.deleteMany();
    await prisma.agentArtifact.deleteMany();
    await prisma.session.deleteMany();
    await prisma.workspace.deleteMany();
    await prisma.task.deleteMany();
    await prisma.project.deleteMany();
    await fs.rm(workspaceDir, { recursive: true, force: true });
    await fs.rm(path.join(dataDir, 'artifacts'), { recursive: true, force: true });
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await fs.rm(testRoot, { recursive: true, force: true });
  });

  it('keeps a verified published copy after the workspace file is removed', async () => {
    const session = await seedSession();
    const outputDir = path.join(workspaceDir, 'output');
    await fs.mkdir(outputDir);
    await fs.writeFile(path.join(outputDir, 'report.txt'), 'final report');

    const published = await service.publish(session.id, 'output/report.txt');
    await fs.rm(workspaceDir, { recursive: true, force: true });
    const downloadable = await service.findOrPublish(session.id, 'output/report.txt');

    expect(downloadable.id).toBe(published.id);
    expect(downloadable.mimeType).toBe('text/plain');
    expect(downloadable.sizeBytes).toBe(Buffer.byteLength('final report'));
    await expect(fs.readFile(downloadable.storagePath, 'utf8')).resolves.toBe('final report');
  });

  it('rejects traversal and symlinks instead of reading outside the working directory', async () => {
    const session = await seedSession();
    const outsideFile = path.join(testRoot, 'secret.txt');
    await fs.writeFile(outsideFile, 'secret');
    await fs.symlink(outsideFile, path.join(workspaceDir, 'linked-secret.txt'));

    await expect(service.publish(session.id, '../secret.txt')).rejects.toMatchObject({
      code: 'INVALID_ARTIFACT_PATH',
    });
    await expect(service.publish(session.id, 'linked-secret.txt')).rejects.toMatchObject({
      code: 'INVALID_ARTIFACT_PATH',
    });
  });

  it('publishes files declared by assistant output before workspace cleanup', async () => {
    const session = await seedSession();
    await fs.mkdir(path.join(workspaceDir, 'output'));
    await fs.writeFile(path.join(workspaceDir, 'output', 'summary.csv'), 'name,value\nready,1\n');
    await prisma.session.update({
      where: { id: session.id },
      data: {
        logSnapshot: JSON.stringify({
          entries: [{
            id: 'assistant-1',
            timestamp: Date.now(),
            entryType: 'assistant_message',
            content: 'Ready.\n::agent-download{file="output/summary.csv"}',
          }],
        }),
      },
    });

    await expect(service.publishDeclaredArtifacts(session.id)).resolves.toEqual({
      published: 1,
      failed: 0,
    });
    await fs.rm(workspaceDir, { recursive: true, force: true });
    const downloadable = await service.findOrPublish(session.id, 'output/summary.csv');

    expect(downloadable.mimeType).toBe('text/csv');
    await expect(fs.readFile(downloadable.storagePath, 'utf8')).resolves.toBe('name,value\nready,1\n');
  });

  it('keeps the version each message first showed when the file is overwritten', async () => {
    const session = await seedSession();
    const imagePath = path.join(workspaceDir, 'logo.png');
    await fs.writeFile(imagePath, 'logo v1');
    const first = await service.findOrPublish(session.id, 'logo.png', { messageId: 'message-1' });

    await fs.writeFile(imagePath, 'logo version 2');
    const second = await service.findOrPublish(session.id, 'logo.png', { messageId: 'message-2' });
    const firstAgain = await service.findOrPublish(session.id, 'logo.png', { messageId: 'message-1', verify: 'size' });

    await expect(fs.readFile(first.storagePath, 'utf8')).resolves.toBe('logo v1');
    await expect(fs.readFile(second.storagePath, 'utf8')).resolves.toBe('logo version 2');
    expect(firstAgain.hash).toBe(first.hash);
    expect(second.hash).not.toBe(first.hash);
    // A download without a message gets the latest published version.
    const latest = await service.findOrPublish(session.id, 'logo.png');
    expect(latest.hash).toBe(second.hash);
  });

  it('records one version when the same message is resolved concurrently', async () => {
    const session = await seedSession();
    await fs.writeFile(path.join(workspaceDir, 'chart.png'), 'chart');

    const results = await Promise.all([1, 2, 3].map(() => (
      service.findOrPublish(session.id, 'chart.png', { messageId: 'message-1', verify: 'size' })
    )));

    expect(new Set(results.map((result) => result.hash)).size).toBe(1);
    await expect(prisma.agentMessageArtifact.count()).resolves.toBe(1);
  });

  it('falls back to the latest published copy when an unseen message names a removed file', async () => {
    const session = await seedSession();
    await fs.writeFile(path.join(workspaceDir, 'shot.png'), 'screenshot');
    const published = await service.publish(session.id, 'shot.png');
    await fs.rm(workspaceDir, { recursive: true, force: true });

    const shown = await service.findOrPublish(session.id, 'shot.png', { messageId: 'old-message', verify: 'size' });

    expect(shown.hash).toBe(published.hash);
    await expect(fs.readFile(shown.storagePath, 'utf8')).resolves.toBe('screenshot');
  });

  it('binds directives and markdown images of the latest turn to their messages', async () => {
    const session = await seedSession();
    await fs.mkdir(path.join(workspaceDir, 'output'));
    await fs.writeFile(path.join(workspaceDir, 'output', 'chart.png'), 'chart v1');
    await fs.writeFile(path.join(workspaceDir, 'output', 'map.png'), 'map');
    await fs.writeFile(path.join(workspaceDir, 'output', 'old.png'), 'old turn');
    await prisma.session.update({
      where: { id: session.id },
      data: {
        logSnapshot: JSON.stringify({
          entries: [
            { id: 'assistant-old', timestamp: 1, entryType: 'assistant_message', content: '::agent-download{file="output/old.png"}' },
            { id: 'user-2', timestamp: 2, entryType: 'user_message', content: 'Draw it' },
            {
              id: 'assistant-2',
              timestamp: 3,
              entryType: 'assistant_message',
              content: `Chart:\n::agent-download{file="output/chart.png"}\n![map](${workspaceDir}/output/map.png)\n![chart again](./output/chart.png)`,
            },
          ],
        }),
      },
    });

    await expect(service.publishDeclaredArtifacts(session.id)).resolves.toEqual({ published: 2, failed: 0 });
    // Already bound messages are skipped on the next turn end.
    await expect(service.publishDeclaredArtifacts(session.id)).resolves.toEqual({ published: 0, failed: 0 });

    await fs.writeFile(path.join(workspaceDir, 'output', 'chart.png'), 'chart v2');
    await fs.rm(path.join(workspaceDir, 'output', 'map.png'));
    const chart = await service.findOrPublish(session.id, 'output/chart.png', { messageId: 'assistant-2' });
    const map = await service.findOrPublish(session.id, 'output/map.png', { messageId: 'assistant-2' });
    await expect(fs.readFile(chart.storagePath, 'utf8')).resolves.toBe('chart v1');
    await expect(fs.readFile(map.storagePath, 'utf8')).resolves.toBe('map');
    const bound = await prisma.agentMessageArtifact.findMany({ select: { messageId: true, sourcePath: true } });
    expect(bound.map((row) => `${row.messageId}:${row.sourcePath}`).sort()).toEqual([
      'assistant-2:output/chart.png',
      'assistant-2:output/map.png',
    ]);
  });

  it('detects a modified managed copy before download', async () => {
    const session = await seedSession();
    await fs.writeFile(path.join(workspaceDir, 'result.txt'), 'original');
    const published = await service.publish(session.id, 'result.txt');
    await fs.writeFile(published.storagePath, 'tampered');
    await fs.rm(workspaceDir, { recursive: true, force: true });

    await expect(service.findOrPublish(session.id, 'result.txt')).rejects.toMatchObject({
      code: 'WORKING_DIR_NOT_FOUND',
    });
  });
});
