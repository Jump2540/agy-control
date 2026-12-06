import React, { useEffect } from 'react';
import { X } from 'lucide-react';

export interface ToastState {
  id: number;
  kind: 'info' | 'success' | 'error';
  message: string;
}

export function Toast({
  toast,
  onClose,
}: {
  toast: ToastState | null;
  onClose: () => void;
}) {
  if (!toast) return null;
  return (
    <div key={toast.id} className={`toast-banner ${toast.kind}`} role="status">
      <span>{toast.message}</span>
      <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="닫기">
        <X size={14} />
      </button>
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <strong>{title}</strong>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="창 닫기">
            <X size={15} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
