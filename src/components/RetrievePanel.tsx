import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Clock,
  Copy,
  Download,
  Flame,
  Search,
} from 'lucide-react';
import { CodeInput } from './CodeInput';
import {
  formatBytes,
  formatCountdown,
  shortFileLabel,
  type RetrievedClip,
} from '../types';

interface RetrievePanelProps {
  initialCode?: string | null;
  onInitialCodeConsumed?: () => void;
}

export function RetrievePanel({ initialCode, onInitialCodeConsumed }: RetrievePanelProps) {
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [burning, setBurning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clip, setClip] = useState<RetrievedClip | null>(null);
  const [copiedText, setCopiedText] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fetchClip = useCallback(async (rawCode: string) => {
    const cleaned = rawCode.replace(/\D/g, '').slice(0, 6);
    if (cleaned.length !== 6) {
      setError('Enter all 6 digits to retrieve a drop.');
      return;
    }

    setLoading(true);
    setError(null);
    setCopiedText(false);
    try {
      const response = await fetch('/api/clips/retrieve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: cleaned }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || 'Could not find a drop for that number.');
      }
      setClip(data as RetrievedClip);
      setNowMs(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to retrieve clipboard drop.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialCode) return;
    const cleaned = initialCode.replace(/\D/g, '').slice(0, 6);
    if (cleaned.length === 6) {
      setCode(cleaned);
      fetchClip(cleaned);
    }
    if (onInitialCodeConsumed) {
      onInitialCodeConsumed();
    }
  }, [initialCode, fetchClip, onInitialCodeConsumed]);

  useEffect(() => {
    if (!clip || clip.burned) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [clip]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    fetchClip(code);
  };

  const handleCopyText = async () => {
    if (!clip?.text) return;
    try {
      await navigator.clipboard.writeText(clip.text);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 1800);
    } catch {
      setError('Clipboard permission was denied. Select the text and copy manually.');
    }
  };

  const handleDownloadFile = async (fileId: string, fallbackName: string) => {
    if (!clip) return;
    setDownloadingId(fileId);
    setError(null);
    try {
      const response = await fetch('/api/clips/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: clip.code,
          fileId,
          downloadToken: clip.downloadToken || undefined,
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data?.error || 'File could not be downloaded.');
      }

      const blob = await response.blob();
      const burnedHeader = response.headers.get('X-Burned') === 'true';

      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = fallbackName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

      setClip((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          burned: burnedHeader || prev.burned,
          files: prev.files.map((f) => (f.id === fileId ? { ...f, downloaded: true } : f)),
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to download file.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleWipeNow = async () => {
    if (!clip?.downloadToken) return;
    setBurning(true);
    setError(null);
    try {
      const response = await fetch('/api/clips/burn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: clip.code,
          downloadToken: clip.downloadToken,
        }),
      });
      if (!response.ok && response.status !== 404) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data?.error || 'Unable to wipe drop.');
      }
      setClip((prev) => (prev ? { ...prev, burned: true } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to wipe drop.');
    } finally {
      setBurning(false);
    }
  };

  const handleReset = () => {
    setClip(null);
    setCode('');
    setError(null);
    setCopiedText(false);
  };

  if (clip) {
    const remainingSeconds = clip.burned
      ? 0
      : Math.max(0, Math.ceil((clip.expiresAt - nowMs) / 1000));
    const isExpired = !clip.burned && remainingSeconds <= 0;
    const isExpiringSoon = !clip.burned && !isExpired && remainingSeconds <= 60;
    const lineCount = clip.text ? clip.text.split(/\r?\n/).length : 0;

    return (
      <div className="p-6 sm:p-8 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#ECEFF3] dark:border-[#1E2738]">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#556171] dark:text-[#94A3B8]">
            <span className="font-mono tabular-nums text-sm font-semibold text-[#111827] dark:text-[#F1F5F9]">
              {clip.formattedCode}
            </span>
            <span aria-hidden="true">·</span>
            {clip.burned ? (
              <span className="inline-flex items-center gap-1 font-medium text-[#B45309] dark:text-[#FBBF24]">
                <Flame className="w-3.5 h-3.5" aria-hidden="true" />
                Wiped from server
              </span>
            ) : isExpired ? (
              <span className="inline-flex items-center gap-1 font-medium text-[#B91C1C] dark:text-[#F87171]">
                <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                Expired
              </span>
            ) : (
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  isExpiringSoon
                    ? 'text-[#B45309] dark:text-[#FBBF24]'
                    : 'text-[#556171] dark:text-[#94A3B8]'
                }`}
              >
                <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="font-mono tabular-nums">{formatCountdown(remainingSeconds)}</span> left
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Another code</span>
          </button>
        </div>

        {clip.hasText && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                Decrypted text ·{' '}
                <span className="font-mono tabular-nums">
                  {lineCount} line{lineCount === 1 ? '' : 's'}
                </span>{' '}
                ·{' '}
                <span className="font-mono tabular-nums">{clip.text.length.toLocaleString()} chars</span>
              </span>
              <button
                type="button"
                onClick={handleCopyText}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedText ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedText ? 'Copied' : 'Copy text'}</span>
              </button>
            </div>
            <pre className="w-full max-h-80 overflow-auto rounded-xl bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] p-4 font-mono text-[13px] leading-relaxed text-[#111827] dark:text-[#F1F5F9] whitespace-pre-wrap break-words select-all">
              {clip.text}
            </pre>
          </div>
        )}

        {clip.files.length > 0 && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                Attached files ({clip.files.length})
              </span>
              {!clip.burned && !isExpired && clip.downloadToken && (
                <button
                  type="button"
                  disabled={burning}
                  onClick={handleWipeNow}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#B91C1C] dark:text-[#F87171] hover:underline whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Flame className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{burning ? 'Wiping...' : 'Wipe now'}</span>
                </button>
              )}
            </div>

            <ul className="divide-y divide-[#ECEFF3] dark:divide-[#1E2738] border-y border-[#ECEFF3] dark:border-[#1E2738]">
              {clip.files.map((file) => {
                const blocked = clip.burned || isExpired || (clip.burnAfterRead && file.downloaded);
                return (
                  <li
                    key={file.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="min-w-0 flex items-center gap-3 flex-1">
                      <span className="font-mono text-[11px] font-medium text-[#556171] dark:text-[#94A3B8] w-12 shrink-0">
                        {shortFileLabel(file.mimeType, file.name)}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9] truncate">
                          {file.name}
                        </p>
                        <p className="text-xs text-[#6B7280] dark:text-[#8290A5] font-mono tabular-nums">
                          {formatBytes(file.size)}
                          {file.downloaded ? ' · Downloaded' : ''}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={blocked || downloadingId === file.id}
                      onClick={() => handleDownloadFile(file.id, file.name)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#0F141F] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>
                        {downloadingId === file.id
                          ? 'Decrypting...'
                          : blocked && file.downloaded
                            ? 'Downloaded'
                            : blocked
                              ? 'Unavailable'
                              : 'Download'}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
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
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="p-6 sm:p-10 flex flex-col items-center text-center">
      <h2 className="text-lg font-semibold text-[#111827] dark:text-[#F1F5F9]">Enter 6-digit code</h2>
      <p className="mt-1.5 text-sm text-[#556171] dark:text-[#94A3B8] max-w-sm">
        Type or paste the unique number shown on your other device to decrypt and retrieve your drop.
      </p>

      <div className="mt-8">
        <CodeInput
          value={code}
          onChange={(next) => {
            setCode(next);
            if (error) setError(null);
          }}
          onComplete={(completeCode) => {
            if (!loading) {
              fetchClip(completeCode);
            }
          }}
          disabled={loading}
        />
      </div>

      {error && (
        <div
          role="alert"
          className="mt-6 w-full max-w-md flex items-start justify-center gap-2 px-3.5 py-2.5 rounded-lg bg-[#FEF2F2] dark:bg-[#2A1215] border border-[#FECACA] dark:border-[#7F1D1D] text-xs text-[#991B1B] dark:text-[#FCA5A5] text-left"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <button
        type="submit"
        disabled={loading || code.length !== 6}
        className="mt-7 inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Search className="w-4 h-4" aria-hidden="true" />
        <span>{loading ? 'Decrypting...' : 'Retrieve drop'}</span>
      </button>

      <p className="mt-4 text-xs text-[#6B7280] dark:text-[#8290A5]">
        Codes expire automatically between 60 and 300 seconds after creation.
      </p>
    </form>
  );
}
