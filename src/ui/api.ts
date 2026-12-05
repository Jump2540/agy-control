import type { App } from '@modelcontextprotocol/ext-apps/react-with-deps';

export interface FilePreviewPayload {
  filePath: string;
  fileName: string;
  content: string;
  sizeBytes: number;
}

export interface AgyUiBridge {
  mode: 'mcp-app' | 'standalone';
  callTool<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
  openFile(
    localPath: string,
  ): Promise<{ opened: boolean; reason?: string }>;
  sendToHostChat?(
    text: string,
    options?: { newBackgroundConversation?: boolean },
  ): Promise<void>;
  attachContext?(text: string): Promise<void>;
}

export type AppOrBridge = App | AgyUiBridge;

interface RawToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
}

function isBridge(target: AppOrBridge): target is AgyUiBridge {
  return 'mode' in target && typeof target.callTool === 'function';
}

function extractToolResult<T>(result: RawToolResult, toolName: string): T {
  if (result.isError) {
    const errText =
      result.content
        ?.map((c) => c.text ?? '')
        .filter(Boolean)
        .join('\n') || `Tool '${toolName}' failed`;
    throw new Error(errText);
  }

  if (result.structuredContent !== undefined) {
    return result.structuredContent as T;
  }

  const text = result.content
    ?.map((c) => c.text ?? '')
    .filter(Boolean)
    .join('\n');
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }
  return {} as T;
}

export function createStandaloneBridge(options: {
  baseUrl: string;
  token: string;
  onUnauthorized?: () => void;
  onOpenFilePreview?: (file: FilePreviewPayload) => void;
}): AgyUiBridge {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const token = options.token;

  async function callToolHttp<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await fetch(
      `${baseUrl}/api/v1/tools/${encodeURIComponent(name)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args),
      },
    );

    if (res.status === 401) {
      options.onUnauthorized?.();
      throw new Error('인증 토큰이 유효하지 않거나 만료되었습니다.');
    }

    const bodyText = await res.text();
    let parsed: Record<string, unknown> = {};
    if (bodyText) {
      try {
        parsed = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        throw new Error(bodyText);
      }
    }

    if (!res.ok) {
      throw new Error(
        typeof parsed.error === 'string'
          ? parsed.error
          : `Request to '${name}' failed (${res.status})`,
      );
    }

    return extractToolResult<T>(parsed as unknown as RawToolResult, name);
  }

  return {
    mode: 'standalone',
    callTool: callToolHttp,
    async openFile(localPath: string) {
      try {
        const preview = await callToolHttp<FilePreviewPayload>(
          'app_read_file_preview',
          { filePath: localPath },
        );
        options.onOpenFilePreview?.(preview);
        return { opened: true };
      } catch (err) {
        return {
          opened: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

export async function callTool<T = unknown>(
  app: AppOrBridge,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (isBridge(app)) {
    return app.callTool<T>(name, args);
  }

  const result = await app.callServerTool({
    name,
    arguments: args,
  });
  return extractToolResult<T>(result as RawToolResult, name);
}

export function localPathToFileUri(localPath: string): string {
  const normalized = localPath.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return encodeURI(`file:///${normalized}`);
  }
  if (normalized.startsWith('/')) {
    return encodeURI(`file://${normalized}`);
  }
  return encodeURI(`file:///${normalized}`);
}

export async function openFileInAuxPane(
  app: AppOrBridge,
  localPath: string,
): Promise<{ opened: boolean; reason?: string }> {
  if (isBridge(app)) {
    return app.openFile(localPath);
  }

  const uri = localPathToFileUri(localPath);
  try {
    const res = (await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      undefined as any,
    )) as { isError?: boolean } | undefined;

    if (res?.isError) {
      return {
        opened: false,
        reason: '현재 화면(전체 페이지 등)에서는 사이드 패널 파일 뷰어를 열 수 없습니다.',
      };
    }
    return { opened: true };
  } catch (err) {
    return {
      opened: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function sendChatMessage(
  app: AppOrBridge,
  text: string,
  options?: { newBackgroundConversation?: boolean },
): Promise<void> {
  if (isBridge(app)) {
    if (app.sendToHostChat) {
      await app.sendToHostChat(text, options);
      return;
    }
    throw new Error('독립 앱 모드에서는 대화 관리 탭에서 직접 대화를 실행할 수 있습니다.');
  }

  const params: Record<string, unknown> = {
    role: 'user',
    content: [{ type: 'text', text }],
  };
  if (options?.newBackgroundConversation) {
    params._meta = {
      'com.google.antigravity/message': { target: 'new' },
    };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await app.sendMessage(params as any);
}

export async function attachModelContext(
  app: AppOrBridge,
  text: string,
): Promise<void> {
  if (isBridge(app)) {
    if (app.attachContext) {
      await app.attachContext(text);
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error('컨텍스트 첨부를 지원하지 않는 환경입니다.');
  }

  await app.updateModelContext({
    content: [{ type: 'text', text }],
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatRelativeTime(iso: string): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 60) return `${Math.max(0, diffSec)}초 전`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}시간 전`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}일 전`;
  return new Date(ts).toLocaleDateString('ko-KR');
}
