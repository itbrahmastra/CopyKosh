# Copy Kosh (कॉपी कोष) 📦🔒

**Copy Kosh** is a lightweight, zero-knowledge, encrypted remote temporary clipboard for securely transferring text snippets, code, screenshots, and files between devices.

Items are encrypted with AES-256-GCM, referenced by an easy-to-type 6- or 8-digit code or QR code, and automatically destroyed after a configurable TTL (60s–300s) or upon manual retrieval (Burn-on-Read).

---

## ✨ Features

- **End-to-End Vault Encryption:** Payloads are encrypted at rest with AES-256-GCM.
- **Zero-Knowledge Browser E2EE:**
  - **Passphrase / PIN Mode:** Browser derives an AES-256-GCM key using PBKDF2 (210,000 iterations, SHA-256). The plaintext and passphrase never leave the browser.
  - **Link Key Mode:** Browser generates an ephemeral 256-bit AES-GCM key placed exclusively in the URL `#fragment`, ensuring the decryption key is never transmitted to the HTTP server.
- **Flexible Code Length:** Supports 6-digit (`XXX-XXX`) or 8-digit (`XXXX-XXXX`) quick codes with automatic detection on paste.
- **Multi-Drop Active Management:** Manage multiple active drops simultaneously with real-time countdown progress bars, status polling, and one-click deletion.
- **Clipboard Image & Screenshot Paste:** Press `Ctrl+V` / `Cmd+V` directly in the send panel to instantly attach screenshots and pasted media.
- **Burn-on-Read / Auto-Wipe:** Clips expire automatically after their TTL or can be wiped immediately after first retrieval.
- **Multi-File Attachments:** Upload up to 5 files per drop (images, documents, archives).
- **Downloadable QR Codes:** One-click QR code download for easy distribution and offline display.
- **Pure Memory or RAM-backed tmpfs Execution:**
  - `STORAGE_MODE=disk`: Temporary encrypted blobs reside in a memory-backed tmpfs mount.
  - `STORAGE_MODE=memory`: Pure in-memory encrypted blobs with zero filesystem writes.
- **Brute-Force & Abuse Hardening:**
  - Codes stored only as HMAC-SHA256 hashes.
  - Per-IP sliding-window rate limiting with `Retry-After` headers.
  - Exponential backoff cooldown lockout after repeated failed code lookups.
  - Slowloris protection with bounded HTTP server header and request timeouts.
- **Cloudflare Tunnel Ready:** Optional `cloudflared` sidecar container (`--profile tunnel`) with `TRUST_CLOUDFLARE_HEADERS` support for `CF-Connecting-IP`.
- **Hardened Container:** Non-root execution (`node` user, uid 1000), `read_only` root filesystem, `cap_drop: ALL`, and `no-new-privileges`.
- **Modern Responsive UI:** Clean interface with dark/light mode toggle, monospace formatting, and one-click copy buttons.

---

## 🚀 Quick Start (Local Development)

### Prerequisites
- Node.js 20+ or 22+
- npm (or bun)

### Installation

```bash
# Clone the repository
git clone https://github.com/itbrahmastra/CopyKosh.git
cd CopyKosh

# Install dependencies
npm ci --legacy-peer-deps

# Start in development mode (hot reload)
npm run dev
```

Visit `http://localhost:3000` in your browser.

---

## 🐳 Docker Deployment

A production-ready `Dockerfile` and `docker-compose.yml` are included.

### Standard Pod

```bash
CLIPBOARD_MASTER_KEY=$(openssl rand -hex 32) docker compose up -d --build
```

### With Cloudflare Tunnel Sidecar

```bash
CLIPBOARD_MASTER_KEY=$(openssl rand -hex 32) \
CLOUDFLARE_TUNNEL_TOKEN=<your-token> \
PUBLIC_URL=https://clip.example.com \
TRUST_CLOUDFLARE_HEADERS=true \
docker compose --profile tunnel up -d --build
```

### Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port exposed inside the container. |
| `CLIPBOARD_MASTER_KEY` | *(ephemeral)* | 32-byte hex key or passphrase for AES-256-GCM encryption at rest. |
| `STORAGE_MODE` | `disk` | `disk` (tmpfs directory) or `memory` (pure RAM buffers, zero disk operations). |
| `CLIPBOARD_DATA_DIR` | `/data/vault` | Directory for encrypted temporary blobs when `STORAGE_MODE=disk`. |
| `DEFAULT_TTL_SECONDS` | `300` | Default retention window in seconds (clamped between 60 and 300). |
| `DEFAULT_CODE_LENGTH` | `6` | Default numeric lookup code length (`6` or `8` digits). |
| `MAX_FILE_SIZE_MB` | `10` | Maximum total attachment size allowed per drop in megabytes. |
| `MAX_VAULT_MB` | `128` | Total encrypted storage quota across all active drops. |
| `PUBLIC_URL` | *(request origin)* | HTTPS base URL encoded into QR codes and copied share links. |
| `CLOUDFLARE_TUNNEL_TOKEN` | *(empty)* | Enables the optional `cloudflared` sidecar when using `--profile tunnel`. |
| `TRUST_CLOUDFLARE_HEADERS` | `false` | Set to `true` only when traffic arrives exclusively via Cloudflare Tunnel. |

---

## 🛡️ Security Architecture

1. **Envelope Encryption:** Each clip generates a distinct salt and derives dedicated AES-256-GCM keys for metadata and payloads via HKDF (SHA-256).
2. **Client-Side Zero Knowledge:** In Passphrase and Link Key modes, data is encrypted via Web Cryptography API before transmission. Decryption keys stay entirely within client memory and the URL `#fragment`.
3. **Zero Plaintext Persistence:** Upload streams are held in memory buffers and flushed directly as encrypted ciphertext into memory or tmpfs.
4. **Secure Memory & Disk Destruction:** Expired or burned clips are cleared from memory with `fill(0)` or overwritten on disk with zeros (`0x00`) before file unlinking (`fs.unlinkSync`).
5. **Anti-Brute-Force & Rate Limiting:** Consecutive failed code guesses trigger exponential backoff cooldowns, preventing automated enumeration attacks.

---

## 📄 License

MIT
