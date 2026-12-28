import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 300;
export const MAX_FILES_PER_CLIP = 5;
export const MAX_TEXT_LENGTH = 500_000;
export const MAX_CIPHERTEXT_TEXT_LENGTH = 720_000;
export const MAX_ACTIVE_CLIPS = 500;
export const SUPPORTED_CODE_LENGTHS = [6, 8] as const;
export type CodeLength = (typeof SUPPORTED_CODE_LENGTHS)[number];
export type StorageMode = 'disk' | 'memory';
export type E2eeMode = 'none' | 'passphrase' | 'link-key';

const MAGIC = Buffer.from('DNUM', 'ascii');
const FORMAT_VERSION = 2;
const SALT_LEN = 16;
const IV_LEN = 12;
const AUTH_TAG_LEN = 16;
const HEADER_PREFIX_LEN = MAGIC.length + 1 + SALT_LEN + 4;
const SWEEP_INTERVAL_MS = 5_000;
const ZERO_CHUNK = Buffer.alloc(64 * 1024);

export class VaultCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultCapacityError';
  }
}

export interface StoredFileMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  offset: number;
  length: number;
}

interface EncryptedRecordMeta {
  id: string;
  codeHash: string;
  codeLength: CodeLength;
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  e2eeMode: E2eeMode;
  e2eeSalt: string | null;
  deleteTokenHash: string;
  textByteLength: number;
  storedBytes: number;
  files: StoredFileMeta[];
}

interface ActiveIndexEntry {
  meta: EncryptedRecordMeta;
  filePath: string | null;
  memoryBlob: Buffer | null;
  downloadTokenHash: string | null;
  downloadedFileIds: Set<string>;
}

export interface IncomingFile {
  originalName: string;
  mimeType: string;
  buffer: Buffer;
}

export interface CreatedClipResult {
  code: string;
  formattedCode: string;
  codeLength: CodeLength;
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  e2eeMode: E2eeMode;
  deleteToken: string;
  hasText: boolean;
  textByteLength: number;
  files: Array<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
  }>;
}

export interface RetrievedClipResult {
  code: string;
  formattedCode: string;
  codeLength: CodeLength;
  createdAt: number;
  expiresAt: number;
  remainingSeconds: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  burned: boolean;
  e2eeMode: E2eeMode;
  e2eeSalt: string | null;
  hasText: boolean;
  text: string;
  downloadToken: string | null;
  files: Array<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    downloaded: boolean;
  }>;
}

export interface DownloadedFileResult {
  name: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
  burned: boolean;
}

export function formatCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s-]+/g, '');
  if (!/^(?:\d{6}|\d{8})$/.test(digits)) return null;
  return digits;
}

export function normalizeCodeLength(raw: unknown, fallback: CodeLength = 6): CodeLength {
  const num = typeof raw === 'string' ? Number.parseInt(raw, 10) : Number(raw);
  if (num === 8) return 8;
  if (num === 6) return 6;
  return fallback;
}

export function normalizeE2eeMode(raw: unknown): E2eeMode {
  if (raw === 'passphrase' || raw === 'link-key') return raw;
  return 'none';
}

export function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'file');
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'attachment.bin';
  }
  return cleaned;
}

function clampTtl(raw: number, fallback: number): number {
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.round(raw)));
}

function safeTimingEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export class EncryptedVault {
  public readonly dataDir: string;
  public readonly storageMode: StorageMode;
  public readonly defaultTtlSeconds: number;
  public readonly defaultCodeLength: CodeLength;
  public readonly maxFileSizeBytes: number;
  public readonly maxVaultBytes: number;
  public readonly ephemeralKey: boolean;

  private readonly masterKey: Buffer;
  private readonly hmacKey: Buffer;
  private readonly index = new Map<string, ActiveIndexEntry>();
  private usedBytes = 0;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor() {
    const rawStorageMode = (process.env.STORAGE_MODE || 'disk').trim().toLowerCase();
    this.storageMode = rawStorageMode === 'memory' ? 'memory' : 'disk';

    const rawDir = process.env.CLIPBOARD_DATA_DIR || path.resolve(process.cwd(), 'data', 'vault');
    this.dataDir = path.resolve(rawDir);

    const parsedDefaultTtl = Number.parseInt(process.env.DEFAULT_TTL_SECONDS || '300', 10);
    this.defaultTtlSeconds = clampTtl(parsedDefaultTtl, MAX_TTL_SECONDS);

    this.defaultCodeLength = normalizeCodeLength(process.env.DEFAULT_CODE_LENGTH, 6);

    const parsedMaxMb = Number.parseFloat(process.env.MAX_FILE_SIZE_MB || '10');
    const clampedMb = Number.isFinite(parsedMaxMb) ? Math.min(50, Math.max(1, parsedMaxMb)) : 10;
    this.maxFileSizeBytes = Math.round(clampedMb * 1024 * 1024);

    const parsedVaultMb = Number.parseFloat(process.env.MAX_VAULT_MB || '128');
    const clampedVaultMb = Number.isFinite(parsedVaultMb)
      ? Math.min(2048, Math.max(16, parsedVaultMb))
      : 128;
    this.maxVaultBytes = Math.round(clampedVaultMb * 1024 * 1024);

    const envKey = (process.env.CLIPBOARD_MASTER_KEY || '').trim();
    if (envKey.length > 0) {
      if (/^[0-9a-fA-F]{64}$/.test(envKey)) {
        this.masterKey = Buffer.from(envKey, 'hex');
      } else {
        this.masterKey = crypto.createHash('sha256').update(envKey, 'utf8').digest();
      }
      this.ephemeralKey = false;
    } else {
      this.masterKey = crypto.randomBytes(32);
      this.ephemeralKey = true;
    }

    this.hmacKey = Buffer.from(
      crypto.hkdfSync('sha256', this.masterKey, Buffer.alloc(0), Buffer.from('dropnum-hmac-v1'), 32),
    );

    if (this.storageMode === 'disk') {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      this.recoverFromDisk();
    }
    this.startSweepTimer();
  }

  public isReady(): boolean {
    if (this.storageMode === 'memory') return true;
    try {
      fs.accessSync(this.dataDir, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private deriveEnvelopeKey(salt: Buffer, purpose: 'meta' | 'payload'): Buffer {
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        this.masterKey,
        salt,
        Buffer.from(`dropnum-${purpose}-v1`),
        32,
      ),
    );
  }

  private encryptEnvelope(plain: Buffer, salt: Buffer, purpose: 'meta' | 'payload'): Buffer {
    const key = this.deriveEnvelopeKey(salt, purpose);
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]);
  }

  private decryptEnvelope(envelope: Buffer, salt: Buffer, purpose: 'meta' | 'payload'): Buffer {
    if (envelope.length < IV_LEN + AUTH_TAG_LEN) {
      throw new Error('Corrupted encrypted envelope');
    }
    const key = this.deriveEnvelopeKey(salt, purpose);
    const iv = envelope.subarray(0, IV_LEN);
    const tag = envelope.subarray(IV_LEN, IV_LEN + AUTH_TAG_LEN);
    const ciphertext = envelope.subarray(IV_LEN + AUTH_TAG_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  private hashToken(token: string): string {
    return crypto.createHmac('sha256', this.hmacKey).update(token, 'utf8').digest('hex');
  }

  private resolveSafeBlobPath(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      throw new Error('Invalid record identifier');
    }
    const resolved = path.resolve(this.dataDir, `${id}.enc`);
    const prefix = this.dataDir.endsWith(path.sep) ? this.dataDir : `${this.dataDir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new Error('Invalid storage path');
    }
    return resolved;
  }

  private secureRemoveFile(filePath: string): void {
    const resolved = path.resolve(filePath);
    const prefix = this.dataDir.endsWith(path.sep) ? this.dataDir : `${this.dataDir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      return;
    }

    let fd: number | null = null;
    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile() && stat.size > 0) {
        fd = fs.openSync(resolved, 'r+');
        let remaining = stat.size;
        let position = 0;
        while (remaining > 0) {
          const toWrite = Math.min(remaining, ZERO_CHUNK.length);
          fs.writeSync(fd, ZERO_CHUNK, 0, toWrite, position);
          position += toWrite;
          remaining -= toWrite;
        }
        fs.fsyncSync(fd);
      }
    } catch {
      // File may already be missing or unreadable; proceed to unlink attempt.
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }

    try {
      fs.unlinkSync(resolved);
    } catch {
      // ignore if already removed
    }
  }

  private removeEntry(key: string, entry: ActiveIndexEntry): void {
    this.index.delete(key);
    this.usedBytes = Math.max(0, this.usedBytes - entry.meta.storedBytes);
    if (entry.memoryBlob) {
      entry.memoryBlob.fill(0);
      entry.memoryBlob = null;
    }
    if (entry.filePath) {
      this.secureRemoveFile(entry.filePath);
    }
  }

  private parseHeaderAndMeta(rawPrefixReader: (offset: number, length: number) => Buffer): EncryptedRecordMeta {
    const prefix = rawPrefixReader(0, HEADER_PREFIX_LEN);
    if (prefix.length < HEADER_PREFIX_LEN) {
      throw new Error('Truncated blob header');
    }
    const version = prefix[MAGIC.length];
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC) || (version !== 1 && version !== FORMAT_VERSION)) {
      throw new Error('Unrecognized blob format');
    }
    const salt = Buffer.from(prefix.subarray(MAGIC.length + 1, MAGIC.length + 1 + SALT_LEN));
    const metaLen = prefix.readUInt32BE(MAGIC.length + 1 + SALT_LEN);
    if (metaLen <= 0 || metaLen > 512 * 1024) {
      throw new Error('Invalid metadata length');
    }
    const metaEnvelope = rawPrefixReader(HEADER_PREFIX_LEN, metaLen);
    if (metaEnvelope.length < metaLen) {
      throw new Error('Truncated metadata envelope');
    }
    const decryptedMeta = this.decryptEnvelope(metaEnvelope, salt, 'meta');
    const parsed = JSON.parse(decryptedMeta.toString('utf8')) as Partial<EncryptedRecordMeta>;
    return {
      ...(parsed as EncryptedRecordMeta),
      codeLength: parsed.codeLength === 8 ? 8 : 6,
      e2eeMode: normalizeE2eeMode(parsed.e2eeMode),
      e2eeSalt: typeof parsed.e2eeSalt === 'string' ? parsed.e2eeSalt : null,
      storedBytes: typeof parsed.storedBytes === 'number' ? parsed.storedBytes : 0,
    };
  }

  private readMetaFromFile(filePath: string): { meta: EncryptedRecordMeta; fileSize: number } {
    const stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, 'r');
    try {
      const meta = this.parseHeaderAndMeta((offset, length) => {
        const buf = Buffer.alloc(length);
        const bytesRead = fs.readSync(fd, buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      });
      return { meta, fileSize: stat.size };
    } finally {
      fs.closeSync(fd);
    }
  }

  private readDecryptedPayload(entry: ActiveIndexEntry): { meta: EncryptedRecordMeta; payload: Buffer } {
    const raw = entry.memoryBlob ? entry.memoryBlob : entry.filePath ? fs.readFileSync(entry.filePath) : null;
    if (!raw || raw.length < HEADER_PREFIX_LEN) {
      throw new Error('Truncated encrypted record');
    }
    const version = raw[MAGIC.length];
    if (!raw.subarray(0, MAGIC.length).equals(MAGIC) || (version !== 1 && version !== FORMAT_VERSION)) {
      throw new Error('Unrecognized encrypted record');
    }
    const salt = raw.subarray(MAGIC.length + 1, MAGIC.length + 1 + SALT_LEN);
    const metaLen = raw.readUInt32BE(MAGIC.length + 1 + SALT_LEN);
    const payloadOffset = HEADER_PREFIX_LEN + metaLen;
    if (metaLen <= 0 || payloadOffset > raw.length) {
      throw new Error('Corrupted encrypted record boundaries');
    }
    const metaEnvelope = raw.subarray(HEADER_PREFIX_LEN, payloadOffset);
    const payloadEnvelope = raw.subarray(payloadOffset);
    const parsedMeta = JSON.parse(
      this.decryptEnvelope(metaEnvelope, salt, 'meta').toString('utf8'),
    ) as Partial<EncryptedRecordMeta>;
    const meta: EncryptedRecordMeta = {
      ...(parsedMeta as EncryptedRecordMeta),
      codeLength: parsedMeta.codeLength === 8 ? 8 : 6,
      e2eeMode: normalizeE2eeMode(parsedMeta.e2eeMode),
      e2eeSalt: typeof parsedMeta.e2eeSalt === 'string' ? parsedMeta.e2eeSalt : null,
      storedBytes: typeof parsedMeta.storedBytes === 'number' ? parsedMeta.storedBytes : raw.length,
    };
    const payload = this.decryptEnvelope(payloadEnvelope, salt, 'payload');
    return { meta, payload };
  }

  private recoverFromDisk(): void {
    const now = Date.now();
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.dataDir);
    } catch {
      return;
    }

    for (const fileName of entries) {
      const resolved = path.resolve(this.dataDir, fileName);
      // Clean up any orphaned .tmp files left after an abrupt container restart.
      if (fileName.endsWith('.tmp')) {
        this.secureRemoveFile(resolved);
        continue;
      }
      if (!fileName.endsWith('.enc')) continue;
      try {
        const { meta, fileSize } = this.readMetaFromFile(resolved);
        if (!meta || typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) {
          this.secureRemoveFile(resolved);
          continue;
        }
        const storedBytes = meta.storedBytes || fileSize;
        this.index.set(meta.codeHash, {
          meta: { ...meta, storedBytes },
          filePath: resolved,
          memoryBlob: null,
          downloadTokenHash: null,
          downloadedFileIds: new Set<string>(),
        });
        this.usedBytes += storedBytes;
      } catch {
        this.secureRemoveFile(resolved);
      }
    }
  }

  private startSweepTimer(): void {
    this.sweepTimer = setInterval(() => {
      this.purgeExpired();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  public stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public purgeExpired(): number {
    const now = Date.now();
    let removed = 0;
    for (const [codeHash, entry] of this.index.entries()) {
      if (entry.meta.expiresAt <= now) {
        this.removeEntry(codeHash, entry);
        removed += 1;
      }
    }
    return removed;
  }

  private generateUniqueCode(codeLength: CodeLength): { code: string; codeHash: string } {
    const min = codeLength === 8 ? 10_000_000 : 100_000;
    const max = codeLength === 8 ? 100_000_000 : 1_000_000;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const code = String(crypto.randomInt(min, max));
      const codeHash = this.hashToken(code);
      if (!this.index.has(codeHash)) {
        return { code, codeHash };
      }
    }
    throw new Error('Could not allocate a unique code right now. Please try again.');
  }

  private findEntryByCode(code: string): { key: string; entry: ActiveIndexEntry } | null {
    const targetHash = this.hashToken(code);
    const direct = this.index.get(targetHash);
    if (!direct) return null;
    if (!safeTimingEqualHex(direct.meta.codeHash, targetHash)) return null;
    if (direct.meta.expiresAt <= Date.now()) {
      this.removeEntry(targetHash, direct);
      return null;
    }
    return { key: targetHash, entry: direct };
  }

  public createClip(input: {
    text: string;
    ttlSeconds: number;
    burnAfterRead: boolean;
    codeLength?: CodeLength;
    e2eeMode?: E2eeMode;
    e2eeSalt?: string | null;
    files: IncomingFile[];
  }): CreatedClipResult {
    this.purgeExpired();

    if (this.index.size >= MAX_ACTIVE_CLIPS) {
      throw new VaultCapacityError('Temporary vault is full. Wait a moment for older drops to expire.');
    }

    const e2eeMode = normalizeE2eeMode(input.e2eeMode);
    const e2eeSalt =
      e2eeMode === 'passphrase' &&
      typeof input.e2eeSalt === 'string' &&
      /^[A-Za-z0-9_-]{16,64}$/.test(input.e2eeSalt)
        ? input.e2eeSalt
        : null;

    if (e2eeMode === 'passphrase' && !e2eeSalt) {
      throw new Error('Missing encryption salt for passphrase-protected drop.');
    }

    const text = typeof input.text === 'string' ? input.text : '';
    const trimmedTextCheck = text.trim();
    const files = Array.isArray(input.files) ? input.files : [];

    if (trimmedTextCheck.length === 0 && files.length === 0) {
      throw new Error('Enter text or attach at least one file.');
    }
    const maxAllowedText = e2eeMode === 'none' ? MAX_TEXT_LENGTH : MAX_CIPHERTEXT_TEXT_LENGTH;
    if (text.length > maxAllowedText) {
      throw new Error('Text exceeds the 500 KB limit.');
    }
    if (files.length > MAX_FILES_PER_CLIP) {
      throw new Error(`Attach at most ${MAX_FILES_PER_CLIP} files per drop.`);
    }

    let totalFileBytes = 0;
    for (const file of files) {
      totalFileBytes += file.buffer.length;
    }
    // Account for small AES-GCM overhead (28 bytes per file) when client-encrypted.
    const maxAllowedBytes =
      e2eeMode === 'none'
        ? this.maxFileSizeBytes
        : this.maxFileSizeBytes + files.length * 64 + 1024;
    if (totalFileBytes > maxAllowedBytes) {
      const limitMb = Math.round(this.maxFileSizeBytes / (1024 * 1024));
      throw new Error(`Total file size exceeds the ${limitMb} MB limit.`);
    }

    const textBuffer = Buffer.from(text, 'utf8');
    const estimatedBlobBytes = textBuffer.length + totalFileBytes + 2048;
    if (this.usedBytes + estimatedBlobBytes > this.maxVaultBytes) {
      throw new VaultCapacityError('Temporary storage quota is currently full. Please retry shortly.');
    }

    const codeLength = normalizeCodeLength(input.codeLength, this.defaultCodeLength);
    const ttlSeconds = clampTtl(input.ttlSeconds, this.defaultTtlSeconds);
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;
    const id = crypto.randomUUID();
    const { code, codeHash } = this.generateUniqueCode(codeLength);
    const deleteToken = crypto.randomBytes(24).toString('base64url');
    const deleteTokenHash = this.hashToken(deleteToken);

    const chunks: Buffer[] = [textBuffer];
    let currentOffset = textBuffer.length;

    const storedFiles: StoredFileMeta[] = files.map((file) => {
      const safeName = sanitizeFilename(file.originalName);
      const mimeType =
        typeof file.mimeType === 'string' && file.mimeType.length > 0 && file.mimeType.length < 128
          ? file.mimeType.replace(/[\r\n]/g, '')
          : 'application/octet-stream';
      const entry: StoredFileMeta = {
        id: crypto.randomUUID(),
        name: safeName,
        mimeType,
        size: file.buffer.length,
        offset: currentOffset,
        length: file.buffer.length,
      };
      chunks.push(file.buffer);
      currentOffset += file.buffer.length;
      return entry;
    });

    const payloadBuffer = Buffer.concat(chunks);
    const meta: EncryptedRecordMeta = {
      id,
      codeHash,
      codeLength,
      createdAt: now,
      expiresAt,
      ttlSeconds,
      burnAfterRead: Boolean(input.burnAfterRead),
      e2eeMode,
      e2eeSalt,
      deleteTokenHash,
      textByteLength: textBuffer.length,
      storedBytes: 0,
      files: storedFiles,
    };

    const salt = crypto.randomBytes(SALT_LEN);
    const metaEnvelope = this.encryptEnvelope(Buffer.from(JSON.stringify(meta), 'utf8'), salt, 'meta');
    const payloadEnvelope = this.encryptEnvelope(payloadBuffer, salt, 'payload');

    const header = Buffer.alloc(HEADER_PREFIX_LEN);
    MAGIC.copy(header, 0);
    header[MAGIC.length] = FORMAT_VERSION;
    salt.copy(header, MAGIC.length + 1);
    header.writeUInt32BE(metaEnvelope.length, MAGIC.length + 1 + SALT_LEN);

    const fullBlob = Buffer.concat([header, metaEnvelope, payloadEnvelope]);
    meta.storedBytes = fullBlob.length;

    if (this.storageMode === 'memory') {
      this.index.set(codeHash, {
        meta,
        filePath: null,
        memoryBlob: fullBlob,
        downloadTokenHash: null,
        downloadedFileIds: new Set<string>(),
      });
    } else {
      const filePath = this.resolveSafeBlobPath(id);
      const tempPath = `${filePath}.tmp`;
      fs.writeFileSync(tempPath, fullBlob, { mode: 0o600 });
      fs.renameSync(tempPath, filePath);
      this.index.set(codeHash, {
        meta,
        filePath,
        memoryBlob: null,
        downloadTokenHash: null,
        downloadedFileIds: new Set<string>(),
      });
    }

    this.usedBytes += meta.storedBytes;

    return {
      code,
      formattedCode: formatCode(code),
      codeLength,
      createdAt: now,
      expiresAt,
      ttlSeconds,
      burnAfterRead: meta.burnAfterRead,
      e2eeMode,
      deleteToken,
      hasText: trimmedTextCheck.length > 0,
      textByteLength: textBuffer.length,
      files: storedFiles.map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: f.size,
      })),
    };
  }

  public retrieveClip(code: string): RetrievedClipResult | null {
    const found = this.findEntryByCode(code);
    if (!found) return null;

    const { key, entry } = found;
    let decrypted;
    try {
      decrypted = this.readDecryptedPayload(entry);
    } catch {
      this.removeEntry(key, entry);
      return null;
    }

    const { meta, payload } = decrypted;
    const text = payload.subarray(0, meta.textByteLength).toString('utf8');
    const now = Date.now();
    const remainingSeconds = Math.max(0, Math.ceil((meta.expiresAt - now) / 1000));

    let downloadToken: string | null = null;
    let burned = false;

    if (meta.burnAfterRead && meta.files.length === 0) {
      this.removeEntry(key, entry);
      burned = true;
    } else if (meta.files.length > 0) {
      downloadToken = crypto.randomBytes(24).toString('base64url');
      entry.downloadTokenHash = this.hashToken(downloadToken);
    }

    return {
      code,
      formattedCode: formatCode(code),
      codeLength: meta.codeLength,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      remainingSeconds: burned ? 0 : remainingSeconds,
      ttlSeconds: meta.ttlSeconds,
      burnAfterRead: meta.burnAfterRead,
      burned,
      e2eeMode: meta.e2eeMode,
      e2eeSalt: meta.e2eeSalt,
      hasText: text.length > 0,
      text,
      downloadToken,
      files: meta.files.map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: f.size,
        downloaded: entry.downloadedFileIds.has(f.id),
      })),
    };
  }

  public downloadFile(params: {
    code: string;
    fileId: string;
    downloadToken?: string;
  }): DownloadedFileResult | null {
    const found = this.findEntryByCode(params.code);
    if (!found) return null;

    const { key, entry } = found;
    if (entry.meta.burnAfterRead) {
      if (!entry.downloadTokenHash || !params.downloadToken) {
        return null;
      }
      const presentedHash = this.hashToken(params.downloadToken);
      if (!safeTimingEqualHex(entry.downloadTokenHash, presentedHash)) {
        return null;
      }
      if (entry.downloadedFileIds.has(params.fileId)) {
        return null;
      }
    }

    let decrypted;
    try {
      decrypted = this.readDecryptedPayload(entry);
    } catch {
      this.removeEntry(key, entry);
      return null;
    }

    const fileMeta = decrypted.meta.files.find((f) => f.id === params.fileId);
    if (!fileMeta) return null;

    const buffer = Buffer.from(decrypted.payload.subarray(fileMeta.offset, fileMeta.offset + fileMeta.length));
    entry.downloadedFileIds.add(fileMeta.id);

    let burned = false;
    if (entry.meta.burnAfterRead && entry.downloadedFileIds.size >= decrypted.meta.files.length) {
      this.removeEntry(key, entry);
      burned = true;
    }

    return {
      name: fileMeta.name,
      mimeType: fileMeta.mimeType,
      size: fileMeta.size,
      buffer,
      burned,
    };
  }

  public deleteClip(code: string, deleteToken: string): boolean {
    if (!deleteToken) return false;
    const found = this.findEntryByCode(code);
    if (!found) return false;

    const { key, entry } = found;
    const presentedHash = this.hashToken(deleteToken);
    if (!safeTimingEqualHex(entry.meta.deleteTokenHash, presentedHash)) {
      return false;
    }

    this.removeEntry(key, entry);
    return true;
  }

  public burnAfterRetrieve(code: string, downloadToken: string): boolean {
    if (!downloadToken) return false;
    const found = this.findEntryByCode(code);
    if (!found) return false;

    const { key, entry } = found;
    if (!entry.downloadTokenHash) return false;
    const presentedHash = this.hashToken(downloadToken);
    if (!safeTimingEqualHex(entry.downloadTokenHash, presentedHash)) {
      return false;
    }

    this.removeEntry(key, entry);
    return true;
  }

  public isClipActive(code: string, deleteToken: string): boolean {
    if (!deleteToken) return false;
    const found = this.findEntryByCode(code);
    if (!found) return false;

    const presentedHash = this.hashToken(deleteToken);
    return safeTimingEqualHex(found.entry.meta.deleteTokenHash, presentedHash);
  }
}
