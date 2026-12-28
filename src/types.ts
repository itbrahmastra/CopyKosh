import type { EncryptionMode } from './crypto';

export type CodeLength = 6 | 8;

export interface ClipFileSummary {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  downloaded?: boolean;
}

export interface CreatedClip {
  code: string;
  formattedCode: string;
  codeLength: CodeLength;
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  e2eeMode: EncryptionMode;
  linkKey?: string | null;
  deleteToken: string;
  hasText: boolean;
  textByteLength: number;
  files: ClipFileSummary[];
}

export interface RetrievedClip {
  code: string;
  formattedCode: string;
  codeLength: CodeLength;
  createdAt: number;
  expiresAt: number;
  remainingSeconds: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  burned: boolean;
  e2eeMode: EncryptionMode;
  e2eeSalt: string | null;
  hasText: boolean;
  text: string;
  downloadToken: string | null;
  files: ClipFileSummary[];
}

export interface ServerConfig {
  minTtl: number;
  maxTtl: number;
  defaultTtl: number;
  minRoomTtl: number;
  maxRoomTtl: number;
  defaultRoomTtl: number;
  maxRoomFileMb: number;
  maxFileSizeMb: number;
  maxVaultMb: number;
  maxFiles: number;
  maxTextLength: number;
  storageMode: 'disk' | 'memory';
  defaultCodeLength: CodeLength;
  publicUrl: string | null;
  requiresAccessToken: boolean;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatCode(digits: string): string {
  const clean = digits.replace(/\D/g, '').slice(0, 8);
  if (clean.length === 8) return `${clean.slice(0, 4)} ${clean.slice(4)}`;
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)} ${clean.slice(3, 6)}`;
}

export function shortFileLabel(mimeType: string, name: string): string {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (ext && ext.length <= 6) return ext.toUpperCase();
  if (mimeType.includes('/')) {
    return mimeType.split('/')[1].split(';')[0].slice(0, 6).toUpperCase();
  }
  return 'FILE';
}

export async function parseJsonResponse<T = Record<string, unknown>>(
  response: Response,
  fallbackError: string,
): Promise<{ ok: boolean; status: number; data: T | null; error: string | null }> {
  const rawText = await response.text();
  if (!rawText) {
    return {
      ok: response.ok,
      status: response.status,
      data: null,
      error: response.ok ? null : `${fallbackError} (HTTP ${response.status})`,
    };
  }

  try {
    const parsed = JSON.parse(rawText) as T & { error?: unknown };
    const errMsg =
      !response.ok && parsed && typeof parsed === 'object' && typeof parsed.error === 'string'
        ? parsed.error
        : !response.ok
          ? `${fallbackError} (HTTP ${response.status})`
          : null;
    return {
      ok: response.ok,
      status: response.status,
      data: parsed,
      error: errMsg,
    };
  } catch {
    return {
      ok: false,
      status: response.status,
      data: null,
      error:
        response.status === 413
          ? 'The upload exceeded the server or proxy size limit.'
          : response.ok
            ? 'Received an unexpected non-JSON response from the server.'
            : `${fallbackError} (HTTP ${response.status})`,
    };
  }
}

export function getBasePath(): string {
  if (typeof window === 'undefined') return '';
  const pathname = window.location.pathname;
  const match = pathname.match(/^(\/[^/?#]+)/);
  if (match && match[1] && match[1] !== '/' && !match[1].includes('.')) {
    return match[1];
  }
  return '';
}

export function apiUrl(endpoint: string): string {
  const base = getBasePath();
  const normalized = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return `${base}${normalized}`;
}

export function getAppBaseUrl(configPublicUrl?: string | null): string {
  if (typeof window !== 'undefined') {
    const origin = window.location.origin;
    const base = getBasePath();
    return `${origin}${base}`;
  }
  return configPublicUrl ? configPublicUrl.replace(/\/+$/, '') : '';
}
