import { useRef, type ClipboardEvent, type KeyboardEvent } from 'react';

interface CodeInputProps {
  value: string;
  onChange: (value: string) => void;
  onComplete?: (code: string) => void;
  disabled?: boolean;
}

export function CodeInput({ value, onChange, onComplete, disabled = false }: CodeInputProps) {
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = Array.from({ length: 6 }, (_, i) => value[i] || '');

  const focusIndex = (index: number) => {
    const clamped = Math.max(0, Math.min(5, index));
    inputRefs.current[clamped]?.focus();
    inputRefs.current[clamped]?.select();
  };

  const commitValue = (nextRaw: string) => {
    const cleaned = nextRaw.replace(/\D/g, '').slice(0, 6);
    onChange(cleaned);
    if (cleaned.length === 6 && onComplete) {
      onComplete(cleaned);
    }
  };

  const handleChange = (index: number, raw: string) => {
    const onlyDigits = raw.replace(/\D/g, '');
    if (!onlyDigits) {
      const next = digits.map((d, i) => (i === index ? '' : d)).join('');
      onChange(next);
      return;
    }

    if (onlyDigits.length > 1) {
      const chars = [...digits];
      for (let offset = 0; offset < onlyDigits.length && index + offset < 6; offset += 1) {
        chars[index + offset] = onlyDigits[offset];
      }
      const joined = chars.join('');
      commitValue(joined);
      focusIndex(Math.min(5, index + onlyDigits.length));
      return;
    }

    const chars = [...digits];
    chars[index] = onlyDigits;
    const joined = chars.join('');
    commitValue(joined);
    if (index < 5) {
      focusIndex(index + 1);
    }
  };

  const handleKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (digits[index]) {
        const chars = [...digits];
        chars[index] = '';
        onChange(chars.join(''));
      } else if (index > 0) {
        const chars = [...digits];
        chars[index - 1] = '';
        onChange(chars.join(''));
        focusIndex(index - 1);
      }
      e.preventDefault();
    } else if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault();
      focusIndex(index - 1);
    } else if (e.key === 'ArrowRight' && index < 5) {
      e.preventDefault();
      focusIndex(index + 1);
    } else if (e.key === 'Enter' && value.length === 6 && onComplete) {
      e.preventDefault();
      onComplete(value);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (!pasted) return;
    e.preventDefault();
    commitValue(pasted);
    focusIndex(Math.min(5, pasted.length));
  };

  return (
    <div className="flex items-center justify-center gap-2 sm:gap-2.5" role="group" aria-label="6-digit retrieval code">
      {digits.map((digit, index) => (
        <div key={index} className="flex items-center gap-2 sm:gap-2.5">
          {index === 3 && (
            <span className="text-[#9AA5B4] dark:text-[#4B5B73] font-mono text-xl select-none" aria-hidden="true">
              -
            </span>
          )}
          <input
            ref={(el) => {
              inputRefs.current[index] = el;
            }}
            type="text"
            inputMode="numeric"
            autoComplete={index === 0 ? 'one-time-code' : 'off'}
            maxLength={6}
            value={digit}
            disabled={disabled}
            onChange={(e) => handleChange(index, e.target.value)}
            onKeyDown={(e) => handleKeyDown(index, e)}
            onPaste={handlePaste}
            aria-label={`Digit ${index + 1} of 6`}
            className="w-11 h-14 sm:w-12 sm:h-15 text-center font-mono tabular-nums text-2xl font-semibold text-[#111827] dark:text-[#F1F5F9] bg-[#F7F8FA] dark:bg-[#0F141F] border border-[#CBD3DE] dark:border-[#2E3B52] rounded-lg transition-colors hover:border-[#9AA5B4] dark:hover:border-[#475569] focus:bg-white dark:focus:bg-[#161E2E] focus:border-[#1D4ED8] dark:focus:border-[#3B82F6] disabled:opacity-50"
          />
        </div>
      ))}
    </div>
  );
}
