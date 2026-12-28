# Copy Kosh (कॉपी कोष) 📦🔒

**Copy Kosh** is a lightweight, zero-knowledge, encrypted remote temporary clipboard for securely transferring text snippets and files between devices. 

Items are encrypted with AES-256-GCM, referenced by an easy-to-type 6-digit code or QR code, and automatically destroyed after a configurable TTL (60s–300s) or upon manual retrieval (Burn-on-Read).

---

## ✨ Features

- **End-to-End Vault Encryption:** Payloads are encrypted at rest with AES-256-GCM.
- **6-Digit Quick Code:** Access clips using an easy 6-digit code formatted as `XXX-XXX` or via QR code.
- **Burn-on-Read / Auto-Wipe:** Clips expire automatically after their TTL or can be burned immediately upon retrieval.
- **Multi-File Attachments:** Upload up to 5 files per drop (images, documents, archives).
- **RAM-backed tmpfs Execution:** When run in Docker, uploads reside in a memory-backed tmpfs mount—plaintext never touches persistent storage.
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

### Run with Docker Compose

```bash
docker compose up -d --build
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port exposed by the server. |
| `CLIPBOARD_MASTER_KEY` | *(empty)* | Optional 32-byte hex key (generate with `openssl rand -hex 32`). When left empty, an ephemeral key is generated in memory on boot. |
| `CLIPBOARD_DATA_DIR` | `/data/vault` | Path where encrypted temporary blobs are staged (tmpfs mount in Docker). |
| `DEFAULT_TTL_SECONDS` | `300` | Default time-to-live in seconds (clamped between 60 and 300). |
| `MAX_FILE_SIZE_MB` | `10` | Maximum file attachment size in megabytes. |

---

## 🛡️ Security Architecture

1. **Envelope Encryption:** Each clip generates a distinct salt and derives dedicated AES-256-GCM keys for metadata and payloads via HKDF (SHA-256).
2. **Zero Plaintext Persistence:** Upload streams are held in memory buffers and flushed directly as encrypted ciphertext into a memory-backed tmpfs mount.
3. **Secure Destruction:** Expired or burned clips are overwritten with zero bytes (`0x00`) before file unlinking (`fs.unlinkSync`).
4. **Rate Limiting:** In-memory sliding-window rate limiters prevent brute-force lookups on 6-digit codes.

---

## 📄 License

MIT
