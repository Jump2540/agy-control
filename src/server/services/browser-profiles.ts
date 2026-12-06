import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgyEventType,
  BrowserEngineType,
  BrowserOAuthCapabilityReport,
  BrowserProfileRecord,
  InstalledBrowserBinary,
} from '../../shared/types.js';
import type { AntigravityPaths } from '../paths.js';
import { pathExists } from '../paths.js';
import {
  readAccountsRegistry,
  readBrowserProfilesStore,
  writeAccountsRegistry,
  writeBrowserProfilesStore,
} from './account-store.js';

const execFileAsync = promisify(execFile);

interface LocalStateInfoCacheEntry {
  name?: string;
  user_name?: string;
  gaia_name?: string;
  hosted_domain?: string;
  active_time?: number;
}

interface ChromiumLocalStateJson {
  profile?: {
    info_cache?: Record<string, LocalStateInfoCacheEntry>;
    last_used?: string;
    last_active_profiles?: string[];
  };
}

export interface BrowserLaunchResult {
  ok: boolean;
  pid: number | null;
  executablePath: string;
  profileDirectory: string;
  engine: BrowserEngineType;
  handoffToRunningInstance: boolean;
  exitedEarlyCode: number | null;
  errorCode?: 'BROWSER_NOT_FOUND' | 'PROFILE_MISSING' | 'BROWSER_LAUNCH_FAILED';
  errorMessage?: string;
  child: ChildProcess | null;
}

function makeProfileId(engine: BrowserEngineType, profileDirectory: string): string {
  return `${engine}:${profileDirectory.trim()}`;
}

function defaultUserDataDir(engine: BrowserEngineType): string {
  if (engine === 'chrome') {
    const override = process.env.AGY_CHROME_USER_DATA_DIR?.trim();
    if (override) return override;
    if (process.platform === 'win32') {
      return path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'Google',
        'Chrome',
        'User Data',
      );
    }
    if (process.platform === 'darwin') {
      return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
    }
    return path.join(os.homedir(), '.config', 'google-chrome');
  }

  if (engine === 'edge') {
    const override = process.env.AGY_EDGE_USER_DATA_DIR?.trim();
    if (override) return override;
    if (process.platform === 'win32') {
      return path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'Microsoft',
        'Edge',
        'User Data',
      );
    }
    if (process.platform === 'darwin') {
      return path.join(os.homedir(), 'Library', 'Application Support', 'Microsoft Edge');
    }
    return path.join(os.homedir(), '.config', 'microsoft-edge');
  }

  return os.tmpdir();
}

function browserBinaryCandidates(engine: BrowserEngineType): string[] {
  if (engine === 'chrome') {
    const envBin = process.env.AGY_CHROME_BIN?.trim();
    if (envBin) return envBin.toLowerCase() === 'none' ? [] : [envBin];
    if (process.platform === 'win32') {
      return [
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google\\Chrome\\Application\\chrome.exe'),
      ];
    }
    if (process.platform === 'darwin') {
      return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
    }
    return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  }

  if (engine === 'edge') {
    const envBin = process.env.AGY_EDGE_BIN?.trim();
    if (envBin) return envBin.toLowerCase() === 'none' ? [] : [envBin];
    if (process.platform === 'win32') {
      return [
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft\\Edge\\Application\\msedge.exe'),
      ];
    }
    if (process.platform === 'darwin') {
      return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
    }
    return ['/usr/bin/microsoft-edge'];
  }

  return [];
}

let cachedDefaultProgId: { value: string | null; checkedAt: number } | null = null;
const PROG_ID_CACHE_TTL_MS = 30_000;

async function resolveDefaultHttpsProgId(): Promise<string | null> {
  if (process.env.AGY_TEST_DEFAULT_PROGID !== undefined) {
    const val = process.env.AGY_TEST_DEFAULT_PROGID.trim();
    return val || null;
  }
  if (process.platform !== 'win32') return null;
  if (
    cachedDefaultProgId &&
    Date.now() - cachedDefaultProgId.checkedAt < PROG_ID_CACHE_TTL_MS
  ) {
    return cachedDefaultProgId.value;
  }
  try {
    const { stdout } = await execFileAsync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
        '/v',
        'ProgId',
      ],
      { timeout: 3000, windowsHide: true },
    );
    const match = stdout.match(/ProgId\s+REG_SZ\s+([^\r\n]+)/i);
    const value = match ? match[1].trim() : null;
    cachedDefaultProgId = { value, checkedAt: Date.now() };
    return value;
  } catch {
    return null;
  }
}

