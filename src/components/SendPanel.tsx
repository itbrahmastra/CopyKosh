import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileUp,
  KeyRound,
  Link2,
  Lock,
  Trash2,
  X,
} from 'lucide-react';
import {
  derivePassphraseKey,
  encryptFile,
  encryptTextToBase64Url,
  generateLinkKey,
  type EncryptionMode,
} from '../crypto';
import { QrCodeDisplay } from './QrCodeDisplay';
import {
  apiUrl,
  formatBytes,
  formatCountdown,
  getBasePath,
  parseJsonResponse,
  shortFileLabel,
  type CodeLength,
  type CreatedClip,
  type ServerConfig,
} from '../types';

interface SendPanelProps {
  config: ServerConfig;
  activeClips: CreatedClip[];
  onClipCreated: (clip: CreatedClip) => void;
  onClipRemoved: (code: string) => void;
}

const TTL_PRESETS = [60, 120, 180, 300];

export function SendPanel({
  config,
  activeClips,
  onClipCreated,
  onClipRemoved,
}: SendPanelProps) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [ttlSeconds, setTtlSeconds] = useState(config.defaultTtl || 300);
  const [codeLength, setCodeLength] = useState<CodeLength>(config.defaultCodeLength || 6);
  const [encryptionMode, setEncryptionMode] = useState<EncryptionMode>('none');
  const [passphrase, setPassphrase] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [burnAfterRead, setBurnAfterRead] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [sentNotice, setSentNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [deletingCode, setDeletingCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedCodes, setExpandedCodes] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pasteCounterRef = useRef(1);

  useEffect(() => {
    setTtlSeconds((prev) => (prev ? prev : config.defaultTtl || 300));
  }, [config.defaultTtl]);

  useEffect(() => {
    if (activeClips.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [activeClips.length]);

  const totalFileBytes = files.reduce((sum, f) => sum + f.size, 0);
  const maxTotalBytes = config.maxFileSizeMb * 1024 * 1024;

  const appendFiles = (incoming: FileList | File[]) => {
    setError(null);
    const list = Array.from(incoming);
    if (list.length === 0) return 0;

    const merged = [...files];
    let added = 0;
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
      added += 1;
    }
    setFiles(merged);
    return added;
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

  const handlePasteMedia = (e: ClipboardEvent<HTMLElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    const extractedFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === 'file') {
        const blob = item.getAsFile();
        if (!blob) continue;
        if (blob.name && blob.name !== 'image.png') {
          extractedFiles.push(blob);
        } else {
          const ext = blob.type.includes('/') ? blob.type.split('/')[1].split('+')[0] : 'bin';
          const count = pasteCounterRef.current;
          pasteCounterRef.current += 1;
          extractedFiles.push(
            new File(
              [blob],
              `pasted-${ext === 'jpeg' ? 'image' : ext === 'png' ? 'image' : 'file'}-${count}.${ext}`,
              {
                type: blob.type || 'application/octet-stream',
              },
            ),
          );
        }
      }
    }

    if (extractedFiles.length > 0) {
      const added = appendFiles(extractedFiles);
      if (added > 0) {
        setPasteNotice(`Attached ${added} pasted file${added === 1 ? '' : 's'}.`);
        window.setTimeout(() => setPasteNotice(null), 2400);
      }
    }
  };

  const removeFile = (index: number) => {
    setFiles((prev) => prev.filter((_, idx) => idx !== index));
    setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSentNotice(null);

    if (text.trim().length === 0 && files.length === 0) {
      setError('Paste text or attach at least one file before encrypting.');
      return;
    }

    if (encryptionMode === 'passphrase' && passphrase.trim().length < 4) {
      setError('Enter a passphrase or PIN with at least 4 characters.');
      return;
    }

    setSubmitting(true);
    try {
      let outboundText = text;
      let outboundFiles: File[] = files;
      let e2eeSalt: string | null = null;
      let exportedLinkKey: string | null = null;
      const originalFileMimes = files.map((f) => f.type || 'application/octet-stream');

      if (encryptionMode === 'passphrase') {
        const derived = await derivePassphraseKey(passphrase);
        e2eeSalt = derived.saltBase64Url;
        if (text.trim().length > 0) {
          outboundText = await encryptTextToBase64Url(text, derived.key);
        }
        outboundFiles = await Promise.all(files.map((file) => encryptFile(file, derived.key)));
      } else if (encryptionMode === 'link-key') {
        const generated = await generateLinkKey();
        exportedLinkKey = generated.exportedKey;
        if (text.trim().length > 0) {
          outboundText = await encryptTextToBase64Url(text, generated.key);
        }
        outboundFiles = await Promise.all(files.map((file) => encryptFile(file, generated.key)));
      }

      const formData = new FormData();
      formData.append('text', outboundText);
      formData.append('ttlSeconds', String(ttlSeconds));
      formData.append('codeLength', String(codeLength));
      formData.append('burnAfterRead', burnAfterRead ? 'true' : 'false');
      formData.append('e2eeMode', encryptionMode);
      if (e2eeSalt) {
        formData.append('e2eeSalt', e2eeSalt);
      }
      if (originalFileMimes.length > 0) {
        formData.append('originalFileMimes', JSON.stringify(originalFileMimes));
      }
      for (const file of outboundFiles) {
        formData.append('files', file);
      }

      const headers: Record<string, string> = {};
      if (config.requiresAccessToken && accessToken.trim()) {
        headers.Authorization = `Bearer ${accessToken.trim()}`;
      }

      const response = await fetch(apiUrl('/api/clips'), {
        method: 'POST',
        headers,
        body: formData,
      });

      const parsed = await parseJsonResponse<CreatedClip>(
        response,
        'Could not encrypt and store your clipboard drop.',
      );
      if (!parsed.ok || !parsed.data) {
        throw new Error(parsed.error || 'Could not encrypt and store your clipboard drop.');
      }

      const created: CreatedClip = {
        ...parsed.data,
        linkKey: exportedLinkKey,
      };

      onClipCreated(created);
      // Automatically expand the newest drop while keeping older ones compact.
      setExpandedCodes(new Set([created.code]));
      setText('');
      setFiles([]);
      setPassphrase('');
      setSentNotice(`Encrypted and ready — code ${created.formattedCode} added below.`);
      window.setTimeout(() => setSentNotice(null), 3500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteNow = async (clip: CreatedClip) => {
    setDeletingCode(clip.code);
    setError(null);
    try {
      const response = await fetch(apiUrl(`/api/clips/${clip.code}`), {
        method: 'DELETE',
        headers: {
          'X-Delete-Token': clip.deleteToken,
        },
      });
      if (!response.ok && response.status !== 404) {
        const parsed = await parseJsonResponse<{ error?: string }>(
          response,
          'Unable to delete this drop.',
        );
        throw new Error(parsed.error || 'Unable to delete this drop.');
      }
      onClipRemoved(clip.code);
      setExpandedCodes((prev) => {
        const next = new Set(prev);
        next.delete(clip.code);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete this drop.');
    } finally {
      setDeletingCode(null);
    }
  };

  const copyValue = async (val: string, token: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(token);
      window.setTimeout(() => {
        setCopiedKey((current) => (current === token ? null : current));
      }, 1800);
    } catch {
      setError('Clipboard permission was denied. Please copy manually.');
    }
  };

  const toggleExpanded = (code: string) => {
    setExpandedCodes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) {
        next.delete(code);
      } else {
        next.add(code);
      }
      return next;
    });
  };

  const baseOrigin = config.publicUrl
    ? config.publicUrl.replace(/\/+$/, '')
    : `${window.location.origin}${getBasePath()}`;

  return (
    <div className="divide-y divide-[#ECEFF3] dark:divide-[#1E2738]">
      {/* Always-open Send form */}
      <form onSubmit={handleSubmit} onPaste={handlePasteMedia} className="p-6 sm:p-8 space-y-6">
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
            rows={5}
            value={text}
            maxLength={config.maxTextLength}
            onChange={(e) => {
              setText(e.target.value);
              if (error) setError(null);
            }}
            placeholder="Paste text, code, or Ctrl+V a screenshot directly..."
            className="w-full rounded-xl bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-4 py-3 text-sm leading-relaxed text-[#111827] dark:text-[#F1F5F9] placeholder:text-[#8692A2] dark:placeholder:text-[#5B6B82] font-mono resize-y transition-colors hover:border-[#C2CBD8] dark:hover:border-[#475569] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
          />
          {pasteNotice && (
            <p className="mt-1.5 text-xs font-medium text-[#15803D] dark:text-[#4ADE80]">
              {pasteNotice}
            </p>
          )}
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
            className={`flex flex-col sm:flex-row items-center justify-center gap-3 px-4 py-4 rounded-xl border border-dashed transition-colors cursor-pointer ${
              dragging
                ? 'border-[#1D4ED8] dark:border-[#3B82F6] bg-[#EFF6FF] dark:bg-[#172554]/50'
                : 'border-[#CBD3DE] dark:border-[#2E3B52] bg-[#F7F8FA] dark:bg-[#0F141F] hover:border-[#9AA5B4] dark:hover:border-[#475569] hover:bg-[#F2F4F8] dark:hover:bg-[#161E2E]'
            }`}
          >
            <FileUp className="w-5 h-5 text-[#556171] dark:text-[#94A3B8] shrink-0" aria-hidden="true" />
            <div className="text-center sm:text-left">
              <p className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">
                Drop files, paste screenshot, or{' '}
                <span className="text-[#1D4ED8] dark:text-[#60A5FA]">browse device</span>
              </p>
              <p className="text-xs text-[#6B7280] dark:text-[#8290A5] mt-0.5">
                Encrypted before temporary storage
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

        {/* Encryption & Code length controls */}
        <div className="pt-4 border-t border-[#ECEFF3] dark:border-[#1E2738] space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <span className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">
                Encryption mode
              </span>
              <p className="text-xs text-[#6B7280] dark:text-[#8290A5] mt-0.5">
                {encryptionMode === 'none'
                  ? 'Server encrypts at rest; retrieve with just the number.'
                  : encryptionMode === 'passphrase'
                    ? 'Browser encrypts with PBKDF2 + AES-256-GCM before upload.'
                    : 'Browser encrypts with a random key kept only in the QR link #fragment.'}
              </p>
            </div>
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F] shrink-0 self-start sm:self-auto">
              {(
                [
                  ['none', 'Code only'],
                  ['passphrase', 'Passphrase'],
                  ['link-key', 'Link key'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => {
                    setEncryptionMode(val);
                    setError(null);
                  }}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    encryptionMode === val
                      ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                      : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {encryptionMode === 'passphrase' && (
            <div className="relative">
              <input
                type={showPassphrase ? 'text' : 'password'}
                value={passphrase}
                onChange={(e) => {
                  setPassphrase(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="Enter passphrase or PIN (min 4 chars) — never sent to server"
                autoComplete="new-password"
                className="w-full rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] pl-3.5 pr-10 py-2.5 text-sm text-[#111827] dark:text-[#F1F5F9] placeholder:text-[#8692A2] dark:placeholder:text-[#5B6B82] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
              />
              <button
                type="button"
                onClick={() => setShowPassphrase((v) => !v)}
                aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#6B7280] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9] cursor-pointer"
              >
                {showPassphrase ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <span className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">Code length</span>
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F] shrink-0 self-start sm:self-auto">
              {([6, 8] as const).map((len) => (
                <button
                  key={len}
                  type="button"
                  onClick={() => setCodeLength(len)}
                  className={`px-3 py-1 rounded-md text-xs font-mono tabular-nums font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    codeLength === len
                      ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                      : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
                  }`}
                >
                  {len} digits
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Retention controls */}
        <div className="pt-4 border-t border-[#ECEFF3] dark:border-[#1E2738] space-y-4">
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

        {config.requiresAccessToken && (
          <div>
            <label htmlFor="send-access-token" className="block text-xs font-medium text-[#556171] dark:text-[#94A3B8] mb-1.5">
              Server access token
            </label>
            <input
              id="send-access-token"
              type="password"
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
              placeholder="Required for uploads on this private server"
              className="w-full rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-3.5 py-2 text-sm text-[#111827] dark:text-[#F1F5F9] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
            />
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 px-3.5 py-2.5 rounded-lg bg-[#FEF2F2] dark:bg-[#2A1215] border border-[#FECACA] dark:border-[#7F1D1D] text-xs text-[#991B1B] dark:text-[#FCA5A5]"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {sentNotice && (
          <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-lg bg-[#F0FDF4] dark:bg-[#052E16]/50 border border-[#BBF7D0] dark:border-[#14532D] text-xs font-medium text-[#15803D] dark:text-[#4ADE80]">
            <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{sentNotice}</span>
          </div>
        )}

        <div className="flex items-center justify-between gap-4 pt-1">
          <span className="text-xs text-[#6B7280] dark:text-[#8290A5]">
            {encryptionMode === 'none' ? 'AES-256-GCM at rest' : 'Zero-knowledge browser E2EE'} · No
            account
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

      {/* Active sent drops history (auto-removed on delete, burn/wipe, or expiry) */}
      {activeClips.length > 0 && (
        <section aria-label="Active drops history" className="p-6 sm:p-8 space-y-5 bg-[#F9FAFB] dark:bg-[#0F141F]/60">
          <div className="flex items-baseline justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-[#111827] dark:text-[#F1F5F9]">
                Active drops ({activeClips.length})
              </h2>
              <p className="text-xs text-[#6B7280] dark:text-[#8290A5] mt-0.5">
                Automatically removed here as soon as a drop expires, is deleted, or is wiped after
                read.
              </p>
            </div>
          </div>

          <ul className="divide-y divide-[#E2E6EC] dark:divide-[#242E42] border-y border-[#E2E6EC] dark:border-[#242E42]">
            {activeClips.map((clip) => {
              const remainingMs = Math.max(0, clip.expiresAt - nowMs);
              const remainingSeconds = Math.ceil(remainingMs / 1000);
              const progressPct = Math.max(
                0,
                Math.min(100, (remainingMs / (clip.ttlSeconds * 1000)) * 100),
              );
              const isExpiringSoon = remainingSeconds <= 60;
              const isExpanded = expandedCodes.has(clip.code);
              const shareUrl = `${baseOrigin}/?code=${clip.code}${
                clip.linkKey ? `#k=${encodeURIComponent(clip.linkKey)}` : ''
              }`;
              const totalAttachmentBytes = clip.files.reduce((sum, f) => sum + f.size, 0);

              return (
                <li key={clip.code} className="py-5 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                        <span className="font-mono tabular-nums text-2xl sm:text-[1.75rem] font-semibold tracking-[0.05em] text-[#111827] dark:text-[#F1F5F9] select-all">
                          {clip.formattedCode}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 text-xs font-mono tabular-nums font-medium ${
                            isExpiringSoon
                              ? 'text-[#B45309] dark:text-[#FBBF24]'
                              : 'text-[#556171] dark:text-[#94A3B8]'
                          }`}
                        >
                          <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                          {formatCountdown(remainingSeconds)}
                        </span>
                      </div>

                      <div className="text-xs text-[#556171] dark:text-[#94A3B8] flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span>
                          {clip.e2eeMode === 'passphrase'
                            ? 'Passphrase E2EE'
                            : clip.e2eeMode === 'link-key'
                              ? 'Link-key E2EE'
                              : 'Server encrypted'}
                        </span>
                        {clip.burnAfterRead && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Single-use</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span>
                          {clip.hasText ? `Text (${formatBytes(clip.textByteLength)})` : 'No text'}
                        </span>
                        {clip.files.length > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              {clip.files.length} file{clip.files.length === 1 ? '' : 's'} (
                              {formatBytes(totalAttachmentBytes)})
                            </span>
                          </>
                        )}
                      </div>

                      <div className="h-1 w-full max-w-sm bg-[#E2E6EC] dark:bg-[#1E2738] rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all duration-300 ${
                            isExpiringSoon
                              ? 'bg-[#D97706] dark:bg-[#F59E0B]'
                              : 'bg-[#1D4ED8] dark:bg-[#3B82F6]'
                          }`}
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>

                      <div className="pt-1 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => copyValue(clip.code, `code:${clip.code}`)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {copiedKey === `code:${clip.code}` ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          <span>{copiedKey === `code:${clip.code}` ? 'Copied' : 'Copy code'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => copyValue(shareUrl, `link:${clip.code}`)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#131926] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {copiedKey === `link:${clip.code}` ? (
                            <Check className="w-3.5 h-3.5 text-[#15803D] dark:text-[#4ADE80]" />
                          ) : (
                            <Link2 className="w-3.5 h-3.5" />
                          )}
                          <span>{copiedKey === `link:${clip.code}` ? 'Link copied' : 'Copy link'}</span>
                        </button>

                        {clip.linkKey && (
                          <button
                            type="button"
                            onClick={() => copyValue(clip.linkKey || '', `key:${clip.code}`)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#131926] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            {copiedKey === `key:${clip.code}` ? (
                              <Check className="w-3.5 h-3.5 text-[#15803D] dark:text-[#4ADE80]" />
                            ) : (
                              <KeyRound className="w-3.5 h-3.5" />
                            )}
                            <span>{copiedKey === `key:${clip.code}` ? 'Key copied' : 'Copy key'}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => toggleExpanded(clip.code)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9] hover:bg-[#ECEFF3] dark:hover:bg-[#1A2232] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {isExpanded ? (
                            <>
                              <ChevronUp className="w-3.5 h-3.5" />
                              <span>Hide QR</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown className="w-3.5 h-3.5" />
                              <span>Show QR</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          disabled={deletingCode === clip.code}
                          onClick={() => handleDeleteNow(clip)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-[#B91C1C] dark:text-[#F87171] hover:bg-[#FEF2F2] dark:hover:bg-[#2A1215] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{deletingCode === clip.code ? 'Deleting...' : 'Delete now'}</span>
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="shrink-0 self-center sm:self-start flex flex-col items-center">
                        <QrCodeDisplay
                          value={shareUrl}
                          size={140}
                          downloadName={`copykosh-${clip.code}.png`}
                        />
                        {clip.e2eeMode === 'link-key' && (
                          <p className="mt-1 text-[11px] text-[#6B7280] dark:text-[#8290A5] text-center max-w-[160px]">
                            Key embedded in link #k=
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
