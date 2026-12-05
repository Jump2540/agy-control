import {
  APP_VERSION,
  APP_VERSION_CODE,
  type AppUpdateCheckResult,
  DEFAULT_GITHUB_REPO,
  type GitHubReleaseJson,
  parseGitHubReleasePayload,
} from '../shared/version.js';

const STORAGE_REPO_KEY = 'agy_control_github_repo';
const STORAGE_AUTO_CHECK_KEY = 'agy_control_auto_update';

export interface NativeAndroidAppInfo {
  isNativeAndroid: boolean;
  packageName: string;
  versionName: string;
  versionCode: number;
  githubRepo?: string;
  sdkInt?: number;
  canRequestPackageInstalls?: boolean;
}

export interface UpdaterProgressEvent {
  phase:
    | 'checking'
    | 'downloading'
    | 'permission_required'
    | 'installing'
    | 'ready'
    | 'error';
  progress?: number;
  message?: string;
  result?: AppUpdateCheckResult;
}

interface AgyAndroidBridge {
  getAppInfo(): string;
  checkForUpdate(repo: string): void;
  downloadAndInstallUpdate(apkUrl: string, version: string): void;
  openExternalUrl?(url: string): void;
  openInstallPermissionSettings?(): void;
}

declare global {
  interface Window {
    AgyAndroid?: AgyAndroidBridge;
    __agyUpdaterEvent?: (rawJson: string) => void;
    __agyHandleBack?: () => 'handled' | 'exit';
  }
}

export function getNativeAndroidInfo(): NativeAndroidAppInfo | null {
  if (typeof window === 'undefined' || !window.AgyAndroid?.getAppInfo) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      window.AgyAndroid.getAppInfo(),
    ) as NativeAndroidAppInfo;
    if (parsed && parsed.isNativeAndroid) return parsed;
  } catch {
    // ignore
  }
  return null;
}

export function getInstalledAppVersion(): {
  versionName: string;
  versionCode: number;
  isNativeAndroid: boolean;
} {
  const native = getNativeAndroidInfo();
  if (native) {
    return {
      versionName: native.versionName || APP_VERSION,
      versionCode: native.versionCode || APP_VERSION_CODE,
      isNativeAndroid: true,
    };
  }
  return {
    versionName: APP_VERSION,
    versionCode: APP_VERSION_CODE,
    isNativeAndroid: false,
  };
}

export function getConfiguredGithubRepo(): string {
  if (typeof window !== 'undefined') {
    const saved = window.localStorage.getItem(STORAGE_REPO_KEY)?.trim();
    if (saved) return saved;
    const native = getNativeAndroidInfo();
    if (native?.githubRepo?.trim()) return native.githubRepo.trim();
  }
  return DEFAULT_GITHUB_REPO;
}

export function setConfiguredGithubRepo(repo: string): string {
  const cleaned = repo
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (typeof window !== 'undefined') {
    if (cleaned) {
      window.localStorage.setItem(STORAGE_REPO_KEY, cleaned);
    } else {
      window.localStorage.removeItem(STORAGE_REPO_KEY);
    }
  }
  return cleaned || DEFAULT_GITHUB_REPO;
}

export function getAutoUpdateEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  return window.localStorage.getItem(STORAGE_AUTO_CHECK_KEY) !== 'false';
}

export function setAutoUpdateEnabled(enabled: boolean): void {
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(
      STORAGE_AUTO_CHECK_KEY,
      enabled ? 'true' : 'false',
    );
  }
}

export async function checkGitHubAppUpdate(
  repoInput?: string,
): Promise<AppUpdateCheckResult> {
  const repo = setConfiguredGithubRepo(repoInput ?? getConfiguredGithubRepo());
  const { versionName } = getInstalledAppVersion();

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/releases/latest`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
        },
      },
    );
    if (!res.ok) {
      const msg =
        res.status === 404
          ? `GitHub 릴리즈(${repo})를 찾을 수 없습니다. (저장소 또는 첫 릴리즈 생성 확인)`
          : `GitHub API 오류 (HTTP ${res.status})`;
      return {
        checkedAt: new Date().toISOString(),
        currentVersion: versionName,
        latestVersion: versionName,
        repo,
        updateAvailable: false,
        releaseTitle: '',
        releaseNotes: '',
        publishedAt: '',
        htmlUrl: `https://github.com/${repo}/releases`,
        apkAsset: null,
        error: msg,
      };
    }

    const payload = (await res.json()) as GitHubReleaseJson;
    return parseGitHubReleasePayload(payload, {
      repo,
      currentVersion: versionName,
    });
  } catch (err) {
    return {
      checkedAt: new Date().toISOString(),
      currentVersion: versionName,
      latestVersion: versionName,
      repo,
      updateAvailable: false,
      releaseTitle: '',
      releaseNotes: '',
      publishedAt: '',
      htmlUrl: `https://github.com/${repo}/releases`,
      apkAsset: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function startNativeApkUpdate(
  apkUrl: string,
  version: string,
): boolean {
  if (
    typeof window !== 'undefined' &&
    window.AgyAndroid?.downloadAndInstallUpdate
  ) {
    window.AgyAndroid.downloadAndInstallUpdate(apkUrl, version);
    return true;
  }
  return false;
}

export function openExternalReleasePage(url: string): void {
  if (typeof window === 'undefined') return;
  if (window.AgyAndroid?.openExternalUrl) {
    window.AgyAndroid.openExternalUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
