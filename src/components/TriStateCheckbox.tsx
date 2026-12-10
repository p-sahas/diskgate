import { useEffect, useRef } from "react";

interface TriStateCheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  onChange: () => void;
  className?: string;
}

export function TriStateCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  title,
  ariaLabel,
  onChange,
  className,
}: TriStateCheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = Boolean(indeterminate);
    }
  }, [indeterminate]);

  return (
    <input
      ref={inputRef}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      onChange={onChange}
      className={
        className ??
        "h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
      }
    />
  );
}