function chromeEpochSecondsToIso(sec: unknown): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  // Local State `active_time` may be Unix seconds (~1.79e9) or Chrome FILETIME microseconds; guard range safely.
  if (sec > 1_000_000_000 && sec < 10_000_000_000) {
    return new Date(sec * 1000).toISOString();
  }
  return null;
}

/**
 * Manages Chromium (Chrome/Edge) profile enumeration, account linking,
 * non-intrusive browser launch targeting (`--profile-directory`), and OAuth capability audits.
 * Never reads browser cookies, passwords, Login Data, or OS encryption keys.
 */
export class BrowserProfileManager {
  private readonly getPathsFn: () => Promise<AntigravityPaths>;
  private readonly emitEventFn: (
    type: AgyEventType,
    summary: string,
    payload?: Record<string, unknown>,
  ) => Promise<void>;

  constructor(options: {
    getPaths: () => Promise<AntigravityPaths>;
    emitEvent: (
      type: AgyEventType,
      summary: string,
      payload?: Record<string, unknown>,
    ) => Promise<void>;
  }) {
    this.getPathsFn = options.getPaths;
    this.emitEventFn = options.emitEvent;
  }

  async detectInstalledBrowsers(): Promise<{
    progId: string | null;
    browsers: InstalledBrowserBinary[];
  }> {
    const progId = await resolveDefaultHttpsProgId();
    const progLower = (progId || '').toLowerCase();

    const engines: Array<{ engine: BrowserEngineType; displayName: string }> = [
      { engine: 'chrome', displayName: 'Google Chrome' },
      { engine: 'edge', displayName: 'Microsoft Edge' },
    ];

    const browsers: InstalledBrowserBinary[] = [];
    for (const item of engines) {
      const candidates = browserBinaryCandidates(item.engine);
      let resolvedExe: string | null = null;
      for (const c of candidates) {
        if (await pathExists(c)) {
          resolvedExe = c;
          break;
        }
      }
      const userDataDir = defaultUserDataDir(item.engine);
      const isDefault =
        item.engine === 'chrome'
          ? progLower.includes('chrome')
          : progLower.includes('edge');

      if (resolvedExe || (await pathExists(path.join(userDataDir, 'Local State')))) {
        browsers.push({
          engine: item.engine,
          displayName: item.displayName,
          executablePath: resolvedExe || candidates[0] || item.engine,
          userDataDir,
          isOsDefaultHttpsHandler: isDefault,
          exists: Boolean(resolvedExe),
        });
      }
    }

    return { progId, browsers };
  }

