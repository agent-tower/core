import type { FastifyInstance } from 'fastify';
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import { requireTranslationOwner } from './translations.js';
import { isUserInput } from './user-input-origin.js';
import { getSessionManager, getMessageDeliveryService } from '../core/container.js';
import { AgentType, SessionContext } from '../types/index.js';
import { sessionLogReader } from '../services/session-log-reader.js';
import {
  LOG_WINDOW_DEFAULT_LIMIT,
  LOG_WINDOW_MAX_SIZE,
  type LogWindowRequest,
} from '../output/log-window.js';
import { prisma } from '../utils/index.js';
import { getProviderById } from '../executors/index.js';
import { RuntimeType, isAgentImagePath } from '@agent-tower/shared';
import { ServiceError } from '../errors.js';
import { assertWorkspaceSessionAvailable } from '../services/session-resource-cleanup.js';
import {
  AgentVisualizationError,
  AgentVisualizationService,
} from '../services/agent-visualization.service.js';
import {
  AgentArtifactError,
  AgentArtifactService,
  INLINE_IMAGE_MIME_TYPES,
} from '../services/agent-artifact.service.js';
import { TeamSchedulerService } from '../services/team-scheduler.service.js';
import { INTERNAL_API_INVOCATION_ID_HEADER } from '../utils/internal-api-token.js';

/** Most entries one `GET /sessions/:id/logs/entries` request may name. */
const LOG_ENTRY_CONTENT_MAX_IDS = 50;

/** A non-negative integer written in decimal digits within `[min, max]`, else `null`. */
function parseWindowCount(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= min && count <= max ? count : null;
}

/**
 * `GET /sessions/:id/logs/window` accepts exactly `tail=<n>` or
 * `before=<offset>[&limit=<n>]`. A parameter given twice or empty counts as
 * invalid; parameters the route does not know are ignored.
 */
function parseLogWindowQuery(query: Record<string, unknown>): { request: LogWindowRequest } | { error: string } {
  const sizeError = (name: string) => `${name} must be an integer from 1 to ${LOG_WINDOW_MAX_SIZE}`;
  const hasTail = query.tail !== undefined;
  const hasBefore = query.before !== undefined;
  if (hasTail === hasBefore) return { error: 'Give exactly one of tail and before' };
  if (hasTail) {
    if (query.limit !== undefined) return { error: 'limit is only allowed with before' };
    const size = parseWindowCount(query.tail, 1, LOG_WINDOW_MAX_SIZE);
    return size === null ? { error: sizeError('tail') } : { request: { kind: 'tail', size } };
  }
  const before = parseWindowCount(query.before, 0, Number.MAX_SAFE_INTEGER);
  if (before === null) return { error: 'before must be an integer of 0 or more' };
  const size = query.limit === undefined
    ? LOG_WINDOW_DEFAULT_LIMIT
    : parseWindowCount(query.limit, 1, LOG_WINDOW_MAX_SIZE);
  return size === null ? { error: sizeError('limit') } : { request: { kind: 'before', before, size } };
}

/** An empty result marks a malformed ID, which the route rejects. */
function decodeEntryId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

function buildProjectReadOnlyError(project: {
  name: string;
  archivedAt: Date | null;
  repoDeletedAt: Date | null;
}) {
  if (!project.archivedAt) return null;

  if (project.repoDeletedAt) {
    return {
      error: `Project "${project.name}" is archived and its local repository files were deleted. Restore it with a valid repoPath before continuing.`,
      code: 'PROJECT_ARCHIVED',
    };
  }

  return {
    error: `Project "${project.name}" is archived. Restore it before continuing.`,
    code: 'PROJECT_ARCHIVED',
  };
}

/**
 * Parse tokenUsage JSON string on a session object (or nested sessions).
 * Mutates in-place for convenience; returns the same reference.
 */
export function parseSessionTokenUsage<T extends { tokenUsage?: string | null }>(session: T): T & { tokenUsage?: Record<string, unknown> | null } {
  if (typeof session.tokenUsage === 'string') {
    try {
      (session as Record<string, unknown>).tokenUsage = JSON.parse(session.tokenUsage);
    } catch {
      (session as Record<string, unknown>).tokenUsage = null;
    }
  }
  return session as T & { tokenUsage?: Record<string, unknown> | null };
}

