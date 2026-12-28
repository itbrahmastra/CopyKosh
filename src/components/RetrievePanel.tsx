import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  Copy,
  Download,
  Flame,
  KeyRound,
  LockOpen,
  Search,
} from 'lucide-react';
import {
  decryptFileBlob,
  decryptTextFromBase64Url,
  derivePassphraseKey,
  importLinkKey,
  type AppKey,
} from '../crypto';
import { CodeInput } from './CodeInput';
import {
  apiUrl,
  formatBytes,
  formatCountdown,
  parseJsonResponse,
  shortFileLabel,
  type CodeLength,
  type RetrievedClip,
} from '../types';

interface RetrievePanelProps {
  defaultCodeLength?: CodeLength;
  initialCode?: string | null;
  initialLinkKey?: string | null;
  onInitialCodeConsumed?: () => void;
  onClipWiped?: (code: string) => void;
}

export function RetrievePanel({
  defaultCodeLength = 6,
  initialCode,
  initialLinkKey,
  onInitialCodeConsumed,
  onClipWiped,
}: RetrievePanelProps) {
  const [codeLength, setCodeLength] = useState<CodeLength>(defaultCodeLength);
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [burning, setBurning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clip, setClip] = useState<RetrievedClip | null>(null);
  const [decryptedText, setDecryptedText] = useState<string>('');
  const [unlockKey, setUnlockKey] = useState<AppKey | null>(null);
  const [needsUnlock, setNeedsUnlock] = useState(false);
  const [unlockInput, setUnlockInput] = useState('');
  const [copiedText, setCopiedText] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const applyUnlock = useCallback(async (targetClip: RetrievedClip, key: AppKey) => {
    let plainText = '';
    if (targetClip.hasText) {
      plainText = await decryptTextFromBase64Url(targetClip.text, key);
    }
    setDecryptedText(plainText);
    setUnlockKey(key);
    setNeedsUnlock(false);
    setUnlockInput('');
  }, []);

  const fetchClip = useCallback(
    async (rawCode: string, linkKeyOverride?: string | null) => {
      const cleaned = rawCode.replace(/\D/g, '').slice(0, 8);
      if (cleaned.length !== 6 && cleaned.length !== 8) {
        setError('Enter a valid 6-digit or 8-digit code to retrieve a drop.');
        return;
      }

      setLoading(true);
      setError(null);
      setCopiedText(false);
      setUnlockKey(null);
      setDecryptedText('');
      setNeedsUnlock(false);

      try {
        const response = await fetch(apiUrl('/api/clips/retrieve'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: cleaned }),
        });
        const parsed = await parseJsonResponse<RetrievedClip>(
          response,
          'Could not find a drop for that number.',
        );
        if (!parsed.ok || !parsed.data) {
          throw new Error(parsed.error || 'Could not find a drop for that number.');
        }

        const loaded = parsed.data;
        setClip(loaded);
        setNowMs(Date.now());
        if (loaded.burned && onClipWiped) {
          onClipWiped(loaded.code);
        }

        if (loaded.e2eeMode === 'none') {
          setDecryptedText(loaded.text);
          setNeedsUnlock(false);
        } else if (loaded.e2eeMode === 'link-key') {
          const candidate = (linkKeyOverride || '').trim();
          if (candidate) {
            try {
              const imported = await importLinkKey(candidate);
              await applyUnlock(loaded, imported);
            } catch {
              setNeedsUnlock(true);
              setError('The link decryption key was invalid or incomplete.');
            }
          } else {
            setNeedsUnlock(true);
          }
        } else if (loaded.e2eeMode === 'passphrase') {
          setNeedsUnlock(true);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to retrieve clipboard drop.');
      } finally {
        setLoading(false);
      }
    },
    [applyUnlock, onClipWiped],
  );

  useEffect(() => {
    if (!initialCode) return;
    const cleaned = initialCode.replace(/\D/g, '').slice(0, 8);
    if (cleaned.length === 6 || cleaned.length === 8) {
      setCodeLength(cleaned.length === 8 ? 8 : 6);
      setCode(cleaned);
      fetchClip(cleaned, initialLinkKey);
    }
    if (onInitialCodeConsumed) {
      onInitialCodeConsumed();
    }
  }, [initialCode, initialLinkKey, fetchClip, onInitialCodeConsumed]);

  useEffect(() => {
    if (!clip || clip.burned) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [clip]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    fetchClip(code);
  };

  const handleUnlockSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!clip || !unlockInput.trim()) return;
    setUnlocking(true);
    setError(null);
    try {
      let key: AppKey;
      if (clip.e2eeMode === 'passphrase') {
        if (!clip.e2eeSalt) throw new Error('Missing encryption salt.');
        const derived = await derivePassphraseKey(unlockInput, clip.e2eeSalt);
        key = derived.key;
      } else {
        key = await importLinkKey(unlockInput);
      }
      await applyUnlock(clip, key);
    } catch {
      setError(
        clip.e2eeMode === 'passphrase'
          ? 'Incorrect passphrase. Please try again.'
          : 'Invalid decryption key. Check the full link or QR code.',
      );
    } finally {
      setUnlocking(false);
    }
  };

  const handleCopyText = async () => {
    if (!decryptedText) return;
    try {
      await navigator.clipboard.writeText(decryptedText);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 1800);
    } catch {
      setError('Clipboard permission was denied. Select the text and copy manually.');
    }
  };

  const handleDownloadFile = async (fileId: string, fallbackName: string, mimeType: string) => {
    if (!clip) return;
    if (clip.e2eeMode !== 'none' && !unlockKey) {
      setError('Unlock this drop with its passphrase or key before downloading files.');
      return;
    }

    setDownloadingId(fileId);
    setError(null);
    try {
      const response = await fetch(apiUrl('/api/clips/download'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: clip.code,
          fileId,
          downloadToken: clip.downloadToken || undefined,
        }),
      });
      if (!response.ok) {
        const parsed = await parseJsonResponse<{ error?: string }>(
          response,
          'File could not be downloaded.',
        );
        throw new Error(parsed.error || 'File could not be downloaded.');
      }

      const rawBlob = await response.blob();
      const burnedHeader = response.headers.get('X-Burned') === 'true';
      if (burnedHeader && onClipWiped) {
        onClipWiped(clip.code);
      }
      const outputBlob =
        clip.e2eeMode !== 'none' && unlockKey
          ? await decryptFileBlob(rawBlob, unlockKey, mimeType)
          : rawBlob;

      const objectUrl = URL.createObjectURL(outputBlob);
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
      setError(err instanceof Error ? err.message : 'Unable to download or decrypt file.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleWipeNow = async () => {
    if (!clip?.downloadToken) return;
    setBurning(true);
    setError(null);
    try {
      const response = await fetch(apiUrl('/api/clips/burn'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: clip.code,
          downloadToken: clip.downloadToken,
        }),
      });
      if (!response.ok && response.status !== 404) {
        const parsed = await parseJsonResponse<{ error?: string }>(
          response,
          'Unable to wipe drop.',
        );
        throw new Error(parsed.error || 'Unable to wipe drop.');
      }
      setClip((prev) => (prev ? { ...prev, burned: true } : prev));
      if (onClipWiped) {
        onClipWiped(clip.code);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to wipe drop.');
    } finally {
      setBurning(false);
    }
  };

  const handleReset = () => {
    setClip(null);
    setCode('');
    setDecryptedText('');
    setUnlockKey(null);
    setNeedsUnlock(false);
    setUnlockInput('');
    setError(null);
    setCopiedText(false);
  };

  if (clip) {
    const remainingSeconds = clip.burned
      ? 0
      : Math.max(0, Math.ceil((clip.expiresAt - nowMs) / 1000));
    const isExpired = !clip.burned && remainingSeconds <= 0;
    const isExpiringSoon = !clip.burned && !isExpired && remainingSeconds <= 60;
    const lineCount = decryptedText ? decryptedText.split(/\r?\n/).length : 0;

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
            {clip.e2eeMode !== 'none' && (
              <>
                <span aria-hidden="true">·</span>
                <span>End-to-end encrypted</span>
              </>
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

        {/* Single-use burn warning banner for drops with files */}
        {clip.burnAfterRead && !clip.burned && !isExpired && clip.files.length > 0 && (
          <div className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-lg bg-[#FFFBEB] dark:bg-[#291F09] border border-[#FDE68A] dark:border-[#78350F] text-xs text-[#92400E] dark:text-[#FCD34D]">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              Single-use drop: save the text before closing, and downloading all attached files will
              permanently wipe this drop from the server.
            </span>
          </div>
        )}

        {needsUnlock ? (
          <form onSubmit={handleUnlockSubmit} className="py-4 space-y-4 max-w-md mx-auto text-center">
            <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#60A5FA]">
              <KeyRound className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-[#111827] dark:text-[#F1F5F9]">
                {clip.e2eeMode === 'passphrase'
                  ? 'Enter passphrase to decrypt'
                  : 'Enter link decryption key'}
              </h3>
              <p className="mt-1 text-xs text-[#556171] dark:text-[#94A3B8]">
                {clip.e2eeMode === 'passphrase'
                  ? 'Decryption happens locally in your browser. The server never saw your passphrase.'
                  : 'This drop was encrypted client-side. Scan the QR code or paste the key copied from the sender.'}
              </p>
            </div>
            <input
              type={clip.e2eeMode === 'passphrase' ? 'password' : 'text'}
              value={unlockInput}
              onChange={(e) => {
                setUnlockInput(e.target.value);
                if (error) setError(null);
              }}
              placeholder={
                clip.e2eeMode === 'passphrase' ? 'Passphrase or PIN' : 'Paste base64url key'
              }
              autoFocus
              className="w-full rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#CBD3DE] dark:border-[#2E3B52] px-3.5 py-2.5 text-sm font-mono text-[#111827] dark:text-[#F1F5F9] placeholder:text-[#8692A2] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
            />
            <button
              type="submit"
              disabled={unlocking || !unlockInput.trim()}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-sm font-medium transition-colors cursor-pointer disabled:opacity-50"
            >
              <LockOpen className="w-4 h-4" aria-hidden="true" />
              <span>{unlocking ? 'Decrypting...' : 'Decrypt drop'}</span>
            </button>
          </form>
        ) : (
          <>
            {clip.hasText && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                    Decrypted text ·{' '}
                    <span className="font-mono tabular-nums">
                      {lineCount} line{lineCount === 1 ? '' : 's'}
                    </span>{' '}
                    ·{' '}
                    <span className="font-mono tabular-nums">
                      {decryptedText.length.toLocaleString()} chars
                    </span>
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
                  {decryptedText}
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
                    const blocked =
                      clip.burned || isExpired || (clip.burnAfterRead && file.downloaded);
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
                          onClick={() => handleDownloadFile(file.id, file.name, file.mimeType)}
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
          </>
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
      <h2 className="text-lg font-semibold text-[#111827] dark:text-[#F1F5F9]">
        Enter {codeLength}-digit code
      </h2>
      <p className="mt-1.5 text-sm text-[#556171] dark:text-[#94A3B8] max-w-sm">
        Type or paste the unique number shown on your other device to decrypt and retrieve your drop.
      </p>

      <div className="mt-5 inline-flex items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F]">
        {([6, 8] as const).map((len) => (
          <button
            key={len}
            type="button"
            onClick={() => {
              setCodeLength(len);
              setCode((prev) => prev.slice(0, len));
              setError(null);
            }}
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

      <div className="mt-6">
        <CodeInput
          value={code}
          length={codeLength}
          onChange={(next) => {
            setCode(next);
            if (error) setError(null);
          }}
          onDetectedLength={(len) => setCodeLength(len)}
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
        disabled={loading || code.length !== codeLength}
        className="mt-7 inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Search className="w-4 h-4" aria-hidden="true" />
        <span>{loading ? 'Decrypting...' : 'Retrieve drop'}</span>
      </button>

      <p className="mt-4 text-xs text-[#6B7280] dark:text-[#8290A5]">
        Repeated invalid lookups trigger automatic exponential cooldown protection.
      </p>
    </form>
  );
}
