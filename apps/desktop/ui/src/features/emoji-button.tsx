import { Smile } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../components/ui/button";

const EmojiPicker = lazy(() => import("./emoji-picker"));

export function EmojiButton({ label, className, disabled, onSelect }: {
  label: string;
  className?: string;
  disabled?: boolean;
  onSelect: (emoji: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const button = anchor;
    const element = panel.current;
    if (!button || !element) return;

    function position() {
      if (!button || !element) return;
      const bounds = button.getBoundingClientRect();
      const width = Math.min(330, window.innerWidth - 16);
      const above = bounds.top - 8;
      const below = window.innerHeight - bounds.bottom - 8;
      const fitsAbove = above >= 330 || above > below;
      element.style.width = `${width}px`;
      element.style.left = `${Math.max(8, Math.min(bounds.right - width, window.innerWidth - width - 8))}px`;
      element.style.maxHeight = `${Math.min(338, (fitsAbove ? above : below) - 8)}px`;
      element.style.top = fitsAbove ? "auto" : `${bounds.bottom + 8}px`;
      element.style.bottom = fitsAbove ? `${window.innerHeight - bounds.top + 8}px` : "auto";
    }

    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target) && !button?.contains(event.target)) {
        setOpen(false);
      }
    }

    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss);
    };
  }, [anchor, open]);

  function close() {
    setOpen(false);
    anchor?.focus();
  }

  const page = open ? anchor?.closest(".server-page") : null;
  return (
    <>
      <Button ref={setAnchor} variant="ghost" className={className} aria-label={label} title={label}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (open && event.key === "Escape") {
            event.stopPropagation();
            close();
          }
        }}>
        <Smile size={17} aria-hidden="true" />
      </Button>
      {page && createPortal(
        <div className="emoji-popover" id={id} ref={panel} role="dialog" aria-label={label} onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            close();
          }
        }}>
          <Suspense fallback={<p role="status">Загружаем эмодзи…</p>}>
            <EmojiPicker onSelect={(emoji) => {
              close();
              if (!disabled) onSelect(emoji);
            }} />
          </Suspense>
        </div>, page)}
    </>
  );
}