  /**
   * Scans Chrome/Edge `User Data\Local State` (`profile.info_cache`) for profile directory names and Google email labels.
   * Merges cleanly with stored manual profiles and existing account links without dropping history.
   */
  async scanAndSyncProfiles(paths?: AntigravityPaths): Promise<{
    progId: string | null;
    browsers: InstalledBrowserBinary[];
    profiles: BrowserProfileRecord[];
  }> {
    const p = paths ?? (await this.getPathsFn());
    const { progId, browsers } = await this.detectInstalledBrowsers();
    const existingStored = await readBrowserProfilesStore(p);
    const existingById = new Map(existingStored.map((item) => [item.id, item]));
    const reg = await readAccountsRegistry(p);
    const now = new Date().toISOString();

    const mergedById = new Map<string, BrowserProfileRecord>();

    for (const browser of browsers) {
      const localStatePath = path.join(browser.userDataDir, 'Local State');
      if (!(await pathExists(localStatePath))) continue;
      let parsed: ChromiumLocalStateJson | null = null;
      try {
        const raw = await fs.readFile(localStatePath, 'utf8');
        parsed = JSON.parse(raw) as ChromiumLocalStateJson;
      } catch {
        parsed = null;
      }
      const cache = parsed?.profile?.info_cache;
      if (!cache || typeof cache !== 'object') continue;

      for (const [profileDir, info] of Object.entries(cache)) {
        const cleanDir = profileDir.trim();
        if (!cleanDir) continue;
        const id = makeProfileId(browser.engine, cleanDir);
        const prev = existingById.get(id);
        const profPath = path.join(browser.userDataDir, cleanDir);
        const exists = await pathExists(profPath);
        const rawEmail = typeof info.user_name === 'string' && info.user_name.trim()
          ? info.user_name.trim()
          : prev?.detectedEmail ?? null;

        // Auto-match unlinked profile to matching email OAuth account when safe
        let linkedAccId = prev?.linkedAccountId ?? null;
        if (!linkedAccId && rawEmail) {
          const emailLower = rawEmail.toLowerCase();
          const matchedAcc = reg.accounts.find(
            (a) =>
              a.email?.toLowerCase() === emailLower &&
              (a.authMethod === 'oauth-personal' ||
                a.authMethod === 'oauth-business' ||
                a.authMethod === 'terminal-login'),
          );
          if (matchedAcc) {
            linkedAccId = matchedAcc.id;
          }
        }

        mergedById.set(id, {
          id,
          engine: browser.engine,
          displayName:
            (typeof info.name === 'string' && info.name.trim()) ||
            prev?.displayName ||
            cleanDir,
          profileDirectory: cleanDir,
          userDataDir: browser.userDataDir,
          executablePath: browser.exists ? browser.executablePath : prev?.executablePath ?? null,
          detectedEmail: rawEmail,
          gaiaName:
            typeof info.gaia_name === 'string' && info.gaia_name.trim()
              ? info.gaia_name.trim()
              : prev?.gaiaName ?? null,
          hostedDomain:
            typeof info.hosted_domain === 'string' &&
            info.hosted_domain.trim() &&
            info.hosted_domain !== 'NO_HOSTED_DOMAIN'
              ? info.hosted_domain.trim()
              : prev?.hostedDomain ?? null,
          isDefaultOsBrowserProfile: browser.isOsDefaultHttpsHandler,
          profileExists: exists,
          lastActiveAt: chromeEpochSecondsToIso(info.active_time) ?? prev?.lastActiveAt ?? null,
          lastAuthSuccessAt: prev?.lastAuthSuccessAt ?? null,
          lastAuthError: prev?.lastAuthError ?? null,
          linkedAccountId: linkedAccId,
          source: prev?.source === 'manual' ? 'manual' : 'auto-detected',
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        });
      }
    }

    // Retain manual profiles and previously stored records with refreshed disk existence check
    for (const old of existingStored) {
      if (mergedById.has(old.id)) continue;
      const browserMatch = browsers.find((b) => b.engine === old.engine);
      const exists = await pathExists(path.join(old.userDataDir, old.profileDirectory));
      mergedById.set(old.id, {
        ...old,
        executablePath:
          old.executablePath && (await pathExists(old.executablePath))
            ? old.executablePath
            : browserMatch?.exists
              ? browserMatch.executablePath
              : old.executablePath,
        isDefaultOsBrowserProfile: browserMatch?.isOsDefaultHttpsHandler ?? old.isDefaultOsBrowserProfile,
        profileExists: exists,
        updatedAt: now,
      });
    }

    const profiles = Array.from(mergedById.values()).sort((a, b) => {
      if (a.isDefaultOsBrowserProfile !== b.isDefaultOsBrowserProfile) {
        return a.isDefaultOsBrowserProfile ? -1 : 1;
      }
      if (a.engine !== b.engine) return a.engine.localeCompare(b.engine);
      return a.displayName.localeCompare(b.displayName);
    });

    await writeBrowserProfilesStore(p, profiles);

    // Reflect linked browser info back onto matching accounts cleanly
    let regDirty = false;
    for (const acc of reg.accounts) {
      const explicitProf = acc.linkedBrowserProfileId
        ? profiles.find((pr) => pr.id === acc.linkedBrowserProfileId)
        : undefined;
      const linkedProf =
        explicitProf ?? profiles.find((pr) => pr.linkedAccountId === acc.id);
      if (linkedProf && acc.linkedBrowserProfileId !== linkedProf.id) {
        acc.linkedBrowserProfileId = linkedProf.id;
        regDirty = true;
      }
      const nextSessionState = !linkedProf
        ? 'unmapped'
        : linkedProf.lastAuthError
          ? 'reauth_needed'
          : linkedProf.detectedEmail
            ? 'active_session'
            : 'unknown';
      if (acc.browserSessionState !== nextSessionState) {
        acc.browserSessionState = nextSessionState;
        regDirty = true;
      }
      if (linkedProf?.lastAuthSuccessAt && !acc.lastAuthSuccessAt) {
        acc.lastAuthSuccessAt = linkedProf.lastAuthSuccessAt;
        regDirty = true;
      }
    }
    if (regDirty) {
      await writeAccountsRegistry(p, reg);
    }

    return { progId, browsers, profiles };
  }

