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
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  deleteToken: string;
  hasText: boolean;
  textByteLength: number;
  files: ClipFileSummary[];
}

export interface RetrievedClip {
  code: string;
  formattedCode: string;
  createdAt: number;
  expiresAt: number;
  remainingSeconds: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  burned: boolean;
  hasText: boolean;
  text: string;
  downloadToken: string | null;
  files: ClipFileSummary[];
}

export interface ServerConfig {
  minTtl: number;
  maxTtl: number;
  defaultTtl: number;
  maxFileSizeMb: number;
  maxFiles: number;
  maxTextLength: number;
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
  const clean = digits.replace(/\D/g, '').slice(0, 6);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)} ${clean.slice(3)}`;
}

export function shortFileLabel(mimeType: string, name: string): string {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (ext && ext.length <= 6) return ext.toUpperCase();
  if (mimeType.includes('/')) {
    return mimeType.split('/')[1].split(';')[0].slice(0, 6).toUpperCase();
  }
  return 'FILE';
}
