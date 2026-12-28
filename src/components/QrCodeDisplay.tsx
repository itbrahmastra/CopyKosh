import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import QRCode from 'qrcode';

interface QrCodeDisplayProps {
  value: string;
  size?: number;
  downloadName?: string;
}

export function QrCodeDisplay({ value, size = 188, downloadName = 'copykosh-qr.png' }: QrCodeDisplayProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);

    QRCode.toDataURL(value, {
      width: size * 2,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#111827',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) {
          setDataUrl(url);
        }
      })
      .catch(() => {
        if (active) {
          setFailed(true);
        }
      });

    return () => {
      active = false;
    };
  }, [value, size]);

  const handleDownload = () => {
    if (!dataUrl) return;
    const anchor = document.createElement('a');
    anchor.href = dataUrl;
    anchor.download = downloadName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  if (failed) {
    return (
      <div
        className="flex items-center justify-center bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#E2E6EC] dark:border-[#242E42] rounded-lg text-xs text-[#556171] dark:text-[#94A3B8] text-center p-4"
        style={{ width: size, height: size }}
      >
        QR code unavailable. Enter the numeric code instead.
      </div>
    );
  }

  if (!dataUrl) {
    return (
      <div
        className="bg-[#F0F2F5] dark:bg-[#1E2738] rounded-lg animate-pulse"
        style={{ width: size, height: size }}
        aria-label="Generating QR code"
      />
    );
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="inline-flex items-center justify-center p-2.5 bg-white border border-[#E2E6EC] dark:border-[#2E3B52] rounded-xl">
        <img
          src={dataUrl}
          alt="QR code to open this clipboard drop on another device"
          width={size}
          height={size}
          referrerPolicy="no-referrer"
          className="block rounded"
        />
      </div>
      <button
        type="button"
        onClick={handleDownload}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-[#556171] dark:text-[#94A3B8] hover:text-[#111827] dark:hover:text-[#F1F5F9] transition-colors cursor-pointer"
      >
        <Download className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Download QR</span>
      </button>
    </div>
  );
}