  async listProfiles(paths?: AntigravityPaths): Promise<BrowserProfileRecord[]> {
    const p = paths ?? (await this.getPathsFn());
    const existing = await readBrowserProfilesStore(p);
    if (existing.length === 0) {
      const scanned = await this.scanAndSyncProfiles(p);
      return scanned.profiles;
    }
    return existing;
  }

  async registerProfile(input: {
    engine: BrowserEngineType;
    displayName: string;
    profileDirectory: string;
    userDataDir?: string;
    executablePath?: string;
    detectedEmail?: string;
    linkedAccountId?: string;
  }): Promise<BrowserProfileRecord> {
    const p = await this.getPathsFn();
    const { browsers } = await this.detectInstalledBrowsers();
    const existing = await readBrowserProfilesStore(p);
    const dir = input.profileDirectory.trim();
    const displayName = input.displayName.trim() || dir;
    if (!dir) {
      throw new Error('브라우저 프로필 디렉터리(예: Default, Profile 1)를 입력해야 합니다.');
    }
    const id = makeProfileId(input.engine, dir);
    const matchingBrowser = browsers.find((b) => b.engine === input.engine);
    const userDataDir = input.userDataDir?.trim() || defaultUserDataDir(input.engine);
    const exePath =
      input.executablePath?.trim() ||
      matchingBrowser?.executablePath ||
      browserBinaryCandidates(input.engine)[0] ||
      null;
    const profileExists = await pathExists(path.join(userDataDir, dir));
    const prev = existing.find((x) => x.id === id);
    const now = new Date().toISOString();

    const record: BrowserProfileRecord = {
      id,
      engine: input.engine,
      displayName,
      profileDirectory: dir,
      userDataDir,
      executablePath: exePath,
      detectedEmail: input.detectedEmail?.trim() || prev?.detectedEmail || null,
      gaiaName: prev?.gaiaName ?? null,
      hostedDomain: prev?.hostedDomain ?? null,
      isDefaultOsBrowserProfile:
        matchingBrowser?.isOsDefaultHttpsHandler ?? prev?.isDefaultOsBrowserProfile ?? false,
      profileExists,
      lastActiveAt: prev?.lastActiveAt ?? null,
      lastAuthSuccessAt: prev?.lastAuthSuccessAt ?? null,
      lastAuthError: prev?.lastAuthError ?? null,
      linkedAccountId: input.linkedAccountId?.trim() || prev?.linkedAccountId || null,
      source: 'manual',
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };

    const next = existing.filter((x) => x.id !== id);
    next.push(record);
    await writeBrowserProfilesStore(p, next);
    await this.emitEventFn('account.browser_profile_updated', `브라우저 프로필 등록: ${record.displayName}`, {
      profileId: record.id,
      engine: record.engine,
      profileExists: record.profileExists,
    });
    return record;
  }

  async deleteProfile(profileId: string): Promise<{ deletedProfileId: string }> {
    const p = await this.getPathsFn();
    const existing = await readBrowserProfilesStore(p);
    const next = existing.filter((x) => x.id !== profileId);
    if (next.length === existing.length) {
      throw new Error(`브라우저 프로필을 찾을 수 없습니다: ${profileId}`);
    }
    await writeBrowserProfilesStore(p, next);
    const reg = await readAccountsRegistry(p);
    let dirty = false;
    for (const acc of reg.accounts) {
      if (acc.linkedBrowserProfileId === profileId) {
        acc.linkedBrowserProfileId = null;
        acc.browserSessionState = 'unmapped';
        acc.updatedAt = new Date().toISOString();
        dirty = true;
      }
    }
    if (dirty) await writeAccountsRegistry(p, reg);
    return { deletedProfileId: profileId };
  }

