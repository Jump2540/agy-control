import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Image as ImageIcon,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  type AppOrBridge,
  formatBytes,
  resolvePreviewMediaUrl,
  saveMediaToDevice,
} from '../api.js';
import { triggerHaptic } from '../feedback.js';

export interface LightboxItem {
  src: string;
  alt?: string;
  isLocalFile?: boolean;
  mimeType?: string;
  conversationId?: string;
  sizeBytes?: number;
}

type ToastFn = (kind: 'info' | 'success' | 'error', msg: string) => void;

export function useResolvedMedia(
  app: AppOrBridge | undefined,
  src: string,
  options: {
    isLocalFile?: boolean;
    conversationId?: string;
    enabled?: boolean;
  } = {},
) {
  const { isLocalFile = false, conversationId, enabled = true } = options;
  const directReady =
    src.startsWith('data:image/') ||
    src.startsWith('blob:') ||
    (!isLocalFile && (src.startsWith('https://') || src.startsWith('http://')));

  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() =>
    directReady ? src : null,
  );
  const [mimeType, setMimeType] = useState<string | undefined>(undefined);
  const [sizeBytes, setSizeBytes] = useState<number | undefined>(undefined);
  const [fileName, setFileName] = useState<string>(
    () => src.split(/[\\/]/).pop()?.split('?')[0] || 'image',
  );
  const [loading, setLoading] = useState<boolean>(() => !directReady && enabled);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!enabled || !src) return;
    if (directReady) {
      setResolvedUrl(src);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    void resolvePreviewMediaUrl(app, src, { isLocalFile, conversationId })
      .then((res) => {
        if (cancelled) return;
        setResolvedUrl(res.url);
        if (res.mimeType) setMimeType(res.mimeType);
        if (typeof res.sizeBytes === 'number') setSizeBytes(res.sizeBytes);
        if (res.fileName) setFileName(res.fileName);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [app, src, isLocalFile, conversationId, directReady, enabled, reloadTick]);

  return {
    resolvedUrl,
    mimeType,
    sizeBytes,
    fileName,
    loading,
    error,
    retry: () => setReloadTick((n) => n + 1),
  };
}

export function MediaThumbnail({
  item,
  app,
  variant = 'card',
  onOpen,
  onToast,
}: {
  item: LightboxItem;
  app?: AppOrBridge;
  variant?: 'card' | 'inline' | 'user' | 'strip';
  onOpen?: (resolvedUrl?: string) => void;
  onToast?: ToastFn;
}) {
  const { resolvedUrl, sizeBytes, fileName, loading, error, retry } =
    useResolvedMedia(app, item.src, {
      isLocalFile: item.isLocalFile,
      conversationId: item.conversationId,
    });
  const [imgBroken, setImgBroken] = useState(false);

  const label = item.alt?.trim() || fileName || '이미지';

  if (loading) {
    return (
      <div
        className={`v6-media-thumb is-loading is-${variant}`}
        aria-label={`이미지 불러오는 중: ${label}`}
      >
        <div className="v6-media-skeleton" />
        <span className="v6-media-loading-label">
          <ImageIcon size={14} aria-hidden="true" />
          <span className="nav-title-ellipsis">{label}</span>
        </span>
      </div>
    );
  }

  if (error || !resolvedUrl || imgBroken) {
    return (
      <div className={`v6-media-thumb is-error is-${variant}`}>
        <div className="v6-media-err-main">
          <ImageIcon size={15} aria-hidden="true" />
          <div className="v6-media-err-text">
            <div className="v6-media-err-title">{label}</div>
            <div className="v6-media-err-sub">
              {error || '이미지를 표시할 수 없습니다.'}
            </div>
          </div>
        </div>
        <div className="v6-media-err-actions">
          <button
            type="button"
            className="chat-code-btn"
            onClick={() => {
              setImgBroken(false);
              retry();
            }}
          >
            <RefreshCw size={12} />
            <span>다시 시도</span>
          </button>
          <button
            type="button"
            className="chat-code-btn"
            onClick={() => {
              void navigator.clipboard?.writeText(item.src).then(() => {
                onToast?.('success', '이미지 경로를 복사했습니다.');
              });
            }}
          >
            <Copy size={12} />
            <span>경로 복사</span>
          </button>
        </div>
      </div>
    );
  }

  if (variant === 'inline') {
    return (
      <button
        type="button"
        className="v6-inline-img-btn"
        onClick={() => {
          triggerHaptic('light');
          onOpen?.(resolvedUrl);
        }}
        title={`이미지 확대: ${label}`}
      >
        <img
          src={resolvedUrl}
          alt={label}
          className="v6-inline-img"
          loading="lazy"
          decoding="async"
          onError={() => setImgBroken(true)}
        />
        <span className="v6-inline-img-cap">
          <ZoomIn size={11} aria-hidden="true" />
          <span>{label}</span>
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`v6-media-thumb is-${variant}`}
      onClick={() => {
        triggerHaptic('light');
        onOpen?.(resolvedUrl);
      }}
      title={`확대 보기: ${label}`}
    >
      <img
        src={resolvedUrl}
        alt={label}
        className="v6-media-img"
        loading="lazy"
        decoding="async"
        onError={() => setImgBroken(true)}
      />
      <span className="v6-media-badge" aria-hidden="true">
        <ZoomIn size={12} />
      </span>
      {(item.alt || typeof sizeBytes === 'number') && variant === 'card' && (
        <span className="v6-media-caption">
          <span className="v6-media-caption-title">{label}</span>
          {typeof sizeBytes === 'number' && sizeBytes > 0 && (
            <span className="v6-media-caption-size mono">
              {formatBytes(sizeBytes)}
            </span>
          )}
        </span>
      )}
    </button>
  );
}

export function ImageLightbox({
  items,
  initialIndex = 0,
  app,
  onClose,
  onToast,
}: {
  items: LightboxItem[];
  initialIndex?: number;
  app?: AppOrBridge;
  onClose: () => void;
  onToast?: ToastFn;
}) {
  const [index, setIndex] = useState(() =>
    Math.min(Math.max(0, initialIndex), Math.max(0, items.length - 1)),
  );
  const [zoom, setZoom] = useState(1);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [saving, setSaving] = useState(false);

  const current = items[index] ?? items[0];
  const { resolvedUrl, mimeType, sizeBytes, fileName, loading, error, retry } =
    useResolvedMedia(app, current?.src ?? '', {
      isLocalFile: current?.isLocalFile,
      conversationId: current?.conversationId,
      enabled: Boolean(current),
    });

  useEffect(() => {
    setZoom(1);
    setDims(null);
  }, [index, current?.src]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as unknown as {
      __agyCloseActiveOverlay?: (() => boolean) | null;
    };
    const prev = win.__agyCloseActiveOverlay;
    win.__agyCloseActiveOverlay = () => {
      onClose();
      return true;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && items.length > 1) {
        setIndex((i) => (i - 1 + items.length) % items.length);
      } else if (e.key === 'ArrowRight' && items.length > 1) {
        setIndex((i) => (i + 1) % items.length);
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (win.__agyCloseActiveOverlay) {
        win.__agyCloseActiveOverlay = prev ?? null;
      }
    };
  }, [onClose, items.length]);

  if (!current || typeof document === 'undefined') return null;

  const title = current.alt?.trim() || fileName || '이미지 미리보기';

  async function handleSave() {
    if (!resolvedUrl || saving) return;
    setSaving(true);
    try {
      const res = await saveMediaToDevice(
        resolvedUrl,
        fileName || 'image.png',
        mimeType || current.mimeType || 'image/png',
      );
      triggerHaptic('success');
      onToast?.(
        'success',
        res.method === 'android'
          ? `다운로드 폴더에 저장됨: ${fileName}`
          : `이미지 다운로드 시작: ${fileName}`,
      );
    } catch (err) {
      triggerHaptic('error');
      onToast?.(
        'error',
        err instanceof Error ? err.message : '이미지 저장에 실패했습니다.',
      );
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <div
      className="v6-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="v6-lightbox-header">
        <div className="v6-lightbox-title-wrap">
          <strong className="v6-lightbox-title">{title}</strong>
          <div className="v6-lightbox-meta mono">
            {items.length > 1 && <span>{index + 1} / {items.length}</span>}
            {dims && (
              <span>
                {dims.w}×{dims.h}
              </span>
            )}
            {typeof (sizeBytes ?? current.sizeBytes) === 'number' &&
              (sizeBytes ?? current.sizeBytes ?? 0) > 0 && (
                <span>{formatBytes(sizeBytes ?? current.sizeBytes ?? 0)}</span>
              )}
          </div>
        </div>
        <div className="v6-lightbox-actions">
          <button
            type="button"
            className="v6-lightbox-btn"
            title="축소"
            aria-label="이미지 축소"
            disabled={zoom <= 1}
            onClick={() => setZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))}
          >
            <ZoomOut size={16} />
          </button>
          <button
            type="button"
            className="v6-lightbox-btn mono"
            title="배율 전환"
            onClick={() => setZoom((z) => (z > 1 ? 1 : 2))}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="v6-lightbox-btn"
            title="확대"
            aria-label="이미지 확대"
            disabled={zoom >= 3}
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.5).toFixed(1))))}
          >
            <ZoomIn size={16} />
          </button>
          {resolvedUrl && (
            <button
              type="button"
              className="v6-lightbox-btn"
              title="기기에 저장"
              aria-label="이미지 저장"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <Download size={16} />
            </button>
          )}
          <button
            type="button"
            className="v6-lightbox-btn"
            title="경로 복사"
            aria-label="파일 경로 복사"
            onClick={() => {
              void navigator.clipboard?.writeText(current.src).then(() => {
                triggerHaptic('success');
                onToast?.('success', '파일 경로를 복사했습니다.');
              });
            }}
          >
            <Copy size={15} />
          </button>
          <button
            type="button"
            className="v6-lightbox-btn is-close"
            title="닫기"
            aria-label="라이트박스 닫기"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
      </div>

      <div
        className="v6-lightbox-stage"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {items.length > 1 && (
          <button
            type="button"
            className="v6-lightbox-nav is-prev"
            aria-label="이전 이미지"
            onClick={(e) => {
              e.stopPropagation();
              setIndex((i) => (i - 1 + items.length) % items.length);
            }}
          >
            <ChevronLeft size={22} />
          </button>
        )}

        <div className="v6-lightbox-scroll">
          {loading && (
            <div className="v6-lightbox-state">
              <div className="chat-skeleton" style={{ width: 180, height: 18 }} />
              <span>이미지를 불러오는 중...</span>
            </div>
          )}
          {!loading && error && (
            <div className="v6-lightbox-state is-error">
              <p>{error}</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => retry()}
              >
                <RefreshCw size={13} />
                다시 시도
              </button>
            </div>
          )}
          {!loading && !error && resolvedUrl && (
            <img
              src={resolvedUrl}
              alt={title}
              className={`v6-lightbox-img ${zoom > 1 ? 'is-zoomed' : ''}`}
              style={
                zoom > 1
                  ? {
                      width: `${Math.round(zoom * 100)}%`,
                      maxWidth: 'none',
                      maxHeight: 'none',
                    }
                  : undefined
              }
              onClick={(e) => {
                e.stopPropagation();
                setZoom((z) => (z > 1 ? 1 : 2));
              }}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0) {
                  setDims({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
            />
          )}
        </div>

        {items.length > 1 && (
          <button
            type="button"
            className="v6-lightbox-nav is-next"
            aria-label="다음 이미지"
            onClick={(e) => {
              e.stopPropagation();
              setIndex((i) => (i + 1) % items.length);
            }}
          >
            <ChevronRight size={22} />
          </button>
        )}
      </div>

      <div className="v6-lightbox-footer">
        <span className="v6-lightbox-path mono">{current.src}</span>
      </div>
    </div>,
    document.body,
  );
}
