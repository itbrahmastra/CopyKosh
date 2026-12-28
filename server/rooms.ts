import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  formatCode,
  normalizeCode,
  normalizeCodeLength,
  sanitizeFilename,
  type CodeLength,
} from './vault.ts';

export const MIN_ROOM_TTL_SECONDS = 300;
export const MAX_ROOM_TTL_SECONDS = 1800;
export const DEFAULT_ROOM_TTL_SECONDS = 900;
export const MAX_ACTIVE_ROOMS = 100;
export const MAX_ITEMS_PER_ROOM = 50;
export const MAX_ROOM_TEXT_CIPHER_LEN = 140_000;
export const MAX_ROOM_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ROOM_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAX_GLOBAL_ROOM_BYTES = 100 * 1024 * 1024;

const ROOM_SWEEP_MS = 5_000;
const HEARTBEAT_MS = 25_000;

export interface PublicRoomItem {
  id: string;
  kind: 'text' | 'file';
  senderLabel: string;
  createdAt: number;
  cipherText?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
}

interface InternalRoomItem extends PublicRoomItem {
  encryptedBuffer?: Buffer;
}

interface LiveRoom {
  code: string;
  codeHash: string;
  codeLength: CodeLength;
  ownerTokenHash: string;
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
  usedBytes: number;
  items: InternalRoomItem[];
  clients: Map<WebSocket, { id: string; alive: boolean }>;
}

export interface CreatedRoomResult {
  code: string;
  formattedCode: string;
  codeLength: CodeLength;
  ownerToken: string;
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
}

function clampRoomTtl(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_ROOM_TTL_SECONDS;
  return Math.min(MAX_ROOM_TTL_SECONDS, Math.max(MIN_ROOM_TTL_SECONDS, Math.round(raw)));
}

function sanitizeLabel(raw: unknown): string {
  if (typeof raw !== 'string') return 'Device';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return cleaned || 'Device';
}

function safeTimingEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function toPublicItem(item: InternalRoomItem): PublicRoomItem {
  return {
    id: item.id,
    kind: item.kind,
    senderLabel: item.senderLabel,
    createdAt: item.createdAt,
    ...(item.kind === 'text'
      ? { cipherText: item.cipherText }
      : {
          fileName: item.fileName,
          mimeType: item.mimeType,
          fileSize: item.fileSize,
        }),
  };
}

