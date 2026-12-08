import { useEffect } from 'react';
import { ApproveDevicePanel } from './ApproveDevicePanel.js';

interface Props {
  onApiError: (error: unknown) => void;
  scope?: 'server' | 'hub';
  onClose: () => void;
}

/**
 * PA-224: Modal entry point opened from the overflow menu's "Approve a device…"
 * item so an operator on either phone or desktop (standalone or Hub) can
 * approve a new browser without navigating away from their active work.
 */
export function ApproveDeviceDialog({ onApiError, scope = 'server', onClose }: Props): JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Approve a device">
        <h2>Approve a device</h2>
        <ApproveDevicePanel onApiError={onApiError} scope={scope} autoFocus />
        <div className="dialog-actions" style={{ marginTop: 14 }}>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
