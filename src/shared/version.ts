export const APP_VERSION = '1.5.12';
export const APP_VERSION_CODE = 10512;
export const DEFAULT_GITHUB_REPO = 'Jump2540/agy-control';

export interface GitHubReleaseAsset {
  name: string;
  size: number;
  downloadUrl: string;
  contentType?: string;
}

export interface AppUpdateCheckResult {
  checkedAt: string;
  currentVersion: string;
  latestVersion: string;
  repo: string;
  updateAvailable: boolean;
  releaseTitle: string;
  releaseNotes: string;
  publishedAt: string;
  htmlUrl: string;
  apkAsset: GitHubReleaseAsset | null;
  error?: string;
}

export function normalizeSemver(raw: string): string {
  return raw.trim().replace(/^v/i, '').split(/[-+]/)[0] || '0.0.0';
}

export function compareSemver(a: string, b: string): number {
  const pa = normalizeSemver(a)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = normalizeSemver(b)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export interface GitHubReleaseJson {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  assets?: Array<{
    name?: string;
    size?: number;
    browser_download_url?: string;
    content_type?: string;
  }>;
}

export function parseGitHubReleasePayload(
  data: GitHubReleaseJson,
  options: { repo: string; currentVersion: string },
): AppUpdateCheckResult {
  const rawTag = String(data.tag_name ?? '').trim();
  const latestVersion = normalizeSemver(rawTag || options.currentVersion);
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const apkRaw =
    assets.find(
      (a) =>
        typeof a?.name === 'string' &&
        a.name.toLowerCase().endsWith('.apk') &&
        typeof a.browser_download_url === 'string',
    ) ?? null;

  return {
    checkedAt: new Date().toISOString(),
    currentVersion: normalizeSemver(options.currentVersion),
    latestVersion,
    repo: options.repo,
    updateAvailable:
      Boolean(rawTag) && compareSemver(latestVersion, options.currentVersion) > 0,
    releaseTitle: String(data.name || rawTag || `v${latestVersion}`),
    releaseNotes: String(data.body || ''),
    publishedAt: String(data.published_at || ''),
    htmlUrl: String(
      data.html_url || `https://github.com/${options.repo}/releases`,
    ),
    apkAsset: apkRaw
      ? {
          name: String(apkRaw.name),
          size: Number(apkRaw.size) || 0,
          downloadUrl: String(apkRaw.browser_download_url),
          contentType: apkRaw.content_type,
        }
      : null,
  };
}
