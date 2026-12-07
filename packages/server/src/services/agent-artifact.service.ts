import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  extractAgentDownloadPaths,
  extractAgentMarkdownImagePaths,
  normalizeAgentDownloadPath,
} from '@agent-tower/shared';
import type { NormalizedConversation } from '../output/types.js';
import { sessionMsgStoreManager } from '../output/index.js';
import { SessionContext } from '../types/index.js';
import { prisma } from '../utils/index.js';
import { resolveDataDir } from '../utils/data-dir.js';
import { getWorkspaceWorkingDir } from './workspace-kind.js';

const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const MAX_DECLARED_ARTIFACTS_PER_TURN = 20;

const MIME_TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
};

/** Types the chat may show inline. Everything else is only offered as a download. */
export const INLINE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
]);

export type AgentArtifactErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'WORKING_DIR_NOT_FOUND'
  | 'INVALID_ARTIFACT_PATH'
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_NOT_FILE'
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_STORAGE_INVALID';

export class AgentArtifactError extends Error {
  constructor(
    readonly code: AgentArtifactErrorCode,
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AgentArtifactError';
  }
}

export interface AgentArtifactDownload {
  id: string;
  sourcePath: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  hash: string;
}

export interface AgentArtifactLookupOptions {
  /**
   * The assistant log entry or room message that shows the file. The message
   * keeps the version it was first resolved with.
   */
  messageId?: string;
  /**
   * How to check the managed copy before serving it. `hash` re-reads the whole
   * copy (downloads); `size` only checks that the copy is intact on disk, which
   * keeps repeated image views cheap.
   */
  verify?: 'hash' | 'size';
}

type ArtifactVersion = Omit<AgentArtifactDownload, 'id'>;

