import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FileUp,
  KeyRound,
  Link2,
  LogOut,
  Radio,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  decryptFileBlob,
  decryptTextFromBase64Url,
  encryptFile,
  encryptTextToBase64Url,
  generateLinkKey,
  importLinkKey,
  type AppKey,
} from '../crypto';
import { CodeInput } from './CodeInput';
import { QrCodeDisplay } from './QrCodeDisplay';
import {
  apiUrl,
  formatBytes,
  formatCountdown,
  getBasePath,
  parseJsonResponse,
  shortFileLabel,
  type CodeLength,
  type ServerConfig,
} from '../types';

interface LiveRoomPanelProps {
  config: ServerConfig;
  initialRoomCode?: string | null;
  initialRoomKey?: string | null;
  onInitialRoomConsumed?: () => void;
}

interface RawRoomItem {
  id: string;
  kind: 'text' | 'file';
  senderLabel: string;
  createdAt: number;
  cipherText?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
}

interface DecryptedRoomItem {
  id: string;
  kind: 'text' | 'file';
  senderLabel: string;
  createdAt: number;
  text?: string;
  decryptFailed?: boolean;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
}

interface ActiveRoomSession {
  code: string;
  formattedCode: string;
  codeLength: CodeLength;
  roomKey: string;
  ownerToken: string | null;
  expiresAt: number;
  ttlSeconds: number;
}

const ROOM_TTL_OPTIONS = [
  { seconds: 300, label: '5 min' },
  { seconds: 900, label: '15 min' },
  { seconds: 1800, label: '30 min' },
];

function guessDeviceLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/iPhone|Android.*Mobile/i.test(ua)) return 'Phone';
  if (/iPad|Tablet/i.test(ua)) return 'Tablet';
  if (/Mac/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Device';
}

function makeItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `${Date.now()}${Math.random().toString(36).slice(2, 10)}`;
}

