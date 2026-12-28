import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Moon, Sun } from 'lucide-react';
import { RetrievePanel } from './components/RetrievePanel';
import { SelfHostSection } from './components/SelfHostSection';
import { SendPanel } from './components/SendPanel';
import { parseJsonResponse, type CodeLength, type CreatedClip, type ServerConfig } from './types';

type ActiveTab = 'send' | 'retrieve';
type ThemeMode = 'light' | 'dark';

const DEFAULT_CONFIG: ServerConfig = {
  minTtl: 60,
  maxTtl: 300,
  defaultTtl: 300,
  maxFileSizeMb: 10,
  maxVaultMb: 128,
  maxFiles: 5,
  maxTextLength: 500_000,
  storageMode: 'disk',
  defaultCodeLength: 6,
  publicUrl: null,
};

function getInitialTheme(): ThemeMode {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('dark')) {
    return 'dark';
  }
  return 'light';
}

export default function App() {
  const [tab, setTab] = useState<ActiveTab>('send');
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [config, setConfig] = useState<ServerConfig>(DEFAULT_CONFIG);
  const [activeClips, setActiveClips] = useState<CreatedClip[]>([]);
  const [pendingUrlCode, setPendingUrlCode] = useState<string | null>(null);
  const [pendingLinkKey, setPendingLinkKey] = useState<string | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem('copykosh-theme', theme);
    } catch {
      // Ignore storage access errors in restricted browsers.
    }
  }, [theme]);

  // Detect ?code=XXXXXX (6 or 8 digits) and optional #k=<key> fragment when opened via QR scan,
  // then immediately strip them from the address bar.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const rawCode = params.get('code');
    const cleanedCode = rawCode ? rawCode.replace(/\s+/g, '') : '';

    let extractedKey: string | null = null;
    if (window.location.hash && window.location.hash.length > 1) {
      const hashParams = new URLSearchParams(window.location.hash.slice(1));
      const keyVal = hashParams.get('k');
      if (keyVal && /^[A-Za-z0-9_-]{40,64}$/.test(keyVal.trim())) {
        extractedKey = keyVal.trim();
      }
    }

    if (/^(?:\d{6}|\d{8})$/.test(cleanedCode)) {
      setPendingUrlCode(cleanedCode);
      setPendingLinkKey(extractedKey);
      setTab('retrieve');
      params.delete('code');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`;
      window.history.replaceState({}, '', nextUrl);
    } else if (extractedKey) {
      window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}`);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((res) => parseJsonResponse<Partial<ServerConfig> & { ok?: boolean }>(res, 'Health check failed'))
      .then((parsed) => {
        const data = parsed.data;
        if (active && parsed.ok && data && data.ok) {
          setConfig({
            minTtl: Number(data.minTtl) || 60,
            maxTtl: Number(data.maxTtl) || 300,
            defaultTtl: Number(data.defaultTtl) || 300,
            maxFileSizeMb: Number(data.maxFileSizeMb) || 10,
            maxVaultMb: Number(data.maxVaultMb) || 128,
            maxFiles: Number(data.maxFiles) || 5,
            maxTextLength: Number(data.maxTextLength) || 500_000,
            storageMode: data.storageMode === 'memory' ? 'memory' : 'disk',
            defaultCodeLength: (Number(data.defaultCodeLength) === 8 ? 8 : 6) as CodeLength,
            publicUrl: typeof data.publicUrl === 'string' ? data.publicUrl : null,
          });
        }
      })
      .catch(() => {
        // Keep defaults if config endpoint is temporarily unreachable.
      });
    return () => {
      active = false;
    };
  }, []);

  const handleInitialCodeConsumed = useCallback(() => {
    setPendingUrlCode(null);
    setPendingLinkKey(null);
  }, []);

  const handleClipCreated = useCallback((clip: CreatedClip) => {
    setActiveClips((prev) => [clip, ...prev.filter((item) => item.code !== clip.code)]);
  }, []);

  const handleClipRemoved = useCallback((code: string) => {
    setActiveClips((prev) => prev.filter((item) => item.code !== code));
  }, []);

  // Immediately prune expired drops locally every second.
  useEffect(() => {
    if (activeClips.length === 0) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setActiveClips((prev) => {
        const remaining = prev.filter((item) => item.expiresAt > now);
        return remaining.length === prev.length ? prev : remaining;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeClips.length]);

  // Poll authenticated status every 5 seconds so drops wiped/burned on another device disappear.
  useEffect(() => {
    if (activeClips.length === 0) return;
    let cancelled = false;
    const checkStatus = async () => {
      try {
        const res = await fetch('/api/clips/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: activeClips.map((c) => ({ code: c.code, deleteToken: c.deleteToken })),
          }),
        });
        const parsed = await parseJsonResponse<{ activeCodes?: string[] }>(res, 'Status check failed');
        if (!cancelled && parsed.ok && Array.isArray(parsed.data?.activeCodes)) {
          const alive = new Set(parsed.data.activeCodes);
          setActiveClips((prev) => {
            const kept = prev.filter((item) => alive.has(item.code));
            return kept.length === prev.length ? prev : kept;
          });
        }
      } catch {
        // Ignore transient status poll errors.
      }
    };
    const id = window.setInterval(checkStatus, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [activeClips]);

  const handleNewDrop = () => {
    setTab('send');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    window.setTimeout(() => {
      document.getElementById('clipboard-text')?.focus();
    }, 50);
  };

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F8FA] text-[#111827] dark:bg-[#0B0F17] dark:text-[#F1F5F9] transition-colors duration-200">
      {/* Top Bar: 3-zone contract */}
      <header className="sticky top-0 z-20 bg-[#F7F8FA]/95 dark:bg-[#0B0F17]/95 backdrop-blur-xs border-b border-[#E2E6EC] dark:border-[#242E42]">
        <div className="max-w-5xl mx-auto px-5 sm:px-8 h-16 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className="text-lg font-bold tracking-tight text-[#111827] dark:text-[#F1F5F9] whitespace-nowrap shrink-0"
          >
            Copy Kosh
          </a>

          <nav className="hidden sm:flex items-center gap-6 text-sm font-medium text-[#556171] dark:text-[#94A3B8]">
            <button
              type="button"
              onClick={() => {
                setTab('send');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className={`hover:text-[#111827] dark:hover:text-[#F1F5F9] transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'send'
                  ? 'text-[#111827] dark:text-[#F1F5F9] underline underline-offset-8 decoration-[#1D4ED8] dark:decoration-[#3B82F6] decoration-2'
                  : ''
              }`}
            >
              Send
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('retrieve');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className={`hover:text-[#111827] dark:hover:text-[#F1F5F9] transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'retrieve'
                  ? 'text-[#111827] dark:text-[#F1F5F9] underline underline-offset-8 decoration-[#1D4ED8] dark:decoration-[#3B82F6] decoration-2'
                  : ''
              }`}
            >
              Retrieve
            </button>
            <a
              href="#self-host"
              className="hover:text-[#111827] dark:hover:text-[#F1F5F9] transition-colors whitespace-nowrap shrink-0"
            >
              Self-Host
            </a>
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="p-2 rounded-lg text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9] hover:bg-[#ECEFF3] dark:hover:bg-[#1A2232] transition-colors shrink-0 cursor-pointer"
            >
              {theme === 'dark' ? (
                <Sun className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Moon className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={handleNewDrop}
              className="px-4 py-2 text-xs font-medium text-white bg-[#1D4ED8] hover:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#3B82F6] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              New Drop
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="flex-1 max-w-5xl w-full mx-auto px-5 sm:px-8">
        {/* Hero heading */}
        <section className="pt-10 pb-8 sm:pt-12 sm:pb-10 max-w-2xl">
          <h1 className="text-3xl sm:text-[2.5rem] font-semibold tracking-tight leading-[1.12] text-[#111827] dark:text-[#F1F5F9] text-balance">
            Remote clipboard, encrypted &amp; temporary
          </h1>
          <p className="mt-3 text-base leading-relaxed text-[#556171] dark:text-[#94A3B8]">
            Paste text, screenshots, or upload files to receive a unique 6- or 8-digit code and QR
            code. Supports zero-knowledge browser encryption and automatic 60s–300s deletion.
          </p>
        </section>

        {/* Main 2-column balanced workspace */}
        <section className="pb-14 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_280px] gap-6 items-stretch">
          <div className="bg-white dark:bg-[#131926] border border-[#E2E6EC] dark:border-[#242E42] rounded-2xl overflow-hidden flex flex-col">
            {/* Segmented mode control */}
            <div className="px-6 pt-5 pb-4 border-b border-[#ECEFF3] dark:border-[#1E2738] flex items-center justify-between gap-4">
              <div
                role="tablist"
                aria-label="Clipboard mode"
                className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#F0F2F5] dark:bg-[#0F141F]"
              >
                <button
                  role="tab"
                  type="button"
                  aria-selected={tab === 'send'}
                  onClick={() => setTab('send')}
                  className={`px-4 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    tab === 'send'
                      ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                      : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
                  }`}
                >
                  Send to clipboard
                </button>
                <button
                  role="tab"
                  type="button"
                  aria-selected={tab === 'retrieve'}
                  onClick={() => setTab('retrieve')}
                  className={`px-4 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    tab === 'retrieve'
                      ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                      : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
                  }`}
                >
                  Retrieve with code
                </button>
              </div>

              <span className="hidden sm:inline text-xs font-mono tabular-nums text-[#6B7280] dark:text-[#8290A5] whitespace-nowrap">
                {config.minTtl}s–{config.maxTtl}s TTL
              </span>
            </div>

            <div className="flex-1">
              {tab === 'send' ? (
                <SendPanel
                  config={config}
                  activeClips={activeClips}
                  onClipCreated={handleClipCreated}
                  onClipRemoved={handleClipRemoved}
                />
              ) : (
                <RetrievePanel
                  defaultCodeLength={config.defaultCodeLength}
                  initialCode={pendingUrlCode}
                  initialLinkKey={pendingLinkKey}
                  onInitialCodeConsumed={handleInitialCodeConsumed}
                  onClipWiped={handleClipRemoved}
                />
              )}
            </div>
          </div>

          {/* Right reference sidebar */}
          <aside className="flex flex-col justify-between gap-6 bg-white dark:bg-[#131926] border border-[#E2E6EC] dark:border-[#242E42] rounded-2xl p-6">
            <div className="space-y-5">
              <div>
                <h2 className="text-sm font-semibold text-[#111827] dark:text-[#F1F5F9]">
                  How drops are protected
                </h2>
                <dl className="mt-4 space-y-4 text-xs leading-relaxed">
                  <div>
                    <dt className="font-medium text-[#111827] dark:text-[#F1F5F9]">
                      01. Zero-knowledge option
                    </dt>
                    <dd className="mt-0.5 text-[#556171] dark:text-[#94A3B8]">
                      Use Passphrase (PBKDF2) or Link key (URL #fragment) mode to encrypt in your
                      browser before upload.
                    </dd>
                  </div>
                  <div className="border-t border-[#ECEFF3] dark:border-[#1E2738] pt-3.5">
                    <dt className="font-medium text-[#111827] dark:text-[#F1F5F9]">
                      02. Brute-force protection
                    </dt>
                    <dd className="mt-0.5 text-[#556171] dark:text-[#94A3B8]">
                      Codes are stored only as HMAC hashes with per-IP limits and exponential
                      cooldown after repeated misses.
                    </dd>
                  </div>
                  <div className="border-t border-[#ECEFF3] dark:border-[#1E2738] pt-3.5">
                    <dt className="font-medium text-[#111827] dark:text-[#F1F5F9]">
                      03. Automatic zero-wipe
                    </dt>
                    <dd className="mt-0.5 text-[#556171] dark:text-[#94A3B8]">
                      Expired blobs are swept every 5 seconds and cleared from memory or overwritten
                      with zeros before unlink.
                    </dd>
                  </div>
                </dl>
              </div>
            </div>

            <div className="border-t border-[#ECEFF3] dark:border-[#1E2738] pt-5 space-y-3">
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-[#556171] dark:text-[#94A3B8]">Default retention</span>
                <span className="font-mono tabular-nums font-medium text-[#111827] dark:text-[#F1F5F9]">
                  {config.defaultTtl}s
                </span>
              </div>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-[#556171] dark:text-[#94A3B8]">Storage quota</span>
                <span className="font-mono tabular-nums font-medium text-[#111827] dark:text-[#F1F5F9]">
                  {config.maxVaultMb} MB ({config.storageMode})
                </span>
              </div>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-[#556171] dark:text-[#94A3B8]">Upload limit</span>
                <span className="font-mono tabular-nums font-medium text-[#111827] dark:text-[#F1F5F9]">
                  {config.maxFileSizeMb} MB · {config.maxFiles} files
                </span>
              </div>
              <div className="pt-2">
                {tab === 'send' ? (
                  <button
                    type="button"
                    onClick={() => setTab('retrieve')}
                    className="w-full inline-flex items-center justify-between px-3.5 py-2.5 rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] hover:bg-[#ECEFF3] dark:hover:bg-[#1A2232] text-xs font-medium text-[#111827] dark:text-[#F1F5F9] transition-colors cursor-pointer"
                  >
                    <span>Have a lookup code?</span>
                    <ArrowRight className="w-3.5 h-3.5 text-[#556171] dark:text-[#94A3B8]" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setTab('send')}
                    className="w-full inline-flex items-center justify-between px-3.5 py-2.5 rounded-lg bg-[#F7F8FA] dark:bg-[#0F141F] hover:bg-[#ECEFF3] dark:hover:bg-[#1A2232] text-xs font-medium text-[#111827] dark:text-[#F1F5F9] transition-colors cursor-pointer"
                  >
                    <span>Send text or files instead</span>
                    <ArrowRight className="w-3.5 h-3.5 text-[#556171] dark:text-[#94A3B8]" />
                  </button>
                )}
              </div>
            </div>
          </aside>
        </section>

        <SelfHostSection />
      </main>

      <footer className="border-t border-[#E2E6EC] dark:border-[#242E42] py-6">
        <div className="max-w-5xl mx-auto px-5 sm:px-8 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[#6B7280] dark:text-[#8290A5]">
          <span>Copy Kosh · Encrypted temporary clipboard</span>
          <span>AES-256-GCM · Self-hostable with Docker</span>
        </div>
      </footer>
    </div>
  );
}