const createSessionSchema = z.object({
  clientSubmissionId: z.string().uuid().optional(),
  attachmentIds: z.array(z.string().min(1)).optional(),
  retryTask: z.boolean().optional(),
  agentType: z.nativeEnum(AgentType).optional(),
  prompt: z.string().min(1),
  variant: z.string().optional(),
  providerId: z.string().optional(),
});

const sendMessageSchema = z.object({
  systemAction: z.literal('resolve_conflicts').optional(),
  resolutionContextToken: z.string().min(1).max(256 * 1024).optional(),
  clientSubmissionId: z.string().uuid().optional(),
  attachmentIds: z.array(z.string().min(1)).optional(),
  message: z.string().min(1),
  providerId: z.string().optional(),
});

const resolvePermissionSchema = z.object({
  optionId: z.string().min(1).max(512),
});

const visualizationParamsSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1).max(255),
});

const artifactDownloadParamsSchema = z.object({
  id: z.string().min(1),
});

const artifactDownloadQuerySchema = z.object({
  path: z.string().min(1).max(1024),
  /** Log entry or room message that shows the file; it keeps its own version. */
  message: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/).optional(),
});

// An SVG opened in its own tab is a document on this origin; keep it inert.
const SVG_IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const VISUALIZATION_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://fonts.bunny.net",
  "font-src data: https://fonts.gstatic.com https://fonts.bunny.net",
  "img-src data: blob: https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com",
  "media-src data: blob:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts',
].join('; ');

function isConversationSession(session: { context?: string | null; conversationId?: string | null }) {
  return session.context === SessionContext.CONVERSATION || Boolean(session.conversationId);
}

function contentDisposition(type: 'attachment' | 'inline', fileName: string): string {
  const fallback = fileName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    || 'download';
  const encoded = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ));
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  const values = Array.isArray(header) ? header.join(',') : header;
  if (!values) return false;
  return values.split(',').some((value) => {
    const candidate = value.trim();
    return candidate === '*' || candidate === etag || candidate === `W/${etag}`;
  });
}

function validateWorkspaceBackedSession(existing: {
  context?: string | null;
  conversationId?: string | null;
  workspace?: {
    status: string;
    cleanedAt?: Date | null;
    task: {
      deletedAt?: Date | null;
      project: { name: string; archivedAt: Date | null; repoDeletedAt: Date | null };
    };
  } | null;
}, reply: any): null | Record<string, string> {
  if (isConversationSession(existing)) {
    return null;
  }

  if (!existing.workspace) {
    reply.code(404);
    return { error: 'Workspace not found', code: 'NOT_FOUND' };
  }

  if (existing.workspace.task.deletedAt) {
    reply.code(404);
    return { error: 'Task not found', code: 'NOT_FOUND' };
  }

  const projectError = buildProjectReadOnlyError(existing.workspace.task.project);
  if (projectError) {
    reply.code(400);
    return projectError;
  }

  try {
    assertWorkspaceSessionAvailable(existing.workspace);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    reply.code(error.statusCode);
    return { error: error.message, code: error.code };
  }

  return null;
}

