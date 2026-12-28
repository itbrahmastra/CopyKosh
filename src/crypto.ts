const PBKDF2_ITERATIONS = 210_000;
const IV_LENGTH = 12;

export type EncryptionMode = 'none' | 'passphrase' | 'link-key';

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

export async function generateLinkKey(): Promise<{ key: CryptoKey; exportedKey: string }> {
  const raw = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(raw);
  const key = await crypto.subtle.importKey('raw', toArrayBuffer(raw), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  return { key, exportedKey: bytesToBase64Url(raw) };
}

export async function importLinkKey(exportedKey: string): Promise<CryptoKey> {
  const raw = base64UrlToBytes(exportedKey.trim());
  if (raw.byteLength !== 32) {
    throw new Error('Invalid decryption key length.');
  }
  return crypto.subtle.importKey('raw', toArrayBuffer(raw), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function derivePassphraseKey(
  passphrase: string,
  saltBase64Url?: string,
): Promise<{ key: CryptoKey; saltBase64Url: string }> {
  const saltBytes = saltBase64Url
    ? base64UrlToBytes(saltBase64Url)
    : (() => {
        const s = new Uint8Array(new ArrayBuffer(16));
        crypto.getRandomValues(s);
        return s;
      })();

  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );

  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  return { key, saltBase64Url: bytesToBase64Url(saltBytes) };
}

/**
 * Encrypts binary bytes with AES-256-GCM and prepends the 12-byte random IV.
 */
export async function encryptBytes(plain: Uint8Array, key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  const iv = new Uint8Array(new ArrayBuffer(IV_LENGTH));
  crypto.getRandomValues(iv);
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(plain),
  );
  return concatBytes(iv, new Uint8Array(cipherBuffer));
}

/**
 * Decrypts bytes previously packed as [12-byte IV][ciphertext + GCM tag].
 */
export async function decryptBytes(packed: Uint8Array, key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  if (packed.byteLength <= IV_LENGTH + 16) {
    throw new Error('Encrypted payload is truncated or corrupted.');
  }
  const iv = packed.subarray(0, IV_LENGTH);
  const ciphertext = packed.subarray(IV_LENGTH);
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(ciphertext),
  );
  return new Uint8Array(plainBuffer);
}

export async function encryptTextToBase64Url(text: string, key: CryptoKey): Promise<string> {
  const encoded = new TextEncoder().encode(text);
  const encrypted = await encryptBytes(encoded, key);
  return bytesToBase64Url(encrypted);
}

export async function decryptTextFromBase64Url(packedBase64Url: string, key: CryptoKey): Promise<string> {
  const packed = base64UrlToBytes(packedBase64Url);
  const decrypted = await decryptBytes(packed, key);
  return new TextDecoder().decode(decrypted);
}

export async function encryptFile(file: File, key: CryptoKey): Promise<File> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  const encrypted = await encryptBytes(buffer, key);
  return new File([encrypted], file.name, { type: 'application/octet-stream' });
}

export async function decryptFileBlob(blob: Blob, key: CryptoKey, mimeType: string): Promise<Blob> {
  const packed = new Uint8Array(await blob.arrayBuffer());
  const plain = await decryptBytes(packed, key);
  return new Blob([plain], { type: mimeType || 'application/octet-stream' });
}