  async linkAccountToProfile(
    accountId: string,
    browserProfileId: string | null,
  ): Promise<{ accountId: string; browserProfileId: string | null }> {
    const p = await this.getPathsFn();
    const reg = await readAccountsRegistry(p);
    const acc = reg.accounts.find((a) => a.id === accountId);
    if (!acc) {
      throw new Error(`계정을 찾을 수 없습니다: ${accountId}`);
    }
    const profiles = await this.listProfiles(p);
    let targetProfile: BrowserProfileRecord | undefined;
    if (browserProfileId) {
      targetProfile = profiles.find((pr) => pr.id === browserProfileId);
      if (!targetProfile) {
        throw new Error(`브라우저 프로필을 찾을 수 없습니다: ${browserProfileId}`);
      }
    }

    const now = new Date().toISOString();
    // Clear previous link for both account and target profile
    for (const pr of profiles) {
      if (pr.linkedAccountId === accountId && pr.id !== browserProfileId) {
        pr.linkedAccountId = null;
        pr.updatedAt = now;
      }
      if (targetProfile && pr.id === targetProfile.id) {
        pr.linkedAccountId = accountId;
        pr.updatedAt = now;
      }
    }

    acc.linkedBrowserProfileId = targetProfile ? targetProfile.id : null;
    acc.browserSessionState = !targetProfile
      ? 'unmapped'
      : targetProfile.lastAuthError
        ? 'reauth_needed'
        : targetProfile.detectedEmail
          ? 'active_session'
          : 'unknown';
    acc.updatedAt = now;

    await writeBrowserProfilesStore(p, profiles);
    await writeAccountsRegistry(p, reg);
    await this.emitEventFn(
      'account.browser_profile_updated',
      targetProfile
        ? `계정 '${acc.alias}' ↔ 브라우저 '${targetProfile.displayName}' 연결`
        : `계정 '${acc.alias}' 브라우저 연결 해제`,
      { accountId, browserProfileId: acc.linkedBrowserProfileId },
    );
    return { accountId, browserProfileId: acc.linkedBrowserProfileId };
  }

  async resolveProfileForAccount(
    paths: AntigravityPaths,
    input: {
      browserProfileId?: string | null;
      accountId?: string | null;
      expectedEmail?: string | null;
    },
  ): Promise<BrowserProfileRecord | null> {
    const profiles = await this.listProfiles(paths);
    if (input.browserProfileId) {
      const direct = profiles.find((pr) => pr.id === input.browserProfileId);
      if (direct) return direct;
    }
    if (input.accountId) {
      const reg = await readAccountsRegistry(paths);
      const acc = reg.accounts.find((a) => a.id === input.accountId);
      if (acc?.linkedBrowserProfileId) {
        const linked = profiles.find((pr) => pr.id === acc.linkedBrowserProfileId);
        if (linked) return linked;
      }
      const rev = profiles.find((pr) => pr.linkedAccountId === input.accountId);
      if (rev) return rev;
    }
    if (input.expectedEmail) {
      const lower = input.expectedEmail.trim().toLowerCase();
      const byEmail = profiles.find((pr) => pr.detectedEmail?.toLowerCase() === lower);
      if (byEmail) return byEmail;
    }
    return null;
  }

  async verifyProfileReady(
    profile: BrowserProfileRecord,
  ): Promise<{ ok: boolean; errorCode?: 'BROWSER_NOT_FOUND' | 'PROFILE_MISSING'; reason?: string }> {
    const exe = profile.executablePath;
    if (!exe || !(await pathExists(exe))) {
      return {
        ok: false,
        errorCode: 'BROWSER_NOT_FOUND',
        reason: `브라우저 실행 파일을 찾을 수 없습니다: ${exe || '(미지정)'}`,
      };
    }
    const dirPath = path.join(profile.userDataDir, profile.profileDirectory);
    if (!(await pathExists(dirPath))) {
      return {
        ok: false,
        errorCode: 'PROFILE_MISSING',
        reason: `브라우저 프로필 폴더를 찾을 수 없습니다: ${dirPath}`,
      };
    }
    return { ok: true };
  }

