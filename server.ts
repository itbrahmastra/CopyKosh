import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import multer from 'multer';
import path from 'node:path';
import {
  EncryptedVault,
  MAX_CIPHERTEXT_TEXT_LENGTH,
  MAX_FILES_PER_CLIP,
  MAX_TEXT_LENGTH,
  MAX_TTL_SECONDS,
  MIN_TTL_SECONDS,
  SUPPORTED_CODE_LENGTHS,
  VaultCapacityError,
  normalizeCode,
  normalizeCodeLength,
  normalizeE2eeMode,
} from './server/vault.ts';

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const isProduction = process.env.NODE_ENV === 'production';
const TRUST_CLOUDFLARE_HEADERS = (process.env.TRUST_CLOUDFLARE_HEADERS || 'false').toLowerCase() === 'true';

function sanitizePublicUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const PUBLIC_URL = sanitizePublicUrl(process.env.PUBLIC_URL);

const vault = new EncryptedVault();

if (vault.ephemeralKey) {
  console.log(
    '[Copy Kosh] Using ephemeral in-memory encryption key. Set CLIPBOARD_MASTER_KEY in production to preserve active drops across restarts.',
  );
}

function getClientIp(req: Request): string {
  if (TRUST_CLOUDFLARE_HEADERS) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim().length > 0 && cfIp.trim().length <= 64) {
      return cfIp.trim();
    }
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

// In-memory sliding window rate limiter keyed by client IP.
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
    const ip = getClientIp(req);
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const win = buckets.get(ip) || { timestamps: [] };
    win.timestamps = win.timestamps.filter((t) => t > cutoff);

    if (win.timestamps.length >= options.maxRequests) {
      res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      res.status(429).json({ error: options.message });
      return;
    }

    win.timestamps.push(now);
    buckets.set(ip, win);
    next();
  };
}

// Exponential backoff lockout for consecutive failed lookup attempts.
interface FailureState {
  count: number;
  lockedUntil: number;
  lastAttempt: number;
}

const FAILURE_THRESHOLD = 5;
const BASE_LOCKOUT_MS = 5_000;
const MAX_LOCKOUT_MS = 15 * 60_000;
const FAILURE_EXPIRY_MS = 30 * 60_000;
const failedLookups = new Map<string, FailureState>();

const failureCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, state] of failedLookups.entries()) {
    if (now - state.lastAttempt > FAILURE_EXPIRY_MS && state.lockedUntil <= now) {
      failedLookups.delete(ip);
    }
  }
}, 60_000);
failureCleanup.unref();

function checkLookupLockout(req: Request, res: Response, next: NextFunction): void {
  const ip = getClientIp(req);
  const state = failedLookups.get(ip);
  const now = Date.now();
  if (state && state.lockedUntil > now) {
    const waitSeconds = Math.ceil((state.lockedUntil - now) / 1000);
    res.setHeader('Retry-After', String(waitSeconds));
    res.status(429).json({
      error: `Too many failed code attempts. Try again in ${waitSeconds}s.`,
    });
    return;
  }
  next();
}

function recordLookupFailure(req: Request): void {
  const ip = getClientIp(req);
  const now = Date.now();
  const prev = failedLookups.get(ip);
  const count = (prev && now - prev.lastAttempt < FAILURE_EXPIRY_MS ? prev.count : 0) + 1;
  let lockedUntil = 0;
  if (count >= FAILURE_THRESHOLD) {
    const exponent = Math.min(10, count - FAILURE_THRESHOLD);
    const duration = Math.min(MAX_LOCKOUT_MS, BASE_LOCKOUT_MS * Math.pow(2, exponent));
    lockedUntil = now + duration;
  }
  failedLookups.set(ip, { count, lockedUntil, lastAttempt: now });
}

function recordLookupSuccess(req: Request): void {
  failedLookups.delete(getClientIp(req));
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

const statusLimiter = createRateLimiter({
  maxRequests: 30,
  windowMs: 60_000,
  message: 'Too many status checks. Please wait a moment.',
});

// Keep uploaded files strictly in memory until encrypted into the vault (no plaintext temp files on disk).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: vault.maxFileSizeBytes + 1024,
    files: MAX_FILES_PER_CLIP,
    fieldSize: MAX_CIPHERTEXT_TEXT_LENGTH * 2,
    fields: 16,
  },
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers. Strict CSP and frame-ancestors apply in production;
// dev preview allows iframe embedding inside AI Studio.
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (isProduction) {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    );
  }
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
    maxVaultMb: Math.round(vault.maxVaultBytes / (1024 * 1024)),
    maxFiles: MAX_FILES_PER_CLIP,
    maxTextLength: MAX_TEXT_LENGTH,
    storageMode: vault.storageMode,
    codeLengthOptions: SUPPORTED_CODE_LENGTHS,
    defaultCodeLength: vault.defaultCodeLength,
    publicUrl: PUBLIC_URL,
  });
});