export async function sessionRoutes(app: FastifyInstance) {
  const sessionService = getSessionManager();
  const visualizationService = new AgentVisualizationService();
  const artifactService = new AgentArtifactService();

  // 创建会话
  app.post<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/sessions',
    async (request, reply) => {
      const body = createSessionSchema.parse(request.body);
      const workspace = await prisma.workspace.findUnique({
        where: { id: request.params.workspaceId },
        include: { task: { include: { project: true } } },
      });
      if (!workspace) {
        reply.code(404);
        return { error: 'Workspace not found', code: 'NOT_FOUND' };
      }
      if (workspace.task.deletedAt) {
        reply.code(404);
        return { error: 'Task not found', code: 'NOT_FOUND' };
      }

      const projectError = buildProjectReadOnlyError(workspace.task.project);
      if (projectError) {
        reply.code(400);
        return projectError;
      }

      // 如果提供了 providerId，从 provider 推导 agentType
      let agentType: AgentType;
      if (body.providerId) {
        const provider = getProviderById(body.providerId);
        if (!provider) {
          reply.code(400);
          return { error: `Provider not found: ${body.providerId}` };
        }
        agentType = provider.agentType as AgentType;
      } else if (body.agentType) {
        agentType = body.agentType;
      } else {
        reply.code(400);
        return { error: 'Either agentType or providerId must be provided' };
      }

      try {
        const session = await sessionService.create(
          request.params.workspaceId,
          agentType,
          body.prompt,
          body.variant,
          body.providerId,
          { clientSubmissionId: body.clientSubmissionId, attachmentIds: body.attachmentIds, retryTask: isUserInput(request) && body.retryTask },
        );
        reply.code(201);
        return session;
      } catch (error) {
        if (error instanceof ServiceError) {
          reply.code(error.statusCode);
          return { error: error.message, code: error.code };
        }
        throw error;
      }
    }
  );

  // 获取会话详情
  app.get<{ Params: { id: string } }>(
    '/sessions/:id',
    async (request, reply) => {
      const session = await sessionService.findById(request.params.id);
      if (!session) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      return parseSessionTokenUsage(session);
    }
  );

  app.get<{ Params: { id: string; file: string } }>(
    '/sessions/:id/visualizations/:file',
    async (request, reply) => {
      const parsedParams = visualizationParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        reply.code(400);
        return { error: 'Validation failed', code: 'VALIDATION_ERROR', details: parsedParams.error.errors };
      }
      try {
        const html = await visualizationService.read(parsedParams.data.id, parsedParams.data.file);
        reply.header('Content-Security-Policy', VISUALIZATION_CSP);
        reply.header('Cache-Control', 'no-store');
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.type('text/html; charset=utf-8');
        return reply.send(html);
      } catch (error) {
        if (error instanceof AgentVisualizationError) {
          reply.code(error.statusCode);
          return { error: error.message, code: error.code };
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path: string } }>(
    '/sessions/:id/artifacts/download',
    async (request, reply) => {
      const parsedParams = artifactDownloadParamsSchema.safeParse(request.params);
      const parsedQuery = artifactDownloadQuerySchema.safeParse(request.query);
      if (!parsedParams.success || !parsedQuery.success) {
        reply.code(400);
        return {
          error: 'Validation failed',
          code: 'VALIDATION_ERROR',
          details: !parsedParams.success
            ? parsedParams.error.errors
            : !parsedQuery.success
              ? parsedQuery.error.errors
              : [],
        };
      }

      try {
        const artifact = await artifactService.findOrPublish(
          parsedParams.data.id,
          parsedQuery.data.path,
          { messageId: parsedQuery.data.message, verify: 'hash' },
        );
        return reply
          .type(artifact.mimeType)
          .header('Content-Disposition', contentDisposition('attachment', artifact.originalName))
          .header('Content-Length', String(artifact.sizeBytes))
          .header('Cache-Control', 'private, no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .send(createReadStream(artifact.storagePath));
      } catch (error) {
        if (error instanceof AgentArtifactError) {
          reply.code(error.statusCode);
          return { error: error.message, code: error.code };
        }
        throw error;
      }
    },
  );

  // Shows an image the agent shared, inside the chat. Same lookup as the
  // download, but only for image types, displayed inline and cacheable.
  app.get<{ Params: { id: string }; Querystring: { path: string; message?: string } }>(
    '/sessions/:id/artifacts/view',
    async (request, reply) => {
      const parsedParams = artifactDownloadParamsSchema.safeParse(request.params);
      const parsedQuery = artifactDownloadQuerySchema.safeParse(request.query);
      if (!parsedParams.success || !parsedQuery.success) {
        reply.code(400);
        return {
          error: 'Validation failed',
          code: 'VALIDATION_ERROR',
          details: !parsedParams.success
            ? parsedParams.error.errors
            : !parsedQuery.success
              ? parsedQuery.error.errors
              : [],
        };
      }
      if (!isAgentImagePath(parsedQuery.data.path)) {
        reply.code(415);
        return { error: 'Only image artifacts can be viewed inline', code: 'ARTIFACT_NOT_IMAGE' };
      }

      try {
        const messageId = parsedQuery.data.message;
        const artifact = await artifactService.findOrPublish(
          parsedParams.data.id,
          parsedQuery.data.path,
          { messageId, verify: 'size' },
        );
        if (!INLINE_IMAGE_MIME_TYPES.has(artifact.mimeType)) {
          reply.code(415);
          return { error: 'Only image artifacts can be viewed inline', code: 'ARTIFACT_NOT_IMAGE' };
        }

        const etag = `"${artifact.hash}"`;
        reply
          .header('ETag', etag)
          // A message keeps the version it first showed, so its URL never
          // changes content. Without a message, revalidate against the hash.
          .header('Cache-Control', messageId ? 'private, max-age=31536000, immutable' : 'private, no-cache')
          .header('X-Content-Type-Options', 'nosniff');
        if (artifact.mimeType === 'image/svg+xml') {
          reply.header('Content-Security-Policy', SVG_IMAGE_CSP);
        }
        if (matchesEtag(request.headers['if-none-match'], etag)) {
          return reply.code(304).send();
        }
        return reply
          .type(artifact.mimeType)
          .header('Content-Disposition', contentDisposition('inline', artifact.originalName))
          .header('Content-Length', String(artifact.sizeBytes))
          .send(createReadStream(artifact.storagePath));
      } catch (error) {
        if (error instanceof AgentArtifactError) {
          reply.code(error.statusCode);
          return { error: error.message, code: error.code };
        }
        throw error;
      }
    },
  );

  // 启动会话
  app.post<{ Params: { id: string } }>(
    '/sessions/:id/start',
    async (request, reply) => {
      const existing = await prisma.session.findUnique({
        where: { id: request.params.id },
        include: {
          workspace: { include: { task: { include: { project: true } } } },
          conversation: true,
        },
      });
      if (!existing) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      const workspaceError = validateWorkspaceBackedSession(existing, reply);
      if (workspaceError) return workspaceError;

      if (isUserInput(request)) {
        await requireTranslationOwner(request);
        const body = z.object({ clientSubmissionId: z.string().uuid().optional() }).parse(request.body ?? {});
        try {
          const result = await getMessageDeliveryService().submitSession({ sessionId: request.params.id, initial: true, clientSubmissionId: body.clientSubmissionId });
          return reply.code(202).send(result);
        } catch (error) {
          if (error instanceof ServiceError) return reply.code(error.statusCode).send({ error: error.message, code: error.code, ...(['DELIVERY_QUEUE_FULL', 'CONFLICT_CONTEXT_INVALID'].includes(error.code) ? { accepted: false } : {}) });
          throw error;
        }
      }
      const result = await sessionService.start(request.params.id);
      if (!result) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      return { success: true };
    }
  );

  // 停止会话
  app.post<{ Params: { id: string } }>(
    '/sessions/:id/stop',
    async (request, reply) => {
      const result = await new TeamSchedulerService().stopSession(request.params.id);
      if (!result) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      return { success: true };
    }
  );

  // 发送消息（统一入口 — 无论 session 是 RUNNING 还是 COMPLETED/CANCELLED）
  app.post<{ Params: { id: string } }>(
    '/sessions/:id/message',
    async (request, reply) => {
      const body = sendMessageSchema.parse(request.body);
      try {
        // System actions are owner-only even if an Agent/internal caller supplies the flag.
        const conflictActor = body.systemAction ? await requireTranslationOwner(request) : undefined;
        const existing = await prisma.session.findUnique({
          where: { id: request.params.id },
          include: {
            workspace: { include: { task: { include: { project: true } } } },
            conversation: true,
          },
        });
        if (!existing) {
          reply.code(404);
          return { error: 'Session not found' };
        }
        const workspaceError = validateWorkspaceBackedSession(existing, reply);
        if (workspaceError) return workspaceError;

        if (isUserInput(request) || body.systemAction) {
          await requireTranslationOwner(request);
          const result = await getMessageDeliveryService().submitSession({ sessionId: request.params.id, message: body.message, providerId: body.providerId, attachmentIds: body.systemAction ? [] : body.attachmentIds, systemAction: body.systemAction, resolutionContextToken: body.resolutionContextToken, conflictActor, clientSubmissionId: body.clientSubmissionId });
          return reply.code(202).send(result);
        }
        const headerInvocationId = request.headers[INTERNAL_API_INVOCATION_ID_HEADER];
        const trustedInvocationId = request.agentTowerAgentIdentity?.invocationId
          ?? (request.agentTowerAuthKind === 'internal' && typeof headerInvocationId === 'string'
            ? headerInvocationId
            : undefined);
        const result = await sessionService.sendMessage(
          request.params.id,
          body.message,
          body.providerId,
          trustedInvocationId,
        );
        if (!result) {
          reply.code(404);
          return { error: 'Session not found' };
        }
        return { success: true };
      } catch (error) {
        console.error(`[sessions] sendMessage failed for session ${request.params.id}:`, error);
        if (error instanceof ServiceError) {
          reply.code(error.statusCode);
          return { error: error.message, code: error.code, ...(['DELIVERY_QUEUE_FULL', 'CONFLICT_CONTEXT_INVALID'].includes(error.code) ? { accepted: false } : {}) };
        }
        reply.code(500);
        return { error: error instanceof Error ? error.message : 'Failed to send message' };
      }
    }
  );

  // Runtime state is authoritative for reconnect recovery. Permission
  // resolvers remain in memory and are never inferred from Socket state.
  app.get<{ Params: { id: string } }>(
    '/sessions/:id/runtime',
    async (request, reply) => {
      const session = await prisma.session.findUnique({
        where: { id: request.params.id },
        select: { id: true, runtimeType: true },
      });
      if (!session) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      const runtimeType = session.runtimeType === RuntimeType.ACP ? RuntimeType.ACP : RuntimeType.CLI;
      return sessionService.getRuntimeState(session.id, runtimeType);
    },
  );

  app.post<{ Params: { id: string; requestId: string } }>(
    '/sessions/:id/permissions/:requestId/resolve',
    async (request, reply) => {
      const body = resolvePermissionSchema.parse(request.body);
      const session = await prisma.session.findUnique({
        where: { id: request.params.id },
        select: { id: true },
      });
      if (!session) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      try {
        await sessionService.resolveRuntimePermission(
          session.id,
          request.params.requestId,
          body.optionId,
        );
        return { success: true };
      } catch (error) {
        reply.code(error instanceof ServiceError && error.statusCode === 403 ? 403 : 409);
        return { error: error instanceof Error ? error.message : 'Permission request is no longer active', ...(error instanceof ServiceError ? { code: error.code } : {}) };
      }
    },
  );

  // 获取会话日志快照
  // `view=light` shortens long tool outputs (see output/log-view.ts); the full
  // text of such an entry comes from GET /sessions/:id/logs/entries.
  app.get<{ Params: { id: string }; Querystring: { view?: string } }>(
    '/sessions/:id/logs',
    async (request, reply) => {
      const { id } = request.params;
      const view = request.query.view === 'light' ? 'light' : 'full';
      // Live sessions come from the in-memory MsgStore; persisted snapshots are
      // terminal (no more patches), so a missing seq reads as fully synced (0).
      const result = await sessionLogReader.readLogView(prisma, id, view);
      if (!result) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      if (result.kind === 'json') {
        return reply.type('application/json; charset=utf-8').send(result.value);
      }
      return result.value;
    }
  );

  // One page of the light log view: the end of the conversation (`tail`) or
  // the page that ends just before an absolute index (`before`, `limit`),
  // aligned to a turn start, with the conversation's latest todos and token
  // usage (see output/log-window.ts).
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    '/sessions/:id/logs/window',
    async (request, reply) => {
      const query = parseLogWindowQuery(request.query ?? {});
      if ('error' in query) {
        reply.code(400);
        return { error: query.error };
      }
      const json = await sessionLogReader.readLogWindow(prisma, request.params.id, query.request);
      if (json === null) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      return reply.type('application/json; charset=utf-8').send(json);
    }
  );

  // Full text of tool outputs that the light log view shortened.
  // `entries` lists `<entryId>:<fullLength>` pairs with each ID URL-encoded, so
  // IDs may contain `,` or `:`; the length picks between entries that share an ID.
  app.get<{ Params: { id: string }; Querystring: { entries?: string } }>(
    '/sessions/:id/logs/entries',
    async (request, reply) => {
      const raw = typeof request.query.entries === 'string' ? request.query.entries : '';
      const requests = raw.split(',').filter(Boolean).map((item) => {
        const separator = item.lastIndexOf(':');
        const id = decodeEntryId(separator > 0 ? item.slice(0, separator) : item);
        const length = separator > 0 ? Number(item.slice(separator + 1)) : undefined;
        return { id, length: Number.isSafeInteger(length) && length! >= 0 ? length : undefined };
      });
      if (requests.length === 0 || requests.length > LOG_ENTRY_CONTENT_MAX_IDS || requests.some((item) => !item.id || item.id.length > 200)) {
        reply.code(400);
        return { error: `entries must list 1-${LOG_ENTRY_CONTENT_MAX_IDS} entry IDs` };
      }
      const entries = await sessionLogReader.readEntryContents(prisma, request.params.id, requests);
      if (!entries) {
        reply.code(404);
        return { error: 'Session not found' };
      }
      return { entries };
    }
  );
}