function isSameOrChildPath(candidate: string, base: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function mimeTypeFor(fileName: string): string {
  return MIME_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

function snapshotForSession(sessionId: string, serialized: string | null): NormalizedConversation | null {
  const live = sessionMsgStoreManager.get(sessionId)?.getSnapshot();
  if (live) return live;
  if (!serialized) return null;
  try {
    return JSON.parse(serialized) as NormalizedConversation;
  } catch {
    return null;
  }
}

interface DeclaringMessage {
  id: string;
  content: string;
}

function latestTurnAssistantMessages(snapshot: NormalizedConversation): DeclaringMessage[] {
  let latestUserIndex = -1;
  for (let index = snapshot.entries.length - 1; index >= 0; index--) {
    if (snapshot.entries[index]?.entryType === 'user_message') {
      latestUserIndex = index;
      break;
    }
  }
  return snapshot.entries
    .slice(latestUserIndex + 1)
    .filter((entry) => entry.entryType === 'assistant_message')
    .map((entry) => ({ id: entry.id, content: entry.content }));
}

function isUniqueConflict(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'P2002';
}

function toVersion(artifact: ArtifactVersion): ArtifactVersion {
  const { sourcePath, originalName, mimeType, sizeBytes, storagePath, hash } = artifact;
  return { sourcePath, originalName, mimeType, sizeBytes, storagePath, hash };
}

export class AgentArtifactService {
  private readonly storageRoot: string;

  constructor(dataDir = resolveDataDir()) {
    this.storageRoot = path.join(dataDir, 'artifacts');
  }

  async publish(sessionId: string, requestedPath: string): Promise<AgentArtifactDownload> {
    const sourcePath = normalizeAgentDownloadPath(requestedPath);
    if (!sourcePath) {
      throw new AgentArtifactError(
        'INVALID_ARTIFACT_PATH',
        400,
        'Artifact path must be a safe path relative to the session working directory',
      );
    }

    const workingDir = await this.findSessionWorkingDir(sessionId);
    let workingDirReal: string;
    try {
      workingDirReal = await fs.realpath(workingDir);
    } catch {
      throw new AgentArtifactError('WORKING_DIR_NOT_FOUND', 404, 'Session working directory not found');
    }

    const candidate = path.resolve(workingDirReal, ...sourcePath.split('/'));
    if (!isSameOrChildPath(candidate, workingDirReal)) {
      throw new AgentArtifactError('INVALID_ARTIFACT_PATH', 400, 'Artifact path is outside the session working directory');
    }

    let sourceReal: string;
    let sourceStat;
    try {
      const sourceLinkStat = await fs.lstat(candidate);
      if (sourceLinkStat.isSymbolicLink()) {
        throw new AgentArtifactError('INVALID_ARTIFACT_PATH', 400, 'Artifact cannot be a symbolic link');
      }
      sourceReal = await fs.realpath(candidate);
      if (!isSameOrChildPath(sourceReal, workingDirReal)) {
        throw new AgentArtifactError('INVALID_ARTIFACT_PATH', 400, 'Artifact path is outside the session working directory');
      }
      sourceStat = await fs.stat(sourceReal);
    } catch (error) {
      if (error instanceof AgentArtifactError) throw error;
      throw new AgentArtifactError('ARTIFACT_NOT_FOUND', 404, 'Artifact file not found');
    }

    if (!sourceStat.isFile()) {
      throw new AgentArtifactError('ARTIFACT_NOT_FILE', 400, 'Artifact path is not a file');
    }
    if (sourceStat.size > MAX_ARTIFACT_BYTES) {
      throw new AgentArtifactError('ARTIFACT_TOO_LARGE', 413, 'Artifact exceeds the 50 MB limit');
    }

    const tempDir = path.join(this.storageRoot, '.tmp');
    await fs.mkdir(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, randomUUID());
    try {
      await fs.copyFile(sourceReal, tempPath, fsConstants.COPYFILE_EXCL);
      const copiedStat = await fs.stat(tempPath);
      if (!copiedStat.isFile()) {
        throw new AgentArtifactError('ARTIFACT_NOT_FILE', 400, 'Artifact path is not a file');
      }
      if (copiedStat.size > MAX_ARTIFACT_BYTES) {
        throw new AgentArtifactError('ARTIFACT_TOO_LARGE', 413, 'Artifact exceeds the 50 MB limit');
      }

      const hash = await hashFile(tempPath);
      const artifactDir = path.join(this.storageRoot, hash.slice(0, 2));
      const storagePath = path.join(artifactDir, hash);
      await fs.mkdir(artifactDir, { recursive: true });
      try {
        await fs.copyFile(tempPath, storagePath, fsConstants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      const originalName = path.posix.basename(sourcePath);
      return prisma.agentArtifact.upsert({
        where: { sessionId_sourcePath: { sessionId, sourcePath } },
        create: {
          sessionId,
          sourcePath,
          originalName,
          mimeType: mimeTypeFor(originalName),
          sizeBytes: copiedStat.size,
          storagePath,
          hash,
        },
        update: {
          originalName,
          mimeType: mimeTypeFor(originalName),
          sizeBytes: copiedStat.size,
          storagePath,
          hash,
        },
      });
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  async findOrPublish(
    sessionId: string,
    requestedPath: string,
    options: AgentArtifactLookupOptions = {},
  ): Promise<AgentArtifactDownload> {
    const sourcePath = normalizeAgentDownloadPath(requestedPath);
    if (!sourcePath) {
      throw new AgentArtifactError(
        'INVALID_ARTIFACT_PATH',
        400,
        'Artifact path must be a safe path relative to the session working directory',
      );
    }
    const verify = options.verify ?? 'hash';
    if (options.messageId) {
      return this.findOrBindMessageVersion(sessionId, options.messageId, sourcePath, verify);
    }

    const existing = await prisma.agentArtifact.findUnique({
      where: { sessionId_sourcePath: { sessionId, sourcePath } },
    });
    if (existing) {
      try {
        await this.verifyStoredArtifact(existing, verify);
        return existing;
      } catch (error) {
        if (!(error instanceof AgentArtifactError)) throw error;
      }
    }

    return this.publish(sessionId, sourcePath);
  }

  /**
   * Publishes the files shared (download directives and markdown images) by
   * the latest turn's assistant messages and by this session's room messages,
   * and records, per message, the version it shows. Messages that already have
   * a version are skipped. This runs when a turn ends, so the copies outlive
   * workspace cleanup even when nobody opened the conversation in the meantime.
   */
  async publishDeclaredArtifacts(sessionId: string): Promise<{ published: number; failed: number }> {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      select: { logSnapshot: true },
    });
    if (!session) return { published: 0, failed: 0 };

    const messages: DeclaringMessage[] = [];
    const snapshot = snapshotForSession(sessionId, session.logSnapshot);
    if (snapshot) {
      messages.push(...latestTurnAssistantMessages(snapshot));
    }

    const invocations = await prisma.agentInvocation.findMany({
      where: { sessionId },
      select: { id: true },
    });
    if (invocations.length > 0) {
      const roomMessages = await prisma.roomMessage.findMany({
        where: { senderInvocationId: { in: invocations.map((invocation) => invocation.id) } },
        select: { id: true, content: true },
        orderBy: { createdAt: 'desc' },
      });
      messages.push(...roomMessages);
    }

    // Markdown images may use absolute paths inside the working directory.
    const workingDir = await this.findSessionWorkingDir(sessionId).catch(() => undefined);
    const declared = messages.flatMap((message) => [
      ...new Set([
        ...extractAgentDownloadPaths(message.content),
        ...extractAgentMarkdownImagePaths(message.content, workingDir),
      ]),
    ].map((sourcePath) => ({ messageId: message.id, sourcePath })));
    if (declared.length === 0) return { published: 0, failed: 0 };

    const bound = await prisma.agentMessageArtifact.findMany({
      where: { sessionId, messageId: { in: [...new Set(declared.map((item) => item.messageId))] } },
      select: { messageId: true, sourcePath: true },
    });
    const boundKeys = new Set(bound.map((item) => `${item.messageId}\0${item.sourcePath}`));
    const pending = declared
      .filter((item) => !boundKeys.has(`${item.messageId}\0${item.sourcePath}`))
      .slice(0, MAX_DECLARED_ARTIFACTS_PER_TURN);

    let published = 0;
    let failed = 0;
    for (const item of pending) {
      try {
        await this.findOrPublish(sessionId, item.sourcePath, { messageId: item.messageId, verify: 'size' });
        published++;
      } catch {
        failed++;
      }
    }
    return { published, failed };
  }

  /**
   * The version a message shows. The first resolution reads the file as it is
   * now and records that version for the message, so a later overwrite of the
   * same path changes neither this message nor the next one. A file that is
   * already gone falls back to its latest published copy.
   */
  private async findOrBindMessageVersion(
    sessionId: string,
    messageId: string,
    sourcePath: string,
    verify: 'hash' | 'size',
  ): Promise<AgentArtifactDownload> {
    const where = { sessionId_messageId_sourcePath: { sessionId, messageId, sourcePath } };
    const bound = await prisma.agentMessageArtifact.findUnique({ where });
    if (bound) {
      await this.verifyStoredArtifact(bound, verify);
      return bound;
    }

    const current = await this.publishOrLatest(sessionId, sourcePath, verify);
    try {
      return await prisma.agentMessageArtifact.create({
        data: { sessionId, messageId, ...toVersion(current) },
      });
    } catch (error) {
      // A concurrent request bound this message first; its version wins.
      if (!isUniqueConflict(error)) throw error;
      const winner = await prisma.agentMessageArtifact.findUnique({ where });
      if (!winner) throw error;
      await this.verifyStoredArtifact(winner, verify);
      return winner;
    }
  }

  private async publishOrLatest(
    sessionId: string,
    sourcePath: string,
    verify: 'hash' | 'size',
  ): Promise<AgentArtifactDownload> {
    try {
      return await this.publish(sessionId, sourcePath);
    } catch (error) {
      if (!(error instanceof AgentArtifactError)
        || (error.code !== 'ARTIFACT_NOT_FOUND' && error.code !== 'WORKING_DIR_NOT_FOUND')) {
        throw error;
      }
      const latest = await prisma.agentArtifact.findUnique({
        where: { sessionId_sourcePath: { sessionId, sourcePath } },
      });
      if (!latest) throw error;
      await this.verifyStoredArtifact(latest, verify);
      return latest;
    }
  }

  private async findSessionWorkingDir(sessionId: string): Promise<string> {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        context: true,
        conversationId: true,
        workspace: { select: { workspaceKind: true, workingDir: true, worktreePath: true } },
        conversation: { select: { workingDir: true, deletedAt: true } },
      },
    });
    if (!session) {
      throw new AgentArtifactError('SESSION_NOT_FOUND', 404, 'Session not found');
    }

    if (session.context === SessionContext.CONVERSATION || session.conversationId) {
      if (!session.conversation || session.conversation.deletedAt) {
        throw new AgentArtifactError('WORKING_DIR_NOT_FOUND', 404, 'Session working directory not found');
      }
      return session.conversation.workingDir;
    }
    if (!session.workspace) {
      throw new AgentArtifactError('WORKING_DIR_NOT_FOUND', 404, 'Session working directory not found');
    }
    return getWorkspaceWorkingDir(session.workspace);
  }

  private async verifyStoredArtifact(artifact: ArtifactVersion, mode: 'hash' | 'size' = 'hash'): Promise<void> {
    let storageRootReal: string;
    let fileReal: string;
    let stat;
    try {
      storageRootReal = await fs.realpath(this.storageRoot);
      const linkStat = await fs.lstat(artifact.storagePath);
      if (linkStat.isSymbolicLink()) throw new Error('symbolic link');
      fileReal = await fs.realpath(artifact.storagePath);
      stat = await fs.stat(fileReal);
    } catch {
      throw new AgentArtifactError('ARTIFACT_STORAGE_INVALID', 404, 'Published artifact is unavailable');
    }

    if (!isSameOrChildPath(fileReal, storageRootReal) || !stat.isFile() || stat.size !== artifact.sizeBytes) {
      throw new AgentArtifactError('ARTIFACT_STORAGE_INVALID', 404, 'Published artifact is unavailable');
    }
    if (mode === 'hash' && await hashFile(fileReal) !== artifact.hash) {
      throw new AgentArtifactError('ARTIFACT_STORAGE_INVALID', 404, 'Published artifact failed integrity verification');
    }
  }
}
