import fs from 'node:fs';
import cors from 'cors';
import express, { type Request, type Response } from 'express';
import next from 'next';
import { ensureConfigExists, loadConfig, saveConfigFromYaml, saveConfigObject } from './server/config';
import { listHuggingFaceRepoGgufFiles, searchHuggingFaceGgufRepos } from './server/hfSearch';
import { DownloadCancelledError, llamaManager } from './server/llamaManager';
import { scanOllamaModels } from './server/ollamaScanner';
import { createOpenAIRouter, isCloudAvailable } from './server/router';
import { buildTelemetryPayload } from './server/telemetry';
import {
  executeOpenTool,
  getToolsRegistryPayload,
  resolveSafeScreenshotPath,
} from './server/tools';
import { synthesizeSpeechWithGemini, transcribeAudioWithGemini } from './server/voice';

const dev = process.env.NODE_ENV !== 'production';
const port = Number(process.env.PORT || 3000);

async function bootstrap(): Promise<void> {
  ensureConfigExists();
  loadConfig();
  llamaManager.refreshDetection();
  scanOllamaModels(llamaManager.runtimeMode);

  const nextApp = next({ dev });
  const handle = nextApp.getRequestHandler();
  await nextApp.prepare();

  const app = express();
  app.set('trust proxy', 1);
  app.use(cors());
  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      runtimeMode: llamaManager.runtimeMode,
      cloudAvailable: isCloudAvailable(),
    });
  });

  app.get('/api/config', (_req: Request, res: Response) => {
    try {
      const { config, yamlText } = loadConfig();
      res.json({ config, yaml: yamlText });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load omnirun.yaml',
      });
    }
  });

  app.put('/api/config', (req: Request, res: Response) => {
    try {
      const body = req.body as { yaml?: unknown; config?: unknown };
      const result =
        typeof body?.yaml === 'string'
          ? saveConfigFromYaml(body.yaml)
          : saveConfigObject(body?.config ?? body);
      res.json({ config: result.config, yaml: result.yamlText });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid omnirun.yaml configuration',
      });
    }
  });

  app.get('/api/telemetry', async (_req: Request, res: Response) => {
    try {
      const payload = await buildTelemetryPayload(isCloudAvailable());
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to collect telemetry',
      });
    }
  });

  app.get('/api/logs', (req: Request, res: Response) => {
    const modelId = typeof req.query.modelId === 'string' ? req.query.modelId : undefined;
    res.json({
      runtimeMode: llamaManager.runtimeMode,
      logs: llamaManager.getLogs(modelId),
    });
  });

  app.delete('/api/logs', (_req: Request, res: Response) => {
    llamaManager.clearLogs();
    res.json({ status: 'cleared' });
  });

  app.get('/api/hf/search', async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    try {
      const repos = await searchHuggingFaceGgufRepos(q);
      res.json({ repos });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Hugging Face search failed.',
      });
    }
  });

  app.get('/api/hf/files', async (req: Request, res: Response) => {
    const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
    if (!repo) {
      res.status(400).json({ error: 'Query parameter "repo" is required.' });
      return;
    }
    try {
      const files = await listHuggingFaceRepoGgufFiles(repo);
      res.json({ repo, files });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to list repository GGUF files.',
      });
    }
  });

  app.post('/api/models/rescan', (_req: Request, res: Response) => {
    const models = scanOllamaModels(llamaManager.runtimeMode);
    res.json({
      runtimeMode: llamaManager.runtimeMode,
      count: models.length,
      ollamaModels: llamaManager.getOllamaModelsState(),
    });
  });

  app.post('/api/models/:id/download', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    if (llamaManager.runtimeMode !== 'local') {
      res.status(400).json({
        error: 'Downloads are disabled in Cloud Sandbox mode. Run OmniRun locally with llama-server.',
      });
      return;
    }
    const model = loadConfig().config.models.find((m) => m.id === modelId);
    if (!model) {
      res.status(404).json({ error: `Configured HF model "${modelId}" not found.` });
      return;
    }
    try {
      const localPath = await llamaManager.downloadHuggingFaceModel(model);
      res.json({ status: 'downloaded', modelId, localPath });
    } catch (err) {
      if (err instanceof DownloadCancelledError) {
        res.json({ status: 'cancelled', modelId });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to download model.',
      });
    }
  });

  app.post('/api/models/:id/download/cancel', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    const cancelled = llamaManager.cancelDownload(modelId);
    res.json({ status: cancelled ? 'cancelled' : 'not_downloading', modelId });
  });

  app.delete('/api/models/:id/cache', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    try {
      const result = llamaManager.deleteCachedModel(modelId);
      res.json({ status: 'deleted', modelId, ...result });
    } catch (err) {
      res.status(409).json({
        error: err instanceof Error ? err.message : 'Failed to delete cached model files.',
      });
    }
  });

  app.post('/api/models/:id/load', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    try {
      const proc = await llamaManager.loadModel(modelId);
      res.json({ status: 'loaded', process: proc });
    } catch (err) {
      if (err instanceof DownloadCancelledError) {
        res.json({ status: 'cancelled', modelId });
        return;
      }
      res.status(llamaManager.runtimeMode === 'local' ? 500 : 400).json({
        error: err instanceof Error ? err.message : 'Failed to load model.',
      });
    }
  });

  app.post('/api/models/:id/unload', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    const stopped = await llamaManager.unloadModel(modelId);
    res.json({ status: stopped ? 'unloaded' : 'not_running', modelId });
  });

  app.post('/api/voice/transcribe', async (req: Request, res: Response) => {
    try {
      const body = req.body as { audioBase64?: unknown; mimeType?: unknown };
      if (typeof body?.audioBase64 !== 'string' || typeof body?.mimeType !== 'string') {
        res.status(400).json({ error: 'audioBase64 and mimeType strings are required.' });
        return;
      }
      const result = await transcribeAudioWithGemini({
        audioBase64: body.audioBase64,
        mimeType: body.mimeType,
      });
      res.json(result);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: number }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Audio transcription failed.',
      });
    }
  });

  app.post('/api/voice/tts', async (req: Request, res: Response) => {
    try {
      const body = req.body as { text?: unknown; voice?: unknown };
      if (typeof body?.text !== 'string' || !body.text.trim()) {
        res.status(400).json({ error: 'text string is required.' });
        return;
      }
      const result = await synthesizeSpeechWithGemini({
        text: body.text,
        voice: typeof body.voice === 'string' ? body.voice : undefined,
      });
      res.json(result);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: number }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Speech synthesis failed.',
      });
    }
  });

  app.get('/api/tools', (_req: Request, res: Response) => {
    try {
      res.json(getToolsRegistryPayload());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to inspect tools registry.',
      });
    }
  });

  app.post('/api/tools/execute', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        toolId?: unknown;
        args?: unknown;
        approved?: unknown;
      };
      const toolId = typeof body?.toolId === 'string' ? body.toolId.trim() : '';
      if (!toolId) {
        res.status(400).json({ error: 'toolId string is required.' });
        return;
      }
      if (body?.approved !== true) {
        res.status(403).json({
          error: 'Explicit confirmation (approved: true) is required before executing any tool.',
        });
        return;
      }
      const args =
        body.args && typeof body.args === 'object' && !Array.isArray(body.args)
          ? (body.args as Record<string, unknown>)
          : {};
      const result = await executeOpenTool({ toolId, args, approved: true });
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Tool execution error.',
      });
    }
  });

  app.get('/api/tools/screenshots/:filename', (req: Request, res: Response) => {
    const rawName = Array.isArray(req.params.filename)
      ? req.params.filename[0]
      : req.params.filename;
    const resolved = resolveSafeScreenshotPath(rawName || '');
    if (!resolved || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Screenshot not found.' });
      return;
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(resolved);
  });

  app.use('/v1', createOpenAIRouter());

  app.all(/.*/, (req: Request, res: Response) => {
    return handle(req, res);
  });

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(
      `[OmniRun] Listening on http://0.0.0.0:${port} (mode=${llamaManager.runtimeMode}, cloud=${isCloudAvailable()})`
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[OmniRun] Received ${signal}, stopping child llama-server processes...`);
    await llamaManager.shutdownAll();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 4000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[OmniRun] Fatal startup error:', err);
  process.exit(1);
});
