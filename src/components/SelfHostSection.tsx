import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { getBasePath, type ServerConfig } from '../types';

interface SelfHostSectionProps {
  config: ServerConfig;
}

const LOCAL_CMD = 'CLIPBOARD_MASTER_KEY=$(openssl rand -hex 32) docker compose up -d --build';
const TUNNEL_CMD =
  'CLIPBOARD_MASTER_KEY=$(openssl rand -hex 32) CLOUDFLARE_TUNNEL_TOKEN=<token> PUBLIC_URL=https://clip.example.com TRUST_CLOUDFLARE_HEADERS=true docker compose --profile tunnel up -d --build';

const ENV_VARS = [
  {
    name: 'CLIPBOARD_MASTER_KEY',
    defaultVal: 'Ephemeral random key',
    purpose: '32-byte hex key or passphrase for AES-256-GCM encryption at rest',
  },
  {
    name: 'ACCESS_TOKEN',
    defaultVal: 'Empty (open)',
    purpose: 'Optional Bearer token required to upload drops or create live rooms',
  },
  {
    name: 'STORAGE_MODE',
    defaultVal: 'disk',
    purpose: 'Set to memory for pure RAM storage with zero filesystem writes',
  },
  {
    name: 'DEFAULT_TTL_SECONDS',
    defaultVal: '300',
    purpose: 'Default retention window in seconds, clamped between 60 and 300',
  },
  {
    name: 'DEFAULT_CODE_LENGTH',
    defaultVal: '6',
    purpose: 'Default numeric lookup code length (6 or 8 digits)',
  },
  {
    name: 'MAX_FILE_SIZE_MB',
    defaultVal: '10',
    purpose: 'Maximum total file attachment size allowed per drop',
  },
  {
    name: 'MAX_VAULT_MB',
    defaultVal: '128',
    purpose: 'Total encrypted storage quota across all active drops',
  },
  {
    name: 'PUBLIC_URL',
    defaultVal: 'Request origin',
    purpose: 'HTTPS base URL encoded into QR codes and copied share links',
  },
  {
    name: 'CLOUDFLARE_TUNNEL_TOKEN',
    defaultVal: 'Empty',
    purpose: 'Enables the optional cloudflared sidecar when using --profile tunnel',
  },
  {
    name: 'TRUST_CLOUDFLARE_HEADERS',
    defaultVal: 'false',
    purpose: 'Set to true only when traffic arrives exclusively via Cloudflare Tunnel',
  },
];

export function SelfHostSection({ config }: SelfHostSectionProps) {
  const [mode, setMode] = useState<'cli' | 'local' | 'tunnel'>('cli');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const origin = config.publicUrl || (typeof window !== 'undefined' ? `${window.location.origin}${getBasePath()}` : 'https://clip.example.com');
  const authHeader = config.requiresAccessToken ? ' -H "Authorization: Bearer $COPYKOSH_TOKEN"' : '';

  const cliSnippets = [
    {
      id: 'cli-text',
      label: 'Pipe text from terminal',
      cmd: `echo "hello from server" | curl -s${authHeader} -F "text=<-" -F "ttlSeconds=120" "${origin}/api/clips?format=text"`,
    },
    {
      id: 'cli-file',
      label: 'Upload a file (single-use)',
      cmd: `curl -s${authHeader} -F "files=@debug.log" -F "burnAfterRead=true" "${origin}/api/clips?format=text"`,
    },
    {
      id: 'cli-pull',
      label: 'Retrieve plain text by code',
      cmd: `curl -s "${origin}/api/raw/482917"`,
    },
    {
      id: 'cli-funcs',
      label: 'Shell helpers (~/.bashrc or ~/.zshrc)',
      cmd: `ckpush() { curl -s${authHeader} -F "text=<-" "${origin}/api/clips?format=text"; }\nckpull() { curl -s "${origin}/api/raw/$1"; }`,
    },
  ];

  const handleCopy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(id);
      window.setTimeout(() => setCopiedKey((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

  return (
    <section id="self-host" className="border-t border-[#E2E6EC] dark:border-[#242E42] pt-12 pb-16">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="max-w-2xl">
          <h2 className="text-2xl font-semibold tracking-tight text-[#111827] dark:text-[#F1F5F9] text-balance">
            CLI access &amp; Docker self-hosting
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#556171] dark:text-[#94A3B8]">
            Push logs and snippets straight from any terminal with <code className="font-mono text-xs">curl</code>, or run Copy Kosh read-only in a Docker pod with an optional Cloudflare Tunnel sidecar.
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECEFF3] dark:bg-[#131926] border border-[#E2E6EC] dark:border-[#242E42] shrink-0 self-start sm:self-auto">
          {(
            [
              ['cli', 'CLI / curl'],
              ['local', 'Standard pod'],
              ['tunnel', 'Cloudflare Tunnel'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setMode(id);
                setCopiedKey(null);
              }}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                mode === id
                  ? 'bg-white dark:bg-[#1E293B] text-[#111827] dark:text-[#F1F5F9] shadow-xs'
                  : 'text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {mode === 'cli' ? (
        <div className="mt-6 space-y-4">
          {cliSnippets.map((snippet) => (
            <div key={snippet.id} className="space-y-1.5">
              <span className="text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                {snippet.label}
              </span>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-[#111827] dark:bg-[#090D14] dark:border dark:border-[#242E42] text-[#F3F4F6] rounded-xl px-4 py-3">
                <pre className="font-mono text-xs sm:text-[13px] overflow-x-auto whitespace-pre">
                  {snippet.cmd}
                </pre>
                <button
                  type="button"
                  onClick={() => handleCopy(snippet.cmd, snippet.id)}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/10 hover:bg-white/20 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
                >
                  {copiedKey === snippet.id ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedKey === snippet.id ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-[#111827] dark:bg-[#090D14] dark:border dark:border-[#242E42] text-[#F3F4F6] rounded-xl px-4 py-3.5">
          <code className="font-mono text-xs sm:text-[13px] overflow-x-auto whitespace-nowrap">
            {mode === 'tunnel' ? TUNNEL_CMD : LOCAL_CMD}
          </code>
          <button
            type="button"
            onClick={() => handleCopy(mode === 'tunnel' ? TUNNEL_CMD : LOCAL_CMD, 'docker-cmd')}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/10 hover:bg-white/20 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copiedKey === 'docker-cmd' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedKey === 'docker-cmd' ? 'Copied' : 'Copy command'}</span>
          </button>
        </div>
      )}

      <div className="mt-8 bg-white dark:bg-[#131926] border border-[#E2E6EC] dark:border-[#242E42] rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-[#E2E6EC] dark:border-[#242E42] bg-[#F7F8FA] dark:bg-[#0F141F] text-xs font-medium text-[#556171] dark:text-[#94A3B8]">
                <th className="py-3 px-4 whitespace-nowrap">Variable</th>
                <th className="py-3 px-4 whitespace-nowrap">Default</th>
                <th className="py-3 px-4">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#ECEFF3] dark:divide-[#1E2738]">
              {ENV_VARS.map((row) => (
                <tr key={row.name} className="hover:bg-[#F9FAFB] dark:hover:bg-[#182030] transition-colors">
                  <td className="py-3 px-4 font-mono text-xs font-medium text-[#111827] dark:text-[#F1F5F9] whitespace-nowrap">
                    {row.name}
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-xs text-[#556171] dark:text-[#94A3B8] whitespace-nowrap">
                    {row.defaultVal}
                  </td>
                  <td className="py-3 px-4 text-xs sm:text-sm text-[#4B5563] dark:text-[#CBD5E1]">
                    {row.purpose}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
