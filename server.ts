import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import {
  EncryptedVault,
  MAX_FILES_PER_CLIP,
  MAX_TEXT_LENGTH,
  MAX_TTL_SECONDS,
  MIN_TTL_SECONDS,
  normalizeCode,
} from './server/vault.ts';

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const isProduction = process.env.NODE_ENV === 'production';

const vault = new EncryptedVault();

if (vault.ephemeralKey) {
  console.log(
    '[Copy Kosh] Using ephemeral in-memory encryption key. Set CLIPBOARD_MASTER_KEY in production to preserve active drops across restarts.',
  );
}

// In-memory sliding window rate limiter keyed by client IP and action bucket.
interface RateWindow {
  timestamps: number[];
}

function createRateLimiter(options: { maxRequests: number; windowMs: number; message: string }) {
  const buckets = new Map<string, RateWindow>();
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [ip, win] of buckets.entries()) {
      const kept = win.timestamps.filter((t) => t > cutoff);
      if (kept.length === 0) {
        buckets.delete(ip);
      } else {
        win.timestamps = kept;
      }
    }
  }, 60_000);
  cleanup.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const win = buckets.get(ip) || { timestamps: [] };
    win.timestamps = win.timestamps.filter((t) => t > cutoff);

    if (win.timestamps.length >= options.maxRequests) {
      res.status(429).json({ error: options.message });
      return;
    }

    win.timestamps.push(now);
    buckets.set(ip, win);
    next();
  };
}

const createLimiter = createRateLimiter({
  maxRequests: 30,
  windowMs: 60_000,
  message: 'Too many clipboard drops created. Please wait a minute and try again.',
});

const retrieveLimiter = createRateLimiter({
  maxRequests: 25,
  windowMs: 60_000,
  message: 'Too many lookup attempts. Please wait a minute and try again.',
});

// Keep uploaded files strictly in memory until encrypted into the vault (no plaintext temp files on disk).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: vault.maxFileSizeBytes,
    files: MAX_FILES_PER_CLIP,
    fieldSize: MAX_TEXT_LENGTH * 2,
    fields: 10,
  },
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers (omitting X-Frame-Options so iframe preview embeds cleanly).
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    minTtl: MIN_TTL_SECONDS,
    maxTtl: MAX_TTL_SECONDS,
    defaultTtl: vault.defaultTtlSeconds,
    maxFileSizeMb: Math.round(vault.maxFileSizeBytes / (1024 * 1024)),
    maxFiles: MAX_FILES_PER_CLIP,
    maxTextLength: MAX_TEXT_LENGTH,
  });
});

app.post(
  '/api/clips',
  createLimiter,
  (req: Request, res: Response, next: NextFunction) => {
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
      upload.array('files', MAX_FILES_PER_CLIP)(req, res, (err: unknown) => {
        if (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'LIMIT_FILE_SIZE') {
            const limitMb = Math.round(vault.maxFileSizeBytes / (1024 * 1024));
            res.status(413).json({ error: `Each file must be ${limitMb} MB or smaller.` });
            return;
          }
          if (code === 'LIMIT_FILE_COUNT') {
            res.status(400).json({ error: `You can attach up to ${MAX_FILES_PER_CLIP} files per drop.` });
            return;
          }
          res.status(400).json({ error: 'Unable to process uploaded files.' });
          return;
        }
        next();
      });
      return;
    }
    next();
  },
  (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const text = typeof body.text === 'string' ? body.text : '';
      const rawTtl = typeof body.ttlSeconds === 'string' ? Number.parseInt(body.ttlSeconds, 10) : Number(body.ttlSeconds);
      const ttlSeconds = Number.isFinite(rawTtl) ? rawTtl : vault.defaultTtlSeconds;
      const burnAfterRead = body.burnAfterRead === true || body.burnAfterRead === 'true' || body.burnAfterRead === '1';

      const uploadedFiles = Array.isArray(req.files) ? req.files : [];
      const files = uploadedFiles.map((file) => ({
        originalName: file.originalname,
        mimeType: file.mimetype,
        buffer: file.buffer,
      }));

      const created = vault.createClip({
        text,
        ttlSeconds,
        burnAfterRead,
        files,
      });

      res.status(201).json(created);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save encrypted drop.';
      res.status(400).json({ error: message });
    }
  },
);

app.post('/api/clips/retrieve', retrieveLimiter, (req: Request, res: Response) => {
  const code = normalizeCode((req.body as { code?: unknown } | undefined)?.code);
  if (!code) {
    res.status(400).json({ error: 'Enter a valid 6-digit code.' });
    return;
  }

  const clip = vault.retrieveClip(code);
  if (!clip) {
    res.status(404).json({ error: 'No active drop found for that code. It may have expired or already been wiped.' });
    return;
  }

  res.json(clip);
});

app.post('/api/clips/download', retrieveLimiter, (req: Request, res: Response) => {
  const body = (req.body || {}) as { code?: unknown; fileId?: unknown; downloadToken?: unknown };
  const code = normalizeCode(body.code);
  const fileId = typeof body.fileId === 'string' ? body.fileId.trim() : '';
  const downloadToken = typeof body.downloadToken === 'string' ? body.downloadToken.trim() : undefined;

  if (!code || !/^[0-9a-f-]{36}$/i.test(fileId)) {
    res.status(400).json({ error: 'Invalid download request.' });
    return;
  }

  const result = vault.downloadFile({ code, fileId, downloadToken });
  if (!result) {
    res.status(404).json({ error: 'File is no longer available or has already expired.' });
    return;
  }

  const encodedFilename = encodeURIComponent(result.name);
  const asciiFallback = result.name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_');

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(result.buffer.length));
  res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedFilename}`);
  res.setHeader('X-Burned', result.burned ? 'true' : 'false');
  res.setHeader('X-Original-Mime', result.mimeType);
  res.status(200).send(result.buffer);
});

app.delete('/api/clips/:code', (req: Request, res: Response) => {
  const code = normalizeCode(req.params.code);
  const deleteToken = String(req.headers['x-delete-token'] || '').trim();
  if (!code || !deleteToken) {
    res.status(400).json({ error: 'Missing code or delete authorization.' });
    return;
  }

  const removed = vault.deleteClip(code, deleteToken);
  if (!removed) {
    res.status(404).json({ error: 'Drop not found or already deleted.' });
    return;
  }

  res.json({ deleted: true });
});

app.post('/api/clips/burn', (req: Request, res: Response) => {
  const body = (req.body || {}) as { code?: unknown; downloadToken?: unknown };
  const code = normalizeCode(body.code);
  const downloadToken = typeof body.downloadToken === 'string' ? body.downloadToken.trim() : '';
  if (!code || !downloadToken) {
    res.status(400).json({ error: 'Missing code or authorization token.' });
    return;
  }

  const removed = vault.burnAfterRetrieve(code, downloadToken);
  if (!removed) {
    res.status(404).json({ error: 'Drop not found or already wiped.' });
    return;
  }

  res.json({ burned: true });
});

// JSON error fallback for API routes.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Endpoint not found.' });
});

async function startServer(): Promise<void> {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { index: false }));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Copy Kosh] Server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = () => {
    vault.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('[Copy Kosh] Failed to start server:', err);
  process.exit(1);
});