app.get('/api/ready', (_req: Request, res: Response) => {
  const ready = vault.isReady();
  res.status(ready ? 200 : 503).json({ ready });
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
      const rawTtl =
        typeof body.ttlSeconds === 'string'
          ? Number.parseInt(body.ttlSeconds, 10)
          : Number(body.ttlSeconds);
      const ttlSeconds = Number.isFinite(rawTtl) ? rawTtl : vault.defaultTtlSeconds;
      const burnAfterRead =
        body.burnAfterRead === true || body.burnAfterRead === 'true' || body.burnAfterRead === '1';
      const codeLength = normalizeCodeLength(body.codeLength, vault.defaultCodeLength);
      const e2eeMode = normalizeE2eeMode(body.e2eeMode);
      const e2eeSalt = typeof body.e2eeSalt === 'string' ? body.e2eeSalt.trim() : null;

      let originalMimes: string[] = [];
      if (typeof body.originalFileMimes === 'string') {
        try {
          const parsed = JSON.parse(body.originalFileMimes);
          if (Array.isArray(parsed)) {
            originalMimes = parsed.map((m) => (typeof m === 'string' ? m : 'application/octet-stream'));
          }
        } catch {
          originalMimes = [];
        }
      }

      const uploadedFiles = Array.isArray(req.files) ? req.files : [];
      const files = uploadedFiles.map((file, idx) => ({
        originalName: file.originalname,
        mimeType: originalMimes[idx] || file.mimetype,
        buffer: file.buffer,
      }));

      const created = vault.createClip({
        text,
        ttlSeconds,
        burnAfterRead,
        codeLength,
        e2eeMode,
        e2eeSalt,
        files,
      });

      res.status(201).json(created);
    } catch (error) {
      if (error instanceof VaultCapacityError) {
        res.status(507).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Unable to save encrypted drop.';
      res.status(400).json({ error: message });
    }
  },
);

app.post('/api/clips/retrieve', checkLookupLockout, retrieveLimiter, (req: Request, res: Response) => {
  const code = normalizeCode((req.body as { code?: unknown } | undefined)?.code);
  if (!code) {
    res.status(400).json({ error: 'Enter a valid 6-digit or 8-digit code.' });
    return;
  }

  const clip = vault.retrieveClip(code);
  if (!clip) {
    recordLookupFailure(req);
    res.status(404).json({
      error: 'No active drop found for that code. It may have expired or already been wiped.',
    });
    return;
  }

  recordLookupSuccess(req);
  res.json(clip);
});

app.post('/api/clips/download', checkLookupLockout, retrieveLimiter, (req: Request, res: Response) => {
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
    recordLookupFailure(req);
    res.status(404).json({ error: 'File is no longer available or has already expired.' });
    return;
  }

  recordLookupSuccess(req);
  const encodedFilename = encodeURIComponent(result.name);
  const asciiFallback = result.name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_');

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(result.buffer.length));
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedFilename}`,
  );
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

app.post('/api/clips/status', statusLimiter, (req: Request, res: Response) => {
  const rawItems = (req.body as { items?: unknown } | undefined)?.items;
  if (!Array.isArray(rawItems)) {
    res.status(400).json({ error: 'Invalid status request.' });
    return;
  }

  const activeCodes: string[] = [];
  for (const item of rawItems.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const code = normalizeCode((item as { code?: unknown }).code);
    const deleteToken =
      typeof (item as { deleteToken?: unknown }).deleteToken === 'string'
        ? (item as { deleteToken: string }).deleteToken.trim()
        : '';
    if (code && deleteToken && vault.isClipActive(code, deleteToken)) {
      activeCodes.push(code);
    }
  }

  res.json({ activeCodes });
});

// JSON error fallback for API routes.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Endpoint not found.' });
});

// Express error handler: always return structured JSON for /api errors (never HTML stack traces).
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (req.path.startsWith('/api')) {
    const typedErr = err as { status?: number; statusCode?: number; type?: string; message?: string };
    if (typedErr?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    if (typedErr?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request payload is too large.' });
      return;
    }
    const status = typedErr?.status || typedErr?.statusCode || 500;
    const message =
      status >= 500
        ? 'Internal server error. Please try again.'
        : typedErr?.message || 'Unable to process request.';
    res.status(status).json({ error: message });
    return;
  }
  next(err);
});

async function startServer(): Promise<void> {
  const httpServer = http.createServer(app);

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
      },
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

  // Protect against slowloris and stalled upload connections.
  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 35_000;

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[Copy Kosh] Server listening on http://0.0.0.0:${PORT} (storage: ${vault.storageMode})`,
    );
  });

  const shutdown = () => {
    vault.stop();
    httpServer.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('[Copy Kosh] Failed to start server:', err);
  process.exit(1);
});
