import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  FileUp,
  Link2,
  Lock,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { QrCodeDisplay } from './QrCodeDisplay';
import {
  formatBytes,
  formatCountdown,
  shortFileLabel,
  type CreatedClip,
  type ServerConfig,
} from '../types';

interface SendPanelProps {
  config: ServerConfig;
  createdClip: CreatedClip | null;
  onClipCreated: (clip: CreatedClip) => void;
  onClipCleared: () => void;
}

const TTL_PRESETS = [60, 120, 180, 300];

export function SendPanel({
  config,
  createdClip,
  onClipCreated,
  onClipCleared,
}: SendPanelProps) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [ttlSeconds, setTtlSeconds] = useState(config.defaultTtl || 300);
  const [burnAfterRead, setBurnAfterRead] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTtlSeconds((prev) => (prev ? prev : config.defaultTtl || 300));
  }, [config.defaultTtl]);

  useEffect(() => {
    if (!createdClip) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [createdClip]);

  const totalFileBytes = files.reduce((sum, f) => sum + f.size, 0);
  const maxTotalBytes = config.maxFileSizeMb * 1024 * 1024;

  const appendFiles = (incoming: FileList | File[]) => {
    setError(null);
    const list = Array.from(incoming);
    if (list.length === 0) return;

    const merged = [...files];
    for (const file of list) {
      if (merged.length >= config.maxFiles) {
        setError(`You can attach up to ${config.maxFiles} files per drop.`);
        break;
      }
      const nextBytes = merged.reduce((sum, f) => sum + f.size, 0) + file.size;
      if (nextBytes > maxTotalBytes) {
        setError(`Total attachment size must stay within ${config.maxFileSizeMb} MB.`);
        break;
      }
      merged.push(file);
    }
    setFiles(merged);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      appendFiles(e.target.files);
    }
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files) {
      appendFiles(e.dataTransfer.files);
    }
  };

  const removeFile = (index: number) => {
    setFiles((prev) => prev.filter((_, idx) => idx !== index));
    setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (text.trim().length === 0 && files.length === 0) {
      setError('Paste text or attach at least one file before encrypting.');
      return;
    }

    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.append('text', text);
      formData.append('ttlSeconds', String(ttlSeconds));
      formData.append('burnAfterRead', burnAfterRead ? 'true' : 'false');
      for (const file of files) {
        formData.append('files', file);
      }

      const response = await fetch('/api/clips', {
        method: 'POST',
        body: formData,
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || 'Could not encrypt and store your clipboard drop.');
      }

      onClipCreated(data as CreatedClip);
      setText('');
      setFiles([]);
      setBurnAfterRead(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteNow = async () => {
    if (!createdClip) return;
    setDeleting(true);
    setError(null);
    try {
      const response = await fetch(`/api/clips/${createdClip.code}`, {
        method: 'DELETE',
        headers: {
          'X-Delete-Token': createdClip.deleteToken,
        },
      });
      if (!response.ok && response.status !== 404) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data?.error || 'Unable to delete this drop.');
      }
      onClipCleared();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete this drop.');
    } finally {
      setDeleting(false);
    }
  };

  const shareUrl = createdClip ? `${window.location.origin}/?code=${createdClip.code}` : '';

  const copyValue = async (val: string, kind: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(val);
      if (kind === 'code') {
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 1800);
      } else {
        setCopiedLink(true);
        window.setTimeout(() => setCopiedLink(false), 1800);
      }
    } catch {
      setError('Clipboard permission was denied. Please copy manually.');
    }
  };

  if (createdClip) {
    const remainingMs = Math.max(0, createdClip.expiresAt - nowMs);
    const remainingSeconds = Math.ceil(remainingMs / 1000);
    const progressPct = Math.max(0, Math.min(100, (remainingMs / (createdClip.ttlSeconds * 1000)) * 100));
    const isExpired = remainingSeconds <= 0;
    const isExpiringSoon = !isExpired && remainingSeconds <= 60;

    return (
      <div className="p-6 sm:p-8">
        <div className="flex flex-col md:flex-row items-center md:items-start gap-8">
          <div className="flex-1 min-w-0 text-center md:text-left w-full">
            <div className="flex flex-wrap items-center justify-center md:justify-start gap-x-2 gap-y-1 text-xs text-[#556171] dark:text-[#94A3B8]">
              <Lock className="w-3.5 h-3.5 text-[#15803D] dark:text-[#4ADE80]" aria-hidden="true" />
              <span className="font-medium text-[#15803D] dark:text-[#4ADE80]">
                {isExpired ? 'Expired and wiped' : 'Encrypted in local temp storage'}
              </span>
              {createdClip.burnAfterRead && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Single-use</span>
                </>
              )}
            </div>

            <div className="mt-4">
              <p className="text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                Unique retrieval number
              </p>
              <p
                className={`mt-1.5 font-mono tabular-nums text-5xl sm:text-[3.5rem] font-semibold tracking-[0.06em] leading-none select-all ${
                  isExpired
                    ? 'text-[#9AA5B4] dark:text-[#475569] line-through'
                    : 'text-[#111827] dark:text-[#F1F5F9]'
                }`}
              >
                {createdClip.formattedCode}
              </p>
            </div>

            <div className="mt-6">
              <div className="flex items-center justify-between text-xs mb-2">
                <span
                  className={`inline-flex items-center gap-1.5 font-medium ${
                    isExpired
                      ? 'text-[#B91C1C] dark:text-[#F87171]'
                      : isExpiringSoon
                        ? 'text-[#B45309] dark:text-[#FBBF24]'
                        : 'text-[#556171] dark:text-[#94A3B8]'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                  {isExpired
                    ? 'Auto-deleted from vault'
                    : isExpiringSoon
                      ? 'Expiring soon'
                      : 'Auto-deletes in'}
                </span>
                <span className="font-mono tabular-nums font-medium text-[#111827] dark:text-[#F1F5F9]">
                  {formatCountdown(remainingSeconds)}
                </span>
              </div>
              <div className="h-1.5 w-full bg-[#ECEFF3] dark:bg-[#1E2738] rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    isExpired
                      ? 'bg-[#DC2626] dark:bg-[#EF4444]'
                      : isExpiringSoon
                        ? 'bg-[#D97706] dark:bg-[#F59E0B]'
                        : 'bg-[#1D4ED8] dark:bg-[#3B82F6]'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>

            <div className="mt-6 text-xs text-[#556171] dark:text-[#94A3B8] flex flex-wrap items-center justify-center md:justify-start gap-x-2 gap-y-1">
              <span>
                {createdClip.hasText ? `Text (${formatBytes(createdClip.textByteLength)})` : 'No text'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {createdClip.files.length === 0
                  ? 'No files'
                  : `${createdClip.files.length} file${createdClip.files.length === 1 ? '' : 's'} (${formatBytes(
                      createdClip.files.reduce((sum, f) => sum + f.size, 0),
                    )})`}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{createdClip.ttlSeconds}s retention</span>
            </div>

            <div className="mt-6 flex flex-wrap items-center justify-center md:justify-start gap-2.5">
              <button
                type="button"
                disabled={isExpired}
                onClick={() => copyValue(createdClip.code, 'code')}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {copiedCode ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedCode ? 'Code copied' : 'Copy code'}</span>
              </button>

              <button
                type="button"
                disabled={isExpired}
                onClick={() => copyValue(shareUrl, 'link')}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#0F141F] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {copiedLink ? (
                  <Check className="w-4 h-4 text-[#15803D] dark:text-[#4ADE80]" />
                ) : (
                  <Link2 className="w-4 h-4" />
                )}
                <span>{copiedLink ? 'Link copied' : 'Copy link'}</span>
              </button>

              {!isExpired ? (
                <button
                  type="button"
                  disabled={deleting}
                  onClick={handleDeleteNow}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg text-sm font-medium text-[#B91C1C] dark:text-[#F87171] hover:bg-[#FEF2F2] dark:hover:bg-[#2A1215] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>{deleting ? 'Deleting...' : 'Delete now'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onClipCleared}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#0F141F] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Create new drop</span>
                </button>
              )}
            </div>

            {error && (
              <div className="mt-4 flex items-start gap-2 text-xs text-[#B91C1C] dark:text-[#F87171]">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}
          </div>

          <div className="shrink-0 flex flex-col items-center">
            {isExpired ? (
              <div className="w-[188px] h-[188px] rounded-xl border border-dashed border-[#CBD3DE] dark:border-[#2E3B52] bg-[#F7F8FA] dark:bg-[#0F141F] flex flex-col items-center justify-center text-center p-4">
                <Clock className="w-6 h-6 text-[#9AA5B4] dark:text-[#475569] mb-2" aria-hidden="true" />
                <p className="text-xs font-medium text-[#556171] dark:text-[#94A3B8]">Drop expired</p>
                <p className="text-[11px] text-[#6B7280] dark:text-[#8290A5] mt-1">
                  Encrypted data was wiped from storage.
                </p>
              </div>
            ) : (
              <>
                <QrCodeDisplay value={shareUrl} size={172} />
                <p className="mt-2.5 text-xs text-[#556171] dark:text-[#94A3B8] text-center max-w-[196px]">
                  Scan with your phone camera to open immediately
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="p-6 sm:p-8 space-y-6">
      <div>
        <div className="flex items-baseline justify-between gap-4 mb-2">
          <label htmlFor="clipboard-text" className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">
            Text or snippet
          </label>
          <span className="text-xs font-mono tabular-nums text-[#6B7280] dark:text-[#8290A5]">
            {text.length.toLocaleString()} / {config.maxTextLength.toLocaleString()} chars
          </span>
        </div>
        <textarea
          id="clipboard-text"
          rows={6}
          value={text}
          maxLength={config.maxTextLength}
          onChange={(e) => {
            setText(e.target.value);
            if (error) setError(null);
          }}
          placeholder="Paste a command, link, configuration snippet, or note..."
          className="w-full rounded-xl bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-4 py-3 text-sm leading-relaxed text-[#111827] dark:text-[#F1F5F9] placeholder:text-[#8692A2] dark:placeholder:text-[#5B6B82] font-mono resize-y transition-colors hover:border-[#C2CBD8] dark:hover:border-[#475569] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
        />
      </div>

      <div>
        <div className="flex items-baseline justify-between gap-4 mb-2">
          <span className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">File attachments</span>
          <span className="text-xs font-mono tabular-nums text-[#6B7280] dark:text-[#8290A5]">
            {formatBytes(totalFileBytes)} / {config.maxFileSizeMb} MB · max {config.maxFiles} files
          </span>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          className={`flex flex-col sm:flex-row items-center justify-center gap-3 px-4 py-5 rounded-xl border border-dashed transition-colors cursor-pointer ${
            dragging
              ? 'border-[#1D4ED8] dark:border-[#3B82F6] bg-[#EFF6FF] dark:bg-[#172554]/50'
              : 'border-[#CBD3DE] dark:border-[#2E3B52] bg-[#F7F8FA] dark:bg-[#0F141F] hover:border-[#9AA5B4] dark:hover:border-[#475569] hover:bg-[#F2F4F8] dark:hover:bg-[#161E2E]'
          }`}
        >
          <FileUp className="w-5 h-5 text-[#556171] dark:text-[#94A3B8] shrink-0" aria-hidden="true" />
          <div className="text-center sm:text-left">
            <p className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">
              Drop files here or{' '}
              <span className="text-[#1D4ED8] dark:text-[#60A5FA]">browse device</span>
            </p>
            <p className="text-xs text-[#6B7280] dark:text-[#8290A5] mt-0.5">
              Encrypted in memory before temporary storage
            </p>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileChange}
            className="sr-only"
          />
        </div>

        {files.length > 0 && (
          <ul className="mt-3 divide-y divide-[#ECEFF3] dark:divide-[#1E2738] border-y border-[#ECEFF3] dark:border-[#1E2738]">
            {files.map((file, idx) => (
              <li key={`${file.name}-${idx}`} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0 flex items-center gap-3">
                  <span className="font-mono text-[11px] font-medium text-[#556171] dark:text-[#94A3B8] w-12 shrink-0">
                    {shortFileLabel(file.type, file.name)}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm text-[#111827] dark:text-[#F1F5F9] truncate">{file.name}</p>
                    <p className="text-xs font-mono tabular-nums text-[#6B7280] dark:text-[#8290A5]">
                      {formatBytes(file.size)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => removeFile(idx)}
                  aria-label={`Remove ${file.name}`}
                  className="p-1.5 rounded-lg text-[#6B7280] dark:text-[#94A3B8] hover:text-[#B91C1C] dark:hover:text-[#F87171] hover:bg-[#FEF2F2] dark:hover:bg-[#2A1215] transition-colors shrink-0 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="pt-2 border-t border-[#ECEFF3] dark:border-[#1E2738] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <label htmlFor="ttl-range" className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">
              Auto-delete retention
            </label>
            <p className="text-xs text-[#6B7280] dark:text-[#8290A5] mt-0.5">
              Choose how long to keep the encrypted drop ({config.minTtl}s–{config.maxTtl}s)
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F] shrink-0 self-start sm:self-auto">
            {TTL_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setTtlSeconds(preset)}
                className={`px-2.5 py-1 rounded-md text-xs font-mono tabular-nums font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  ttlSeconds === preset
                    ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                    : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
                }`}
              >
                {preset}s
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-4">
          <input
            id="ttl-range"
            type="range"
            min={config.minTtl}
            max={config.maxTtl}
            step={15}
            value={ttlSeconds}
            onChange={(e) => setTtlSeconds(Number(e.target.value))}
            className="ttl-slider flex-1"
          />
          <span className="font-mono tabular-nums text-xs font-medium text-[#111827] dark:text-[#F1F5F9] w-20 text-right shrink-0">
            {ttlSeconds}s ({formatCountdown(ttlSeconds)})
          </span>
        </div>

        <label className="flex items-start gap-2.5 cursor-pointer select-none pt-1">
          <input
            type="checkbox"
            checked={burnAfterRead}
            onChange={(e) => setBurnAfterRead(e.target.checked)}
            className="mt-0.5 w-4 h-4 rounded border-[#CBD3DE] dark:border-[#2E3B52] accent-[#1D4ED8] dark:accent-[#3B82F6]"
          />
          <span className="text-xs leading-relaxed text-[#4B5563] dark:text-[#94A3B8]">
            <span className="font-medium text-[#111827] dark:text-[#F1F5F9]">
              Delete after first read.
            </span>{' '}
            Text drops wipe immediately on retrieval; file drops wipe after every attached file is
            downloaded.
          </span>
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 px-3.5 py-2.5 rounded-lg bg-[#FEF2F2] dark:bg-[#2A1215] border border-[#FECACA] dark:border-[#7F1D1D] text-xs text-[#991B1B] dark:text-[#FCA5A5]"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-4 pt-1">
        <span className="text-xs text-[#6B7280] dark:text-[#8290A5]">
          AES-256-GCM · No account required
        </span>
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
        >
          <Lock className="w-4 h-4" aria-hidden="true" />
          <span>{submitting ? 'Encrypting...' : 'Encrypt & get code'}</span>
        </button>
      </div>
    </form>
  );
}