export function LiveRoomPanel({
  config,
  initialRoomCode,
  initialRoomKey,
  onInitialRoomConsumed,
}: LiveRoomPanelProps) {
  const [deviceLabel, setDeviceLabel] = useState(guessDeviceLabel);
  const [newRoomTtl, setNewRoomTtl] = useState(config.defaultRoomTtl || 900);
  const [joinCodeLength, setJoinCodeLength] = useState<CodeLength>(config.defaultCodeLength || 6);
  const [joinCode, setJoinCode] = useState('');
  const [joinKeyInput, setJoinKeyInput] = useState('');
  const [accessTokenInput, setAccessTokenInput] = useState('');
  const [creating, setCreating] = useState(false);
  const [joining, setJoining] = useState(false);
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [session, setSession] = useState<ActiveRoomSession | null>(null);
  const [cryptoKey, setCryptoKey] = useState<AppKey | null>(null);
  const [wsState, setWsState] = useState<'connecting' | 'connected' | 'reconnecting' | 'closed'>('closed');
  const [peerCount, setPeerCount] = useState(1);
  const [items, setItems] = useState<DecryptedRoomItem[]>([]);
  const [showQr, setShowQr] = useState(true);
  const [draftText, setDraftText] = useState('');
  const [sendingText, setSendingText] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const wsRef = useRef<WebSocket | null>(null);
  const cryptoKeyRef = useRef<AppKey | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const manualLeaveRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pasteCounterRef = useRef(1);

  useEffect(() => {
    cryptoKeyRef.current = cryptoKey;
  }, [cryptoKey]);

  const decryptItem = useCallback(async (raw: RawRoomItem, key: AppKey): Promise<DecryptedRoomItem> => {
    if (raw.kind === 'file') {
      return {
        id: raw.id,
        kind: 'file',
        senderLabel: raw.senderLabel,
        createdAt: raw.createdAt,
        fileName: raw.fileName || 'file.bin',
        mimeType: raw.mimeType || 'application/octet-stream',
        fileSize: raw.fileSize || 0,
      };
    }

    if (!raw.cipherText) {
      return {
        id: raw.id,
        kind: 'text',
        senderLabel: raw.senderLabel,
        createdAt: raw.createdAt,
        text: '',
      };
    }

    try {
      const plain = await decryptTextFromBase64Url(raw.cipherText, key);
      return {
        id: raw.id,
        kind: 'text',
        senderLabel: raw.senderLabel,
        createdAt: raw.createdAt,
        text: plain,
      };
    } catch {
      return {
        id: raw.id,
        kind: 'text',
        senderLabel: raw.senderLabel,
        createdAt: raw.createdAt,
        decryptFailed: true,
      };
    }
  }, []);

  const cleanupSocket = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      const socket = wsRef.current;
      wsRef.current = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
    }
  }, []);

  const leaveLocally = useCallback(
    (reasonMessage?: string) => {
      manualLeaveRef.current = true;
      cleanupSocket();
      setSession(null);
      setCryptoKey(null);
      setItems([]);
      setPeerCount(1);
      setWsState('closed');
      setDraftText('');
      if (reasonMessage) {
        setNotice(reasonMessage);
      }
    },
    [cleanupSocket],
  );

  // Connect WebSocket with auto-reconnect and full idempotent sync.
  useEffect(() => {
    if (!session || !cryptoKey) return;
    manualLeaveRef.current = false;
    let attempt = 0;
    let cancelled = false;

    const connect = () => {
      if (cancelled || manualLeaveRef.current) return;
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}${getBasePath()}/api/ws/room`;
      setWsState(attempt === 0 ? 'connecting' : 'reconnecting');

      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        attempt = 0;
        setWsState('connected');
        socket.send(JSON.stringify({ type: 'room:join', code: session.code }));
      };

      socket.onmessage = async (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'room:init') {
          if (typeof msg.peerCount === 'number') setPeerCount(msg.peerCount);
          if (typeof msg.expiresAt === 'number') {
            setSession((prev) => (prev ? { ...prev, expiresAt: msg.expiresAt as number } : prev));
          }
          const rawItems = Array.isArray(msg.items) ? (msg.items as RawRoomItem[]) : [];
          const activeKey = cryptoKeyRef.current;
          if (!activeKey) return;
          const decoded = await Promise.all(rawItems.map((r) => decryptItem(r, activeKey)));
          // Newest first, deduplicated by id.
          const seen = new Set<string>();
          const unique: DecryptedRoomItem[] = [];
          for (let i = decoded.length - 1; i >= 0; i -= 1) {
            if (!seen.has(decoded[i].id)) {
              seen.add(decoded[i].id);
              unique.push(decoded[i]);
            }
          }
          setItems(unique);
          return;
        }

        if (msg.type === 'room:presence') {
          if (typeof msg.peerCount === 'number') {
            setPeerCount(msg.peerCount);
            if (msg.peerCount >= 2) {
              setShowQr(false);
            }
          }
          return;
        }

        if (msg.type === 'item:created' && msg.item) {
          const activeKey = cryptoKeyRef.current;
          if (!activeKey) return;
          const decoded = await decryptItem(msg.item as RawRoomItem, activeKey);
          setItems((prev) => {
            if (prev.some((existing) => existing.id === decoded.id)) return prev;
            return [decoded, ...prev];
          });
          return;
        }

        if (msg.type === 'item:deleted' && typeof msg.id === 'string') {
          setItems((prev) => prev.filter((item) => item.id !== msg.id));
          return;
        }

        if (msg.type === 'room:closed') {
          const reason =
            msg.reason === 'ended'
              ? 'This live room was ended by its host and wiped.'
              : 'This live room expired and all messages were wiped.';
          leaveLocally(reason);
          return;
        }

        if (msg.type === 'room:error') {
          if (msg.code === 'ROOM_NOT_FOUND') {
            leaveLocally('Room not found or has expired.');
          } else if (typeof msg.error === 'string') {
            setError(msg.error);
          }
        }
      };

      socket.onclose = () => {
        if (cancelled || manualLeaveRef.current) return;
        setWsState('reconnecting');
        const delay = Math.min(8000, 1000 * Math.pow(2, attempt));
        attempt += 1;
        reconnectTimerRef.current = window.setTimeout(connect, delay);
      };

      socket.onerror = () => {
        // onclose will trigger reconnection backoff.
      };
    };

    connect();

    return () => {
      cancelled = true;
      cleanupSocket();
    };
  }, [session?.code, cryptoKey, decryptItem, cleanupSocket, leaveLocally]);

  useEffect(() => {
    if (!session) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [session]);

  const joinRoomWithParams = useCallback(
    async (rawCode: string, rawKey: string) => {
      const cleanedCode = rawCode.replace(/\D/g, '').slice(0, 8);
      const cleanedKey = rawKey.trim();
      if (cleanedCode.length !== 6 && cleanedCode.length !== 8) {
        setError('Enter a valid 6- or 8-digit room code.');
        return;
      }
      if (!cleanedKey) {
        setError('Enter the room decryption key (or scan the pairing QR code).');
        return;
      }

      setJoining(true);
      setError(null);
      setNotice(null);
      try {
        const imported = await importLinkKey(cleanedKey);
        const res = await fetch(apiUrl('/api/rooms/check'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: cleanedCode }),
        });
        const parsed = await parseJsonResponse<{
          code: string;
          formattedCode: string;
          codeLength: CodeLength;
          expiresAt: number;
          ttlSeconds: number;
          peerCount: number;
        }>(res, 'Could not join live room.');
        if (!parsed.ok || !parsed.data) {
          throw new Error(parsed.error || 'Room not found or expired.');
        }

        setCryptoKey(imported);
        setShowQr(false);
        setSession({
          code: parsed.data.code,
          formattedCode: parsed.data.formattedCode,
          codeLength: parsed.data.codeLength,
          roomKey: cleanedKey,
          ownerToken: null,
          expiresAt: parsed.data.expiresAt,
          ttlSeconds: parsed.data.ttlSeconds,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to join room.');
      } finally {
        setJoining(false);
      }
    },
    [],
  );

  // Auto-join when opened from a room pairing QR code (?room=...#rk=...).
  useEffect(() => {
    if (!initialRoomCode) return;
    const cleaned = initialRoomCode.replace(/\D/g, '').slice(0, 8);
    if (cleaned.length === 6 || cleaned.length === 8) {
      setJoinCodeLength(cleaned.length === 8 ? 8 : 6);
      setJoinCode(cleaned);
      if (initialRoomKey) {
        setJoinKeyInput(initialRoomKey);
        joinRoomWithParams(cleaned, initialRoomKey);
      } else {
        setNotice('Paste the room decryption key to finish joining.');
      }
    }
    if (onInitialRoomConsumed) onInitialRoomConsumed();
  }, [initialRoomCode, initialRoomKey, joinRoomWithParams, onInitialRoomConsumed]);

  const handleStartRoom = async () => {
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const { key, exportedKey } = await generateLinkKey();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.requiresAccessToken && accessTokenInput.trim()) {
        headers.Authorization = `Bearer ${accessTokenInput.trim()}`;
      }
      const res = await fetch(apiUrl('/api/rooms'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ ttlSeconds: newRoomTtl, codeLength: joinCodeLength }),
      });
      const parsed = await parseJsonResponse<{
        code: string;
        formattedCode: string;
        codeLength: CodeLength;
        ownerToken: string;
        expiresAt: number;
        ttlSeconds: number;
      }>(res, 'Could not start live sync room.');
      if (!parsed.ok || !parsed.data) {
        throw new Error(parsed.error || 'Could not start live sync room.');
      }

      setCryptoKey(key);
      setShowQr(true);
      setSession({
        code: parsed.data.code,
        formattedCode: parsed.data.formattedCode,
        codeLength: parsed.data.codeLength,
        roomKey: exportedKey,
        ownerToken: parsed.data.ownerToken,
        expiresAt: parsed.data.expiresAt,
        ttlSeconds: parsed.data.ttlSeconds,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start live sync room.');
    } finally {
      setCreating(false);
    }
  };

  const handleEndRoom = async () => {
    if (!session) return;
    if (!session.ownerToken) {
      leaveLocally();
      return;
    }
    setEnding(true);
    setError(null);
    try {
      await fetch(apiUrl(`/api/rooms/${session.code}`), {
        method: 'DELETE',
        headers: { 'X-Room-Owner-Token': session.ownerToken },
      });
      leaveLocally('Live room ended and all data was wiped.');
    } catch {
      leaveLocally();
    } finally {
      setEnding(false);
    }
  };

  const sendEncryptedText = async () => {
    if (!session || !cryptoKey || !draftText.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return;
    }
    setSendingText(true);
    setError(null);
    try {
      const cipherText = await encryptTextToBase64Url(draftText, cryptoKey);
      const id = makeItemId();
      wsRef.current.send(
        JSON.stringify({
          type: 'item:create',
          id,
          senderLabel: deviceLabel.trim() || 'Device',
          cipherText,
        }),
      );
      setDraftText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to encrypt message.');
    } finally {
      setSendingText(false);
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendEncryptedText();
    }
  };

  const uploadRoomFile = async (file: File) => {
    if (!session || !cryptoKey) return;
    const maxBytes = config.maxRoomFileMb * 1024 * 1024;
    if (file.size > maxBytes) {
      setError(`Live room files must be ${config.maxRoomFileMb} MB or smaller.`);
      return;
    }

    setUploadingFile(true);
    setError(null);
    try {
      const encrypted = await encryptFile(file, cryptoKey);
      const formData = new FormData();
      formData.append('id', makeItemId());
      formData.append('fileName', file.name);
      formData.append('mimeType', file.type || 'application/octet-stream');
      formData.append('senderLabel', deviceLabel.trim() || 'Device');
      formData.append('file', encrypted);

      const res = await fetch(apiUrl(`/api/rooms/${session.code}/files`), {
        method: 'POST',
        body: formData,
      });
      const parsed = await parseJsonResponse<{ item?: RawRoomItem }>(res, 'File upload failed.');
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Unable to upload file to room.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to encrypt and upload file.');
    } finally {
      setUploadingFile(false);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) uploadRoomFile(file);
    e.target.value = '';
  };

  const handleComposerPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const itemsList = e.clipboardData?.items;
    if (!itemsList) return;
    for (let i = 0; i < itemsList.length; i += 1) {
      const item = itemsList[i];
      if (item.kind === 'file') {
        const blob = item.getAsFile();
        if (blob) {
          const ext = blob.type.includes('/') ? blob.type.split('/')[1].split('+')[0] : 'bin';
          const count = pasteCounterRef.current;
          pasteCounterRef.current += 1;
          const named =
            blob.name && blob.name !== 'image.png'
              ? blob
              : new File([blob], `pasted-image-${count}.${ext}`, { type: blob.type || 'application/octet-stream' });
          uploadRoomFile(named);
          break;
        }
      }
    }
  };

  const handleDownloadRoomFile = async (item: DecryptedRoomItem) => {
    if (!session || !cryptoKey) return;
    setDownloadingId(item.id);
    setError(null);
    try {
      const res = await fetch(apiUrl(`/api/rooms/${session.code}/files/${item.id}`), {
        method: 'POST',
      });
      if (!res.ok) {
        const parsed = await parseJsonResponse(res, 'File no longer available.');
        throw new Error(parsed.error || 'File no longer available.');
      }
      const rawBlob = await res.blob();
      const plainBlob = await decryptFileBlob(rawBlob, cryptoKey, item.mimeType || 'application/octet-stream');
      const url = URL.createObjectURL(plainBlob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = item.fileName || 'file.bin';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to decrypt room file.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDeleteItem = (id: string) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'item:delete', id }));
    }
  };

  const copyValue = async (val: string, token: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedId(token);
      window.setTimeout(() => setCopiedId((cur) => (cur === token ? null : cur)), 1800);
    } catch {
      setError('Clipboard permission was denied. Please copy manually.');
    }
  };

  const baseOrigin = config.publicUrl
    ? config.publicUrl.replace(/\/+$/, '')
    : `${window.location.origin}${getBasePath()}`;

  if (session) {
    const remainingSeconds = Math.max(0, Math.ceil((session.expiresAt - nowMs) / 1000));
    const roomShareUrl = `${baseOrigin}/?room=${session.code}#rk=${encodeURIComponent(session.roomKey)}`;

    return (
      <div className="divide-y divide-[#ECEFF3] dark:divide-[#1E2738]">
        {/* Active room header */}
        <div className="p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-mono tabular-nums text-2xl font-semibold tracking-[0.05em] text-[#111827] dark:text-[#F1F5F9] select-all">
                {session.formattedCode}
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                <Users className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="font-mono tabular-nums">{peerCount}</span> connected
              </span>
              <span aria-hidden="true" className="text-[#CBD3DE] dark:text-[#2E3B52]">·</span>
              <span className="inline-flex items-center gap-1 text-xs font-mono tabular-nums text-[#556171] dark:text-[#94A3B8]">
                <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                {formatCountdown(remainingSeconds)}
              </span>
              <span aria-hidden="true" className="text-[#CBD3DE] dark:text-[#2E3B52]">·</span>
              <span
                className={`inline-flex items-center gap-1 text-xs font-medium ${
                  wsState === 'connected'
                    ? 'text-[#15803D] dark:text-[#4ADE80]'
                    : 'text-[#B45309] dark:text-[#FBBF24]'
                }`}
              >
                <Radio className="w-3.5 h-3.5" aria-hidden="true" />
                {wsState === 'connected' ? 'Live' : 'Reconnecting...'}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowQr((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9] hover:bg-[#ECEFF3] dark:hover:bg-[#1A2232] transition-colors cursor-pointer"
              >
                {showQr ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                <span>{showQr ? 'Hide QR' : 'Pair device'}</span>
              </button>
              <button
                type="button"
                disabled={ending}
                onClick={handleEndRoom}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-[#B91C1C] dark:text-[#F87171] hover:bg-[#FEF2F2] dark:hover:bg-[#2A1215] transition-colors cursor-pointer disabled:opacity-50"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>{session.ownerToken ? (ending ? 'Ending...' : 'End room') : 'Leave'}</span>
              </button>
            </div>
          </div>

          {showQr && (
            <div className="pt-4 border-t border-[#ECEFF3] dark:border-[#1E2738] flex flex-col sm:flex-row items-center gap-6">
              <QrCodeDisplay
                value={roomShareUrl}
                size={152}
                downloadName={`copykosh-room-${session.code}.png`}
              />
              <div className="flex-1 min-w-0 space-y-3 text-center sm:text-left">
                <div>
                  <p className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9]">
                    Scan on your phone or second device
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-[#556171] dark:text-[#94A3B8]">
                    End-to-end encrypted in the browser. The room key stays inside the QR link
                    fragment (<code className="font-mono text-[11px]">#rk=</code>) and never touches
                    the server.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
                  <button
                    type="button"
                    onClick={() => copyValue(roomShareUrl, 'room-link')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-xs font-medium transition-colors cursor-pointer"
                  >
                    {copiedId === 'room-link' ? <Check className="w-3.5 h-3.5" /> : <Link2 className="w-3.5 h-3.5" />}
                    <span>{copiedId === 'room-link' ? 'Link copied' : 'Copy pairing link'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => copyValue(session.roomKey, 'room-key')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#0F141F] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-xs font-medium transition-colors cursor-pointer"
                  >
                    {copiedId === 'room-key' ? <Check className="w-3.5 h-3.5 text-[#15803D] dark:text-[#4ADE80]" /> : <KeyRound className="w-3.5 h-3.5" />}
                    <span>{copiedId === 'room-key' ? 'Key copied' : 'Copy room key'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Two-way composer */}
        <div className="p-6 space-y-3 bg-[#F9FAFB] dark:bg-[#0F141F]/60">
          <textarea
            rows={2}
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            onPaste={handleComposerPaste}
            placeholder="Type, paste text, or Ctrl+V a screenshot to push live (Ctrl+Enter to send)..."
            className="w-full rounded-xl bg-white dark:bg-[#131926] border border-[#DCE2EA] dark:border-[#2E3B52] px-3.5 py-2.5 text-sm font-mono text-[#111827] dark:text-[#F1F5F9] placeholder:text-[#8692A2] dark:placeholder:text-[#5B6B82] resize-y focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={uploadingFile}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#131926] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
              >
                <FileUp className="w-3.5 h-3.5" />
                <span>{uploadingFile ? 'Encrypting file...' : `Attach file (max ${config.maxRoomFileMb} MB)`}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileChange}
                className="sr-only"
              />
            </div>

            <button
              type="button"
              disabled={sendingText || !draftText.trim() || wsState !== 'connected'}
              onClick={sendEncryptedText}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{sendingText ? 'Sending...' : 'Send live'}</span>
            </button>
          </div>

          {error && (
            <div role="alert" className="flex items-start gap-2 text-xs text-[#B91C1C] dark:text-[#F87171]">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
        </div>

        {/* Live synced stream */}
        <div className="p-6">
          {items.length === 0 ? (
            <p className="py-6 text-center text-xs text-[#6B7280] dark:text-[#8290A5]">
              Nothing pushed yet. Anything you send from this device or a paired device appears here
              instantly.
            </p>
          ) : (
            <ul className="divide-y divide-[#ECEFF3] dark:divide-[#1E2738]">
              {items.map((item) => (
                <li key={item.id} className="py-4 first:pt-0 last:pb-0 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-[#6B7280] dark:text-[#8290A5]">
                    <span>
                      <span className="font-medium text-[#111827] dark:text-[#F1F5F9]">
                        {item.senderLabel}
                      </span>{' '}
                      ·{' '}
                      <span className="font-mono tabular-nums">
                        {new Date(item.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleDeleteItem(item.id)}
                      aria-label="Remove item from room"
                      className="p-1 rounded text-[#6B7280] dark:text-[#8290A5] hover:text-[#B91C1C] dark:hover:text-[#F87171] hover:bg-[#FEF2F2] dark:hover:bg-[#2A1215] transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {item.kind === 'text' ? (
                    item.decryptFailed ? (
                      <p className="text-xs text-[#B91C1C] dark:text-[#F87171]">
                        Unable to decrypt this message with the current room key.
                      </p>
                    ) : (
                      <div className="flex items-start justify-between gap-3">
                        <pre className="flex-1 min-w-0 rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] p-3 font-mono text-[13px] leading-relaxed text-[#111827] dark:text-[#F1F5F9] whitespace-pre-wrap break-words max-h-56 overflow-auto select-all">
                          {item.text}
                        </pre>
                        <button
                          type="button"
                          onClick={() => copyValue(item.text || '', `msg:${item.id}`)}
                          className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#0F141F] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-xs font-medium text-[#111827] dark:text-[#F1F5F9] transition-colors cursor-pointer"
                        >
                          {copiedId === `msg:${item.id}` ? (
                            <Check className="w-3.5 h-3.5 text-[#15803D] dark:text-[#4ADE80]" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          <span>{copiedId === `msg:${item.id}` ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    )
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-3.5 py-2.5">
                      <div className="min-w-0 flex items-center gap-3">
                        <span className="font-mono text-[11px] font-medium text-[#556171] dark:text-[#94A3B8] w-11 shrink-0">
                          {shortFileLabel(item.mimeType || '', item.fileName || '')}
                        </span>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#111827] dark:text-[#F1F5F9] truncate">
                            {item.fileName}
                          </p>
                          <p className="text-xs font-mono tabular-nums text-[#6B7280] dark:text-[#8290A5]">
                            {formatBytes(item.fileSize || 0)}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={downloadingId === item.id}
                        onClick={() => handleDownloadRoomFile(item)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#131926] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-xs font-medium text-[#111827] dark:text-[#F1F5F9] transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{downloadingId === item.id ? 'Decrypting...' : 'Download'}</span>
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 sm:p-8 space-y-8">
      {notice && (
        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-[#F0F9FF] dark:bg-[#0C223B] border border-[#BAE6FD] dark:border-[#1E3A5F] text-xs text-[#0369A1] dark:text-[#7DD3FC]">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice" className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Start a new paired room */}
      <div className="space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[#111827] dark:text-[#F1F5F9]">
            Start a two-way live sync room
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[#556171] dark:text-[#94A3B8]">
            Pair your laptop and phone once over an end-to-end encrypted WebSocket session. Push
            text, screenshots, and files both ways in real time without generating new codes.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="device-label" className="block text-xs font-medium text-[#556171] dark:text-[#94A3B8] mb-1.5">
              Device label
            </label>
            <input
              id="device-label"
              type="text"
              maxLength={24}
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              placeholder="Laptop, Phone..."
              className="w-full rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-3 py-2 text-sm text-[#111827] dark:text-[#F1F5F9] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
            />
          </div>

          <div>
            <span className="block text-xs font-medium text-[#556171] dark:text-[#94A3B8] mb-1.5">
              Session lifetime
            </span>
            <div className="inline-flex w-full items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F]">
              {ROOM_TTL_OPTIONS.map((opt) => (
                <button
                  key={opt.seconds}
                  type="button"
                  onClick={() => setNewRoomTtl(opt.seconds)}
                  className={`flex-1 py-1.5 rounded-md text-xs font-mono tabular-nums font-medium transition-colors cursor-pointer ${
                    newRoomTtl === opt.seconds
                      ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                      : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {config.requiresAccessToken && (
          <div>
            <label htmlFor="room-access-token" className="block text-xs font-medium text-[#556171] dark:text-[#94A3B8] mb-1.5">
              Server access token
            </label>
            <input
              id="room-access-token"
              type="password"
              value={accessTokenInput}
              onChange={(e) => setAccessTokenInput(e.target.value)}
              placeholder="Required by this self-hosted pod"
              className="w-full rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-3 py-2 text-sm text-[#111827] dark:text-[#F1F5F9] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
            />
          </div>
        )}

        <button
          type="button"
          disabled={creating}
          onClick={handleStartRoom}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] text-white text-sm font-medium transition-colors cursor-pointer disabled:opacity-60"
        >
          <Radio className="w-4 h-4" aria-hidden="true" />
          <span>{creating ? 'Starting room...' : 'Start live room'}</span>
        </button>
      </div>

      {/* Join existing room */}
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          joinRoomWithParams(joinCode, joinKeyInput);
        }}
        className="pt-6 border-t border-[#ECEFF3] dark:border-[#1E2738] space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#111827] dark:text-[#F1F5F9]">
            Or join an existing room
          </h3>
          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F]">
            {([6, 8] as const).map((len) => (
              <button
                key={len}
                type="button"
                onClick={() => {
                  setJoinCodeLength(len);
                  setJoinCode((prev) => prev.slice(0, len));
                }}
                className={`px-2.5 py-1 rounded-md text-xs font-mono tabular-nums font-medium transition-colors cursor-pointer ${
                  joinCodeLength === len
                    ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                    : 'text-[#556171] dark:text-[#94A3B8]'
                }`}
              >
                {len}d
              </button>
            ))}
          </div>
        </div>

        <CodeInput
          value={joinCode}
          length={joinCodeLength}
          onChange={setJoinCode}
          onDetectedLength={setJoinCodeLength}
          disabled={joining}
        />

        <input
          type="text"
          value={joinKeyInput}
          onChange={(e) => setJoinKeyInput(e.target.value)}
          placeholder="Paste room decryption key (filled automatically via QR code)"
          className="w-full rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#DCE2EA] dark:border-[#2E3B52] px-3.5 py-2.5 text-xs font-mono text-[#111827] dark:text-[#F1F5F9] placeholder:text-[#8692A2] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6]"
        />

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 px-3.5 py-2.5 rounded-lg bg-[#FEF2F2] dark:bg-[#2A1215] border border-[#FECACA] dark:border-[#7F1D1D] text-xs text-[#991B1B] dark:text-[#FCA5A5]"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <button
          type="submit"
          disabled={joining || joinCode.length !== joinCodeLength || !joinKeyInput.trim()}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg border border-[#CBD3DE] dark:border-[#2E3B52] bg-white dark:bg-[#0F141F] hover:bg-[#F7F8FA] dark:hover:bg-[#1A2232] text-[#111827] dark:text-[#F1F5F9] text-sm font-medium transition-colors cursor-pointer disabled:opacity-50"
        >
          <Users className="w-4 h-4" aria-hidden="true" />
          <span>{joining ? 'Joining...' : 'Join room'}</span>
        </button>
      </form>
    </div>
  );
}
