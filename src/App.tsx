import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Moon, Sun } from 'lucide-react';
import { RetrievePanel } from './components/RetrievePanel';
import { SelfHostSection } from './components/SelfHostSection';
import { SendPanel } from './components/SendPanel';
import type { CreatedClip, ServerConfig } from './types';

type ActiveTab = 'send' | 'retrieve';
type ThemeMode = 'light' | 'dark';

const DEFAULT_CONFIG: ServerConfig = {
  minTtl: 60,
  maxTtl: 300,
  defaultTtl: 300,
  maxFileSizeMb: 10,
  maxFiles: 5,
  maxTextLength: 500_000,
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
  const [createdClip, setCreatedClip] = useState<CreatedClip | null>(null);
  const [pendingUrlCode, setPendingUrlCode] = useState<string | null>(null);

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

  // Detect ?code=XXXXXX when opened via QR code scan and remove it from the address bar.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const rawCode = params.get('code');
    if (rawCode && /^\d{6}$/.test(rawCode.replace(/\s+/g, ''))) {
      setPendingUrlCode(rawCode.replace(/\s+/g, ''));
      setTab('retrieve');
      params.delete('code');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data && data.ok) {
          setConfig({
            minTtl: Number(data.minTtl) || 60,
            maxTtl: Number(data.maxTtl) || 300,
            defaultTtl: Number(data.defaultTtl) || 300,
            maxFileSizeMb: Number(data.maxFileSizeMb) || 10,
            maxFiles: Number(data.maxFiles) || 5,
            maxTextLength: Number(data.maxTextLength) || 500_000,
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
  }, []);

  const handleNewDrop = () => {
    setCreatedClip(null);
    setTab('send');
    window.scrollTo({ top: 0, behavior: 'smooth' });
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
            Paste text or upload files to receive a unique 6-digit number and QR code. Everything is
            encrypted at rest with AES-256-GCM and wiped automatically after 60 to 300 seconds.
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
                  createdClip={createdClip}
                  onClipCreated={(clip) => setCreatedClip(clip)}
                  onClipCleared={() => setCreatedClip(null)}
                />
              ) : (
                <RetrievePanel
                  initialCode={pendingUrlCode}
                  onInitialCodeConsumed={handleInitialCodeConsumed}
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
                      01. Encrypted in memory
                    </dt>
                    <dd className="mt-0.5 text-[#556171] dark:text-[#94A3B8]">
                      Uploaded text and files never touch disk in plaintext. Each drop uses a unique
                      HKDF-derived AES-256-GCM key.
                    </dd>
                  </div>
                  <div className="border-t border-[#ECEFF3] dark:border-[#1E2738] pt-3.5">
                    <dt className="font-medium text-[#111827] dark:text-[#F1F5F9]">
                      02. Short-lived 6-digit code
                    </dt>
                    <dd className="mt-0.5 text-[#556171] dark:text-[#94A3B8]">
                      Codes are stored only as HMAC hashes and protected with per-IP rate limiting.
                    </dd>
                  </div>
                  <div className="border-t border-[#ECEFF3] dark:border-[#1E2738] pt-3.5">
                    <dt className="font-medium text-[#111827] dark:text-[#F1F5F9]">
                      03. Automatic zero-wipe
                    </dt>
                    <dd className="mt-0.5 text-[#556171] dark:text-[#94A3B8]">
                      A sweep runs every 5 seconds to overwrite expired encrypted blobs with zeros
                      before unlinking them.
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
                <span className="text-[#556171] dark:text-[#94A3B8]">File upload limit</span>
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
                    <span>Have a 6-digit code?</span>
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