  /**
   * Launches or activates the target browser profile via official Chromium CLI `--profile-directory`.
   * If a target OAuth URL is passed, opens it directly inside that profile without rewriting URL query params.
   */
  async launchBrowserProfile(
    profile: BrowserProfileRecord,
    options?: {
      url?: string;
      onProcessClose?: (code: number | null, signal: string | null, earlyHandoff: boolean) => void;
    },
  ): Promise<BrowserLaunchResult> {
    const ready = await this.verifyProfileReady(profile);
    if (!ready.ok || !profile.executablePath) {
      return {
        ok: false,
        pid: null,
        executablePath: profile.executablePath || '',
        profileDirectory: profile.profileDirectory,
        engine: profile.engine,
        handoffToRunningInstance: false,
        exitedEarlyCode: null,
        errorCode: ready.errorCode || 'BROWSER_NOT_FOUND',
        errorMessage: ready.reason || '브라우저 또는 프로필을 찾을 수 없습니다.',
        child: null,
      };
    }

    const exe = profile.executablePath;
    const targetUrl = options?.url?.trim() || 'about:blank';
    const isNodeOverride = exe.endsWith('.mjs') || exe.endsWith('.js');
    const args = isNodeOverride
      ? [exe, `--profile-directory=${profile.profileDirectory}`, targetUrl]
      : [
          `--user-data-dir=${profile.userDataDir}`,
          `--profile-directory=${profile.profileDirectory}`,
          '--no-first-run',
          '--no-default-browser-check',
          targetUrl,
        ];
    const cmd = isNodeOverride ? process.execPath : exe;

    const launchedAt = Date.now();
    try {
      const child = spawn(cmd, args, {
        detached: !isNodeOverride,
        stdio: isNodeOverride ? ['ignore', 'pipe', 'pipe'] : 'ignore',
        windowsHide: isNodeOverride,
      });

      let earlyCode: number | null = null;
      let handoff = false;
      let spawnErr: Error | null = null;

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 350);
        child.once('error', (err) => {
          spawnErr = err;
          clearTimeout(timer);
          resolve();
        });
        child.once('exit', (code, signal) => {
          const elapsed = Date.now() - launchedAt;
          earlyCode = code;
          // Chrome/Edge singleton hands off args to active process and exits 0 quickly
          handoff = code === 0 && elapsed < 2500;
          options?.onProcessClose?.(code, signal, handoff);
          clearTimeout(timer);
          resolve();
        });
      });

      if (spawnErr) {
        return {
          ok: false,
          pid: null,
          executablePath: exe,
          profileDirectory: profile.profileDirectory,
          engine: profile.engine,
          handoffToRunningInstance: false,
          exitedEarlyCode: null,
          errorCode: 'BROWSER_LAUNCH_FAILED',
          errorMessage: (spawnErr as Error).message,
          child: null,
        };
      }

      if (earlyCode !== null && earlyCode !== 0) {
        return {
          ok: false,
          pid: child.pid ?? null,
          executablePath: exe,
          profileDirectory: profile.profileDirectory,
          engine: profile.engine,
          handoffToRunningInstance: false,
          exitedEarlyCode: earlyCode,
          errorCode: 'BROWSER_LAUNCH_FAILED',
          errorMessage: `브라우저 프로세스가 비정상 종료 코드(${earlyCode})로 종료되었습니다.`,
          child: null,
        };
      }

      if (child.exitCode === null) {
        child.once('exit', (code, signal) => {
          options?.onProcessClose?.(code, signal, false);
        });
        if (!isNodeOverride) child.unref();
      }

      return {
        ok: true,
        pid: child.pid ?? null,
        executablePath: exe,
        profileDirectory: profile.profileDirectory,
        engine: profile.engine,
        handoffToRunningInstance: handoff,
        exitedEarlyCode: earlyCode,
        child,
      };
    } catch (err) {
      return {
        ok: false,
        pid: null,
        executablePath: exe,
        profileDirectory: profile.profileDirectory,
        engine: profile.engine,
        handoffToRunningInstance: false,
        exitedEarlyCode: null,
        errorCode: 'BROWSER_LAUNCH_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
        child: null,
      };
    }
  }

  async recordAuthOutcome(
    paths: AntigravityPaths,
    profileId: string | null | undefined,
    outcome: { ok: boolean; verifiedEmail?: string | null; errorMessage?: string | null },
  ): Promise<void> {
    if (!profileId) return;
    const profiles = await readBrowserProfilesStore(paths);
    const prof = profiles.find((x) => x.id === profileId);
    if (!prof) return;
    const now = new Date().toISOString();
    if (outcome.ok) {
      prof.lastAuthSuccessAt = now;
      prof.lastAuthError = null;
      if (outcome.verifiedEmail) prof.detectedEmail = outcome.verifiedEmail;
    } else if (outcome.errorMessage) {
      prof.lastAuthError = outcome.errorMessage.slice(0, 240);
    }
    prof.updatedAt = now;
    await writeBrowserProfilesStore(paths, profiles);
  }

  async getOAuthCapabilities(agyVersion: string | null): Promise<BrowserOAuthCapabilityReport> {
    const { progId } = await this.detectInstalledBrowsers();
    return {
      checkedAt: new Date().toISOString(),
      agyVersion,
      oauthEndpoint: 'https://accounts.google.com/o/oauth2/auth',
      clientIdPersonal: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
      clientIdBusiness: '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com',
      hardcodedPromptConsent: true,
      supportsLoginHintInAgyCli: false,
      supportsPromptNoneInAgyCli: false,
      loopbackLaunchMechanism:
        process.platform === 'win32'
          ? 'rundll32 url.dll,FileProtocolHandler (OS 기본 HTTPS 브라우저 활성 프로필 창)'
          : process.platform === 'darwin'
            ? 'open (macOS default browser)'
            : 'xdg-open (Linux default browser)',
      oobUrlExtractionSupported: true,
      osDefaultHttpsProgId: progId,
      canZeroClickCompletePersonalOAuth: false,
      technicalFinding:
        '실측 검증 결과 agy.exe(acp --login / acp authenticate)는 OAuth URL에 prompt=consent와 access_type=offline을 고정 전송하며 login_hint 및 prompt=none 옵션을 지원하지 않습니다. 따라서 동일 OS 키링 내 브라우저 프로필 연동을 사용하면 Google 계정 로그인·비밀번호 입력 및 잘못된 계정 선택은 제거할 수 있지만, Google 동의(Continue) 클릭 자체는 Google 서버 정책 및 공식 파라미터상 사용자 직접 조작이 필요합니다.',
      autoSwitchConditions: [
        'API Key(GEMINI_API_KEY) / Vertex ADC(AGY_ADC_AUTH) 격리 프로필: 브라우저 없이 무클릭 완전 자동 전환 가능',
        '독립 OS 사용자(Windows Worker) / WSL2 / 원격 Peer Worker(최초 OAuth 완료 및 토큰 유효 시): 재로그인·브라우저 실행 없이 즉시 자동 전환 가능',
        '브라우저 프로필 연동(loopback): 대상 Chrome/Edge 프로필에 Google 계정이 로그인되어 있으면 비밀번호·이메일 입력 없이 타겟 프로필 창이 자동 활성화되며 콜백 후 자동 검증·동기화 완료',
      ],
      manualInteractionConditions: [
        'agy.exe가 prompt=consent를 강제 전송하므로 Google OAuth 동의("계속/허용") 화면 확인 1회 클릭 필요',
        '브라우저 Google 세션 만료, 비밀번호 재확인, 2단계 인증(2FA), CAPTCHA 또는 신규 권한 동의 요구 시 USER_ACTION_REQUIRED / REAUTH_REQUIRED / CONSENT_REQUIRED 상태로 안전 중단 및 사용자 입력 대기',
        'OS 기본 브라우저(예: Chrome)와 다른 브라우저(예: Edge)를 강제 지정한 OOB 모드에서는 리디렉션 URL/인증 코드 붙여넣기 1회 필요',
      ],
    };
  }
}