export class LiveRoomManager {
  private readonly hmacKey: Buffer;
  private readonly rooms = new Map<string, LiveRoom>();
  private readonly socketToRoom = new Map<WebSocket, string>();
  private readonly wss: WebSocketServer;
  private globalUsedBytes = 0;
  private sweepTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(secretSeed?: string) {
    const keyBase =
      secretSeed && secretSeed.trim().length > 0
        ? crypto.createHash('sha256').update(secretSeed.trim(), 'utf8').digest()
        : crypto.randomBytes(32);
    this.hmacKey = Buffer.from(
      crypto.hkdfSync('sha256', keyBase, Buffer.alloc(0), Buffer.from('copykosh-room-hmac-v1'), 32),
    );

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 256 * 1024,
    });

    this.wss.on('connection', (socket: WebSocket) => {
      this.handleSocketConnection(socket);
    });

    this.sweepTimer = setInterval(() => this.purgeExpiredRooms(), ROOM_SWEEP_MS);
    this.sweepTimer.unref();

    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), HEARTBEAT_MS);
    this.heartbeatTimer.unref();
  }

  public handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const reqUrl = req.url || '';
    const pathname = reqUrl.split('?')[0];
    if (pathname !== '/api/ws/room') {
      return false;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
    return true;
  }

  public stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [key, room] of this.rooms.entries()) {
      this.destroyRoom(key, room, 'shutdown');
    }
    this.wss.close();
  }

  private hashToken(token: string): string {
    return crypto.createHmac('sha256', this.hmacKey).update(token, 'utf8').digest('hex');
  }

  private generateUniqueCode(codeLength: CodeLength): { code: string; codeHash: string } {
    const min = codeLength === 8 ? 10_000_000 : 100_000;
    const max = codeLength === 8 ? 100_000_000 : 1_000_000;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const code = String(crypto.randomInt(min, max));
      const codeHash = this.hashToken(code);
      if (!this.rooms.has(codeHash)) {
        return { code, codeHash };
      }
    }
    throw new Error('Unable to allocate a room code right now.');
  }

  private findRoom(code: string): { key: string; room: LiveRoom } | null {
    const hash = this.hashToken(code);
    const room = this.rooms.get(hash);
    if (!room) return null;
    if (!safeTimingEqualHex(room.codeHash, hash)) return null;
    if (room.expiresAt <= Date.now()) {
      this.destroyRoom(hash, room, 'expired');
      return null;
    }
    return { key: hash, room };
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private broadcast(room: LiveRoom, payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    for (const client of room.clients.keys()) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  private wipeItem(item: InternalRoomItem): number {
    let freed = 0;
    if (item.encryptedBuffer) {
      freed = item.encryptedBuffer.length;
      item.encryptedBuffer.fill(0);
      item.encryptedBuffer = undefined;
    } else if (item.cipherText) {
      freed = Buffer.byteLength(item.cipherText, 'utf8');
      item.cipherText = undefined;
    }
    return freed;
  }

  private destroyRoom(key: string, room: LiveRoom, reason: 'expired' | 'ended' | 'shutdown'): void {
    this.rooms.delete(key);
    for (const item of room.items) {
      this.wipeItem(item);
    }
    this.globalUsedBytes = Math.max(0, this.globalUsedBytes - room.usedBytes);
    room.items = [];
    room.usedBytes = 0;

    for (const client of room.clients.keys()) {
      this.socketToRoom.delete(client);
      if (client.readyState === WebSocket.OPEN) {
        this.sendJson(client, { type: 'room:closed', reason });
        client.close(1000, reason);
      }
    }
    room.clients.clear();
  }

  private purgeExpiredRooms(): void {
    const now = Date.now();
    for (const [key, room] of this.rooms.entries()) {
      if (room.expiresAt <= now) {
        this.destroyRoom(key, room, 'expired');
      }
    }
  }

  private runHeartbeat(): void {
    for (const room of this.rooms.values()) {
      let removed = false;
      for (const [ws, meta] of room.clients.entries()) {
        if (!meta.alive) {
          room.clients.delete(ws);
          this.socketToRoom.delete(ws);
          ws.terminate();
          removed = true;
          continue;
        }
        meta.alive = false;
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
      if (removed) {
        this.broadcast(room, { type: 'room:presence', peerCount: room.clients.size });
      }
    }
  }

  private detachSocket(ws: WebSocket): void {
    const key = this.socketToRoom.get(ws);
    if (!key) return;
    this.socketToRoom.delete(ws);
    const room = this.rooms.get(key);
    if (!room) return;
    room.clients.delete(ws);
    this.broadcast(room, { type: 'room:presence', peerCount: room.clients.size });
  }

  private handleSocketConnection(ws: WebSocket): void {
    ws.on('pong', () => {
      const key = this.socketToRoom.get(ws);
      const room = key ? this.rooms.get(key) : null;
      const meta = room?.clients.get(ws);
      if (meta) meta.alive = true;
    });

    ws.on('close', () => this.detachSocket(ws));
    ws.on('error', () => this.detachSocket(ws));

    ws.on('message', (rawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(rawData)) as Record<string, unknown>;
      } catch {
        this.sendJson(ws, { type: 'room:error', error: 'Invalid message format.' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        this.sendJson(ws, { type: 'room:error', error: 'Missing message type.' });
        return;
      }

      if (msg.type === 'room:join') {
        const code = normalizeCode(msg.code);
        if (!code) {
          this.sendJson(ws, { type: 'room:error', error: 'Enter a valid 6- or 8-digit room code.' });
          return;
        }
        const found = this.findRoom(code);
        if (!found) {
          this.sendJson(ws, {
            type: 'room:error',
            code: 'ROOM_NOT_FOUND',
            error: 'Room not found or has already expired.',
          });
          return;
        }

        this.detachSocket(ws);
        found.room.clients.set(ws, { id: crypto.randomUUID(), alive: true });
        this.socketToRoom.set(ws, found.key);

        this.sendJson(ws, {
          type: 'room:init',
          code: found.room.code,
          formattedCode: formatCode(found.room.code),
          codeLength: found.room.codeLength,
          createdAt: found.room.createdAt,
          expiresAt: found.room.expiresAt,
          ttlSeconds: found.room.ttlSeconds,
          peerCount: found.room.clients.size,
          items: found.room.items.map(toPublicItem),
        });
        this.broadcast(found.room, {
          type: 'room:presence',
          peerCount: found.room.clients.size,
        });
        return;
      }

      const roomKey = this.socketToRoom.get(ws);
      const room = roomKey ? this.rooms.get(roomKey) : null;
      if (!roomKey || !room) {
        this.sendJson(ws, { type: 'room:error', error: 'Join an active room first.' });
        return;
      }
      if (room.expiresAt <= Date.now()) {
        this.destroyRoom(roomKey, room, 'expired');
        return;
      }

      if (msg.type === 'item:create') {
        const itemId = typeof msg.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(msg.id)
          ? msg.id
          : crypto.randomUUID();

        // Idempotent create guard against reconnect/retry duplicates.
        if (room.items.some((item) => item.id === itemId)) {
          return;
        }

        if (room.items.length >= MAX_ITEMS_PER_ROOM) {
          this.sendJson(ws, {
            type: 'room:error',
            error: `Room limit reached (${MAX_ITEMS_PER_ROOM} items). Delete an older item first.`,
          });
          return;
        }

        const cipherText = typeof msg.cipherText === 'string' ? msg.cipherText : '';
        if (!cipherText || cipherText.length > MAX_ROOM_TEXT_CIPHER_LEN) {
          this.sendJson(ws, {
            type: 'room:error',
            error: 'Encrypted text payload is empty or exceeds the room limit.',
          });
          return;
        }

        const byteSize = Buffer.byteLength(cipherText, 'utf8');
        if (room.usedBytes + byteSize > MAX_ROOM_TOTAL_BYTES || this.globalUsedBytes + byteSize > MAX_GLOBAL_ROOM_BYTES) {
          this.sendJson(ws, {
            type: 'room:error',
            error: 'Room storage quota is full. Delete older items to make space.',
          });
          return;
        }

        const item: InternalRoomItem = {
          id: itemId,
          kind: 'text',
          senderLabel: sanitizeLabel(msg.senderLabel),
          createdAt: Date.now(),
          cipherText,
        };
        room.items.push(item);
        room.usedBytes += byteSize;
        this.globalUsedBytes += byteSize;

        this.broadcast(room, { type: 'item:created', item: toPublicItem(item) });
        return;
      }

      if (msg.type === 'item:delete') {
        const itemId = typeof msg.id === 'string' ? msg.id : '';
        const idx = room.items.findIndex((item) => item.id === itemId);
        if (idx === -1) return; // Idempotent delete.
        const [removed] = room.items.splice(idx, 1);
        const freed = this.wipeItem(removed);
        room.usedBytes = Math.max(0, room.usedBytes - freed);
        this.globalUsedBytes = Math.max(0, this.globalUsedBytes - freed);
        this.broadcast(room, { type: 'item:deleted', id: itemId });
      }
    });
  }

  public createRoom(input?: { ttlSeconds?: number; codeLength?: CodeLength }): CreatedRoomResult {
    this.purgeExpiredRooms();
    if (this.rooms.size >= MAX_ACTIVE_ROOMS) {
      throw new Error('Maximum active live rooms reached. Please wait a moment and retry.');
    }

    const codeLength = normalizeCodeLength(input?.codeLength, 6);
    const ttlSeconds = clampRoomTtl(Number(input?.ttlSeconds));
    const { code, codeHash } = this.generateUniqueCode(codeLength);
    const ownerToken = crypto.randomBytes(24).toString('base64url');
    const ownerTokenHash = this.hashToken(ownerToken);
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;

    this.rooms.set(codeHash, {
      code,
      codeHash,
      codeLength,
      ownerTokenHash,
      createdAt: now,
      expiresAt,
      ttlSeconds,
      usedBytes: 0,
      items: [],
      clients: new Map(),
    });

    return {
      code,
      formattedCode: formatCode(code),
      codeLength,
      ownerToken,
      createdAt: now,
      expiresAt,
      ttlSeconds,
    };
  }

  public getRoomSummary(code: string): {
    code: string;
    formattedCode: string;
    codeLength: CodeLength;
    expiresAt: number;
    ttlSeconds: number;
    peerCount: number;
  } | null {
    const found = this.findRoom(code);
    if (!found) return null;
    return {
      code: found.room.code,
      formattedCode: formatCode(found.room.code),
      codeLength: found.room.codeLength,
      expiresAt: found.room.expiresAt,
      ttlSeconds: found.room.ttlSeconds,
      peerCount: found.room.clients.size,
    };
  }

  public addEncryptedFile(params: {
    code: string;
    id?: string;
    fileName: string;
    mimeType: string;
    senderLabel?: string;
    encryptedBuffer: Buffer;
  }): PublicRoomItem {
    const found = this.findRoom(params.code);
    if (!found) {
      throw new Error('Room not found or has already expired.');
    }
    const { room } = found;
    const itemId = params.id && /^[A-Za-z0-9_-]{8,64}$/.test(params.id)
      ? params.id
      : crypto.randomUUID();

    const existing = room.items.find((item) => item.id === itemId);
    if (existing) {
      return toPublicItem(existing);
    }

    if (room.items.length >= MAX_ITEMS_PER_ROOM) {
      throw new Error(`Room limit reached (${MAX_ITEMS_PER_ROOM} items).`);
    }
    if (params.encryptedBuffer.length > MAX_ROOM_FILE_BYTES + 1024) {
      throw new Error('Each live room file must be 5 MB or smaller.');
    }
    if (
      room.usedBytes + params.encryptedBuffer.length > MAX_ROOM_TOTAL_BYTES ||
      this.globalUsedBytes + params.encryptedBuffer.length > MAX_GLOBAL_ROOM_BYTES
    ) {
      throw new Error('Room storage quota is full. Delete older items first.');
    }

    const item: InternalRoomItem = {
      id: itemId,
      kind: 'file',
      senderLabel: sanitizeLabel(params.senderLabel),
      createdAt: Date.now(),
      fileName: sanitizeFilename(params.fileName),
      mimeType:
        typeof params.mimeType === 'string' && params.mimeType.length > 0 && params.mimeType.length < 128
          ? params.mimeType.replace(/[\r\n]/g, '')
          : 'application/octet-stream',
      fileSize: params.encryptedBuffer.length,
      encryptedBuffer: Buffer.from(params.encryptedBuffer),
    };

    room.items.push(item);
    room.usedBytes += item.encryptedBuffer!.length;
    this.globalUsedBytes += item.encryptedBuffer!.length;

    const pub = toPublicItem(item);
    this.broadcast(room, { type: 'item:created', item: pub });
    return pub;
  }

  public getEncryptedFile(code: string, itemId: string): {
    fileName: string;
    mimeType: string;
    buffer: Buffer;
  } | null {
    const found = this.findRoom(code);
    if (!found) return null;
    const item = found.room.items.find((i) => i.id === itemId && i.kind === 'file');
    if (!item || !item.encryptedBuffer) return null;
    return {
      fileName: item.fileName || 'file.bin',
      mimeType: item.mimeType || 'application/octet-stream',
      buffer: item.encryptedBuffer,
    };
  }

  public closeRoom(code: string, ownerToken: string): boolean {
    if (!ownerToken) return false;
    const found = this.findRoom(code);
    if (!found) return false;
    const presentedHash = this.hashToken(ownerToken);
    if (!safeTimingEqualHex(found.room.ownerTokenHash, presentedHash)) {
      return false;
    }
    this.destroyRoom(found.key, found.room, 'ended');
    return true;
  }
}
