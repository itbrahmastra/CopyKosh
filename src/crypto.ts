import { gcm } from '@noble/ciphers/aes.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';

const PBKDF2_ITERATIONS = 210_000;
const IV_LENGTH = 12;

export type EncryptionMode = 'none' | 'passphrase' | 'link-key';

export interface AppKey {
  raw: Uint8Array;
  subtleKey?: CryptoKey;
}

function fillRandomBytes(target: Uint8Array<ArrayBuffer>): void {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(target);
    return;
  }
  for (let i = 0; i < target.length; i += 1) {
    target[i] = Math.floor(Math.random() * 256);
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(a.byteLength + b.byteLength);
  const out = new Uint8Array(buffer);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

export async function generateLinkKey(): Promise<{ key: AppKey; exportedKey: string }> {
  const raw = new Uint8Array(new ArrayBuffer(32));
  fillRandomBytes(raw);

  let subtleKey: CryptoKey | undefined;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      subtleKey = await crypto.subtle.importKey('raw', toArrayBuffer(raw), { name: 'AES-GCM' }, false, [
        'encrypt',
        'decrypt',
      ]);
    } catch {
      // Fallback to noble if crypto.subtle is unavailable or restricted
    }
  }

  return { key: { raw, subtleKey }, exportedKey: bytesToBase64Url(raw) };
}

export async function importLinkKey(exportedKey: string): Promise<AppKey> {
  const raw = base64UrlToBytes(exportedKey.trim());
  if (raw.byteLength !== 32) {
    throw new Error('Invalid decryption key length.');
  }

  let subtleKey: CryptoKey | undefined;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      subtleKey = await crypto.subtle.importKey('raw', toArrayBuffer(raw), { name: 'AES-GCM' }, false, [
        'encrypt',
        'decrypt',
      ]);
    } catch {
      // Fallback
    }
  }

  return { raw, subtleKey };
}

export async function derivePassphraseKey(
  passphrase: string,
  saltBase64Url?: string,
): Promise<{ key: AppKey; saltBase64Url: string }> {
  const saltBytes = saltBase64Url
    ? base64UrlToBytes(saltBase64Url)
    : (() => {
        const s = new Uint8Array(new ArrayBuffer(16));
        fillRandomBytes(s);
        return s;
      })();

  let derivedRaw: Uint8Array | null = null;
  let subtleKey: CryptoKey | undefined;

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const encoder = new TextEncoder();
      const baseKey = await crypto.subtle.importKey(
        'raw',
        toArrayBuffer(encoder.encode(passphrase)),
        'PBKDF2',
        false,
        ['deriveBits', 'deriveKey'],
      );
      const derivedBits = await crypto.subtle.deriveBits(
        {
          name: 'PBKDF2',
          salt: toArrayBuffer(saltBytes),
          iterations: PBKDF2_ITERATIONS,
          hash: 'SHA-256',
        },
        baseKey,
        256,
      );
      derivedRaw = new Uint8Array(derivedBits);
      subtleKey = await crypto.subtle.importKey(
        'raw',
        toArrayBuffer(derivedRaw),
        { name: 'AES-GCM' },
        false,
        ['encrypt', 'decrypt'],
      );
    } catch {
      derivedRaw = null;
    }
  }

  if (!derivedRaw) {
    derivedRaw = pbkdf2(sha256, passphrase, saltBytes, { c: PBKDF2_ITERATIONS, dkLen: 32 });
  }

  return { key: { raw: derivedRaw, subtleKey }, saltBase64Url: bytesToBase64Url(saltBytes) };
}

/**
 * Encrypts binary bytes with AES-256-GCM and prepends the 12-byte random IV.
 */
export async function encryptBytes(plain: Uint8Array, key: AppKey): Promise<Uint8Array<ArrayBuffer>> {
  const iv = new Uint8Array(new ArrayBuffer(IV_LENGTH));
  fillRandomBytes(iv);

  if (key.subtleKey && typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const cipherBuffer = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv) },
        key.subtleKey,
        toArrayBuffer(plain),
      );
      return concatBytes(iv, new Uint8Array(cipherBuffer));
    } catch {
      // Fallback
    }
  }

  const cipher = gcm(key.raw, iv);
  const cipherBytes = cipher.encrypt(plain);
  return concatBytes(iv, cipherBytes);
}

/**
 * Decrypts bytes previously packed as [12-byte IV][ciphertext + GCM tag].
 */
export async function decryptBytes(packed: Uint8Array, key: AppKey): Promise<Uint8Array<ArrayBuffer>> {
  if (packed.byteLength <= IV_LENGTH + 16) {
    throw new Error('Encrypted payload is truncated or corrupted.');
  }
  const iv = packed.subarray(0, IV_LENGTH);
  const ciphertext = packed.subarray(IV_LENGTH);

  if (key.subtleKey && typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const plainBuffer = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv) },
        key.subtleKey,
        toArrayBuffer(ciphertext),
      );
      const buffer = new ArrayBuffer(plainBuffer.byteLength);
      const out = new Uint8Array(buffer);
      out.set(new Uint8Array(plainBuffer));
      return out;
    } catch {
      // Fallback
    }
  }

  const cipher = gcm(key.raw, iv);
  const plainBytes = cipher.decrypt(ciphertext);
  const buffer = new ArrayBuffer(plainBytes.byteLength);
  const out = new Uint8Array(buffer);
  out.set(plainBytes);
  return out;
}

export async function encryptTextToBase64Url(text: string, key: AppKey): Promise<string> {
  const encoded = new TextEncoder().encode(text);
  const encrypted = await encryptBytes(encoded, key);
  return bytesToBase64Url(encrypted);
}

export async function decryptTextFromBase64Url(packedBase64Url: string, key: AppKey): Promise<string> {
  const packed = base64UrlToBytes(packedBase64Url);
  const decrypted = await decryptBytes(packed, key);
  return new TextDecoder().decode(decrypted);
}

export async function encryptFile(file: File, key: AppKey): Promise<File> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  const encrypted = await encryptBytes(buffer, key);
  return new File([encrypted], file.name, { type: 'application/octet-stream' });
}

export async function decryptFileBlob(blob: Blob, key: AppKey, mimeType: string): Promise<Blob> {
  const packed = new Uint8Array(await blob.arrayBuffer());
  const plain = await decryptBytes(packed, key);
  return new Blob([plain], { type: mimeType || 'application/octet-stream' });
}
