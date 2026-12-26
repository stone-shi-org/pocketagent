import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon.js';

const IMAGE_ACCEPT = 'image/jpeg,image/png,image/gif,image/webp';

interface Props {
  /** The files the user picked from the menu's "Add photos & files" item. */
  onFiles: (files: File[]) => void;
  /**
   * PA-136: any type, several at once. Off where only an inline image can be
   * sent, which keeps the picker honest about what will work there.
   */
  anyFile?: boolean;
  disabled?: boolean;
  /** Optional ref forwarded to the underlying file input. */
  inputRef?: React.RefObject<HTMLInputElement>;
  /**
   * PA-349: Opt-in native VisionKit document & whiteboard scanner action.
   * Provided only when `nativeBridge.capabilities.documentScanner === true`;
   * omitted in regular browsers so the menu stays identical there.
   */
  onScanDocument?: () => void;
  /** Optional subtitle shown under "Scan Document" in the picker menu. */
  scanDocumentDetail?: string;
  /**
   * PA-358: Opt-in native VisionKit Live Text camera OCR & QR scanner action.
   * Provided only when `nativeBridge.capabilities.liveTextScanner === true`;
   * omitted in regular browsers so the menu stays identical there.
   */
  onScanLiveText?: () => void;
  /** Optional subtitle shown under "Scan Live Text" in the picker menu. */
  scanLiveTextDetail?: string;
}

/**
 * The "+" attach trigger, shared between `PromptBox` (a live chat) and
 * `ComposerPage` (starting one).
 *
 * A click opens a small popup menu rather than the file picker directly —
 * the same shape most web chat UIs use for this button, and the point of it:
 * today the menu has exactly one item ("Add photos & files"), but nothing
 * about the trigger has to change to add "Add from library" or anything else
 * later, only another row here.
 */
export function AttachButton({
  onFiles,
  anyFile = false,
  disabled = false,
  inputRef,
  onScanDocument,
  scanDocumentDetail,
  onScanLiveText,
  scanLiveTextDetail,
}: Props): JSX.Element {
  const [open, setOpen] = useState(false);
  const fallbackRef = useRef<HTMLInputElement>(null);
  const fileInputRef = inputRef ?? fallbackRef;
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Same outside-click/Escape dismissal as PromptBox's own model picker —
  // a document-level listener so Escape works regardless of what currently
  // has focus, not just while the trigger button itself does.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpen(false);
    }
    function onPointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        // No `accept` at all for files, rather than `*/*`: some mobile
        // browsers read an explicit wildcard as "photos only".
        {...(anyFile ? { multiple: true } : { accept: IMAGE_ACCEPT })}
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = ''; // lets the same file be picked again later
          if (files.length > 0) onFiles(files);
        }}
      />
      <button
        type="button"
        className="attach-btn"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Add photos & files"
        ref={triggerRef}
      >
        <Icon name="plus" size={19} />
      </button>
      {open && (
        <div className="attach-menu" role="menu" ref={menuRef}>
          <button
            type="button"
            role="menuitem"
            onMouseDown={(e) => {
              // mousedown, not click — same reasoning as PromptBox's slash
              // picker: fires before the textarea's own blur, so the tap
              // registers instead of the menu vanishing first.
              e.preventDefault();
              setOpen(false);
              fileInputRef.current?.click();
            }}
          >
            <Icon name="attach" size={17} />
            <span className="attach-menu-text">
              <span className="attach-menu-title">Add photos &amp; files</span>
              <span className="attach-menu-detail">Upload from this device</span>
            </span>
          </button>
          {onScanDocument && (
            <button
              type="button"
              role="menuitem"
              data-testid="attach-menu-scan-document"
              onMouseDown={(e) => {
                e.preventDefault();
                setOpen(false);
                onScanDocument();
              }}
            >
              <Icon name="scan" size={17} />
              <span className="attach-menu-text">
                <span className="attach-menu-title">Scan Document</span>
                <span className="attach-menu-detail">
                  {scanDocumentDetail ?? 'Scan paper or whiteboard'}
                </span>
              </span>
            </button>
          )}
          {onScanLiveText && (
            <button
              type="button"
              role="menuitem"
              data-testid="attach-menu-live-text"
              onMouseDown={(e) => {
                e.preventDefault();
                setOpen(false);
                onScanLiveText();
              }}
            >
              <Icon name="live-text" size={17} />
              <span className="attach-menu-text">
                <span className="attach-menu-title">Scan Live Text</span>
                <span className="attach-menu-detail">
                  {scanLiveTextDetail ?? 'Extract text or QR codes with camera'}
                </span>
              </span>
            </button>
          )}
        </div>
      )}
    </>
  );
}
