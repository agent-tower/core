import Fastify, { type FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionRoutes } from '../sessions.js';
import {
  AgentVisualizationError,
  AgentVisualizationService,
} from '../../services/agent-visualization.service.js';
import {
  AgentArtifactError,
  AgentArtifactService,
} from '../../services/agent-artifact.service.js';

function artifactFixture(storagePath: string, originalName: string, mimeType: string, body: string) {
  return {
    id: 'artifact-1',
    sourcePath: `output/${originalName}`,
    originalName,
    mimeType,
    sizeBytes: Buffer.byteLength(body),
    storagePath,
    hash: mimeType === 'image/png' ? 'hash-png' : 'hash',
  };
}

describe('session visualization route', () => {
  let app: FastifyInstance;
  let readSpy: ReturnType<typeof vi.spyOn>;
  let downloadSpy: ReturnType<typeof vi.spyOn>;
  let tempDir: string;

  beforeEach(async () => {
    readSpy = vi.spyOn(AgentVisualizationService.prototype, 'read');
    downloadSpy = vi.spyOn(AgentArtifactService.prototype, 'findOrPublish');
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-tower-artifact-route-'));
    app = Fastify();
    await app.register(sessionRoutes, { prefix: '/api' });
  });

  afterEach(async () => {
    readSpy.mockRestore();
    downloadSpy.mockRestore();
    await app.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('serves the wrapped document with a sandboxed no-store policy', async () => {
    readSpy.mockResolvedValue('<!doctype html><p>Visualization</p>');

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/visualizations/result.html',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain('sandbox allow-scripts');
    expect(response.body).toContain('Visualization');
    expect(readSpy).toHaveBeenCalledWith('session-1', 'result.html');
  });

  it('maps visualization service errors to structured HTTP errors', async () => {
    readSpy.mockRejectedValue(new AgentVisualizationError(
      'VISUALIZATION_NOT_FOUND',
      404,
      'Visualization not found',
    ));

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/visualizations/missing.html',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: 'Visualization not found',
      code: 'VISUALIZATION_NOT_FOUND',
    });
  });

  it('serves a published artifact as a verified browser download', async () => {
    const storagePath = path.join(tempDir, 'report.pdf');
    await fs.writeFile(storagePath, 'pdf bytes');
    downloadSpy.mockResolvedValue({
      id: 'artifact-1',
      sourcePath: 'output/report.pdf',
      originalName: '报告.pdf',
      mimeType: 'application/pdf',
      sizeBytes: Buffer.byteLength('pdf bytes'),
      storagePath,
      hash: 'hash',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/download?path=output%2Freport.pdf',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/pdf');
    expect(response.headers['content-length']).toBe(String(Buffer.byteLength('pdf bytes')));
    expect(response.headers['content-disposition']).toContain('attachment;');
    expect(response.headers['content-disposition']).toContain("filename*=UTF-8''");
    expect(response.body).toBe('pdf bytes');
    expect(downloadSpy).toHaveBeenCalledWith('session-1', 'output/report.pdf', { messageId: undefined, verify: 'hash' });
  });

  it('downloads the version a message showed when the message is named', async () => {
    const storagePath = path.join(tempDir, 'chart.png');
    await fs.writeFile(storagePath, 'png bytes');
    downloadSpy.mockResolvedValue(artifactFixture(storagePath, 'chart.png', 'image/png', 'png bytes'));

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/download?path=output%2Fchart.png&message=entry-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toContain('attachment;');
    expect(downloadSpy).toHaveBeenCalledWith('session-1', 'output/chart.png', { messageId: 'entry-1', verify: 'hash' });
  });

  it('shows a message image inline with immutable caching', async () => {
    const storagePath = path.join(tempDir, 'chart.png');
    await fs.writeFile(storagePath, 'png bytes');
    downloadSpy.mockResolvedValue(artifactFixture(storagePath, '图表.png', 'image/png', 'png bytes'));

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/view?path=output%2Fchart.png&message=entry-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
    expect(response.headers['content-disposition']).toContain('inline;');
    expect(response.headers['content-disposition']).toContain("filename*=UTF-8''");
    expect(response.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(response.headers.etag).toBe('"hash-png"');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBeUndefined();
    expect(response.body).toBe('png bytes');
    expect(downloadSpy).toHaveBeenCalledWith('session-1', 'output/chart.png', { messageId: 'entry-1', verify: 'size' });
  });

  it('revalidates images shown without a message and answers 304 for a matching ETag', async () => {
    const storagePath = path.join(tempDir, 'chart.png');
    await fs.writeFile(storagePath, 'png bytes');
    downloadSpy.mockResolvedValue(artifactFixture(storagePath, 'chart.png', 'image/png', 'png bytes'));

    const first = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/view?path=output%2Fchart.png',
    });
    const second = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/view?path=output%2Fchart.png',
      headers: { 'if-none-match': 'W/"other", "hash-png"' },
    });

    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
  });

  it('sandboxes SVG images so they cannot run scripts when opened directly', async () => {
    const storagePath = path.join(tempDir, 'diagram.svg');
    await fs.writeFile(storagePath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    downloadSpy.mockResolvedValue(artifactFixture(storagePath, 'diagram.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>'));

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/view?path=diagram.svg&message=entry-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/svg+xml');
    expect(response.headers['content-security-policy']).toContain('sandbox');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('refuses to show files that are not images or names that are not message ids', async () => {
    const notImage = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/view?path=output%2Freport.html',
    });
    const badMessage = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/view?path=chart.png&message=a%2Fb',
    });

    expect(notImage.statusCode).toBe(415);
    expect(notImage.json()).toMatchObject({ code: 'ARTIFACT_NOT_IMAGE' });
    expect(badMessage.statusCode).toBe(400);
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('maps artifact service failures to structured HTTP errors', async () => {
    downloadSpy.mockRejectedValue(new AgentArtifactError(
      'INVALID_ARTIFACT_PATH',
      400,
      'Invalid artifact path',
    ));

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session-1/artifacts/download?path=..%2Fsecret.txt',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'Invalid artifact path',
      code: 'INVALID_ARTIFACT_PATH',
    });
  });
});
