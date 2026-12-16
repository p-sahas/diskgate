import { useEffect, useRef } from "react";

export interface ContextMenuAction {
  id: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuAction[];
  onClose: () => void;
}

export function ContextMenu({
  open,
  x,
  y,
  items,
  onClose,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && e.target instanceof Node && !menuRef.current.contains(e.target)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const handleDismiss = () => onClose();

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("blur", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("blur", handleDismiss);
    };
  }, [open, onClose]);

  if (!open || items.length === 0) return null;

  const estWidth = 220;
  const estHeight = items.length * 36 + 12;
  const clampedX = Math.max(
    8,
    Math.min(x, (typeof window !== "undefined" ? window.innerWidth : x + estWidth) - estWidth - 8)
  );
  const clampedY = Math.max(
    8,
    Math.min(y, (typeof window !== "undefined" ? window.innerHeight : y + estHeight) - estHeight - 8)
  );

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{ left: clampedX, top: clampedY }}
      className="fixed z-50 min-w-[208px] rounded-lg border border-zinc-700 bg-[#111113] p-1 text-xs shadow-2xl"
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          onClick={() => {
            if (item.disabled) return;
            onClose();
            item.onSelect();
          }}
          className={`flex w-full items-center justify-between rounded-md px-3 py-2 text-left font-medium transition-colors disabled:opacity-40 ${
            item.danger
              ? "text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
              : "text-zinc-200 hover:bg-zinc-800 hover:text-white"
          }`}
        >
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  );
}
