import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AgyControlEngine } from '../core/engine.js';
import {
  createAgyControlServer,
  resolveUiHtmlPath,
} from '../server/server.js';
import {
  DEFAULT_EXTERNAL_PORT,
  formatExternalUrl,
  getOrCreateGatewayConfig,
} from '../integrations/store.js';
import { APP_VERSION } from '../shared/version.js';
import {
  AGY_CONTROL_LOGO_SVG,
  AGY_CONTROL_WEB_MANIFEST,
} from '../shared/brand.js';

export interface GatewayOptions {
  engine?: AgyControlEngine;
  host?: string;
  port?: number;
  token?: string;
  corsOrigin?: string;
}

function timingSafeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

function collectLanOrigins(port: number): string[] {
  if (!port || port <= 0) return [];
  const origins = new Set<string>([`http://127.0.0.1:${port}`]);
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.family === 'IPv4' && !entry.internal && entry.address) {
          origins.add(`http://${entry.address}:${port}`);
        }
      }
    }
  } catch {
    // Ignore restricted interface enumeration
  }
  return Array.from(origins).slice(0, 6);
}

function sendJsonMaybeGzip(
  req: express.Request,
  res: express.Response,
  payload: unknown,
): void {
  const jsonText = JSON.stringify(payload);
  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (acceptEncoding.includes('gzip') && jsonText.length > 2048) {
    const compressed = zlib.gzipSync(jsonText, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.send(compressed);
    return;
  }
  res.send(jsonText);
}

export async function startGatewayServer(options: GatewayOptions = {}) {
  const engine =
    options.engine ?? new AgyControlEngine({ disableGatewayProxy: true });
  engine.setGatewayProxyDisabled(true);
  const paths = await engine.getPaths();
  const config = await getOrCreateGatewayConfig(paths);

  const isWorkerRole = process.env.AGY_WORKER_ROLE === 'worker';
  const host = isWorkerRole ? '127.0.0.1' : (options.host ?? config.host);
  const port = options.port ?? config.port;
  let activeToken = options.token ?? config.token;
  let graceToken: string | null =
    options.token || !config.previousToken ? null : config.previousToken;
  let graceExpiresAtMs =
    !options.token && config.previousTokenExpiresAt
      ? Date.parse(config.previousTokenExpiresAt)
      : 0;
  let cachedExternalUrl: string | null = formatExternalUrl(
    config.externalHost,
    config.externalPort ?? DEFAULT_EXTERNAL_PORT,
  );
  let lastDiskTokenReloadAt = 0;

  const unsubscribeTokenSync = engine.onEvent((ev) => {
    if (ev.type === 'gateway.token_rotated' && !options.token) {
      const nextTok = typeof ev.payload?.token === 'string' ? ev.payload.token : '';
      if (nextTok && nextTok !== activeToken) {
        graceToken = activeToken;
        const expIso = ev.payload?.previousTokenExpiresAt;
        graceExpiresAtMs =
          typeof expIso === 'string'
            ? Date.parse(expIso)
            : Date.now() + 180_000;
        activeToken = nextTok;
      }
    } else if (ev.type === 'gateway.network_updated') {
      const nextExt = ev.payload?.externalUrl;
      cachedExternalUrl = typeof nextExt === 'string' && nextExt ? nextExt : null;
    }
  });

  const refreshTokenFromDiskThrottled = async (): Promise<void> => {
    if (options.token) return;
    const now = Date.now();
    if (now - lastDiskTokenReloadAt < 2_000) return;
    lastDiskTokenReloadAt = now;
    try {
      const latest = await getOrCreateGatewayConfig(await engine.getPaths());
      activeToken = latest.token;
      graceToken = latest.previousToken ?? null;
      graceExpiresAtMs = latest.previousTokenExpiresAt
        ? Date.parse(latest.previousTokenExpiresAt)
        : 0;
      cachedExternalUrl = formatExternalUrl(
        latest.externalHost,
        latest.externalPort ?? DEFAULT_EXTERNAL_PORT,
      );
    } catch {
      // Ignore transient read error
    }
  };

  const isTokenAuthorized = (supplied: string): boolean => {
    if (!supplied) return false;
    if (timingSafeCompare(supplied, activeToken)) return true;
    if (
      graceToken &&
      Number.isFinite(graceExpiresAtMs) &&
      Date.now() < graceExpiresAtMs &&
      timingSafeCompare(supplied, graceToken)
    ) {
      return true;
    }
    return false;
  };
  const corsOrigin = options.corsOrigin ?? config.corsOrigin;

  const app = express();
  app.set('trust proxy', 1);
  const stdJsonParser = express.json({ limit: '2mb' });
  const uploadJsonParser = express.json({ limit: '15mb' });
  app.use((req, res, next) => {
    if (
      (req.path.endsWith('/attachments') &&
        req.path.startsWith('/api/v1/conversations/')) ||
      req.path === '/api/v1/tools/app_upload_conversation_image'
    ) {
      uploadJsonParser(req, res, next);
      return;
    }
    stdJsonParser(req, res, next);
  });

  // Security & CORS middleware for standalone local and port-forwarded access
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PATCH, DELETE, OPTIONS',
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, mcp-session-id, Last-Event-ID, ngrok-skip-browser-warning',
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Public minimal health endpoint (no sensitive internals)
  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, service: 'agy-control-gateway', version: APP_VERSION });
  });

  // Public Standalone Desktop/Web App Shell & Manifest (no secrets embedded)
  app.get('/icon.svg', (_req, res) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(AGY_CONTROL_LOGO_SVG);
  });

  app.get('/manifest.webmanifest', (_req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.send(AGY_CONTROL_WEB_MANIFEST);
  });

  app.get('/download/latest.apk', async (_req, res) => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidateDirs = [
      path.resolve(process.cwd(), 'releases'),
      path.resolve(here, '../releases'),
      path.resolve(here, '../../releases'),
      path.resolve(process.cwd(), 'android/app/build/outputs/apk/release'),
    ];
    for (const dir of candidateDirs) {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const apks = entries
          .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.apk'))
          .map((e) => path.join(dir, e.name))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        if (apks.length > 0) {
          res.download(apks[0], path.basename(apks[0]));
          return;
        }
      } catch {
        // check next candidate
      }
    }
    res
      .status(404)
      .type('text/plain')
      .send('No built APK found yet. Run npm run build:apk first.');
  });

  let cachedShell: {
    uiPath: string;
    mtimeMs: number;
    size: number;
    rawHtml: string;
    gzipHtml: Buffer;
  } | null = null;
  let activeSseClients = 0;
  let actualListenPort = port;

  app.get('/', async (req, res) => {
    try {
      const uiPath = await resolveUiHtmlPath();
      const stat = await fs.stat(uiPath);
      if (
        !cachedShell ||
        cachedShell.uiPath !== uiPath ||
        cachedShell.mtimeMs !== stat.mtimeMs ||
        cachedShell.size !== stat.size
      ) {
        let html = await fs.readFile(uiPath, 'utf8');
        const headInject =
          '<link rel="icon" type="image/svg+xml" href="/icon.svg" />\n' +
          '    <link rel="manifest" href="/manifest.webmanifest" />';
        if (html.includes('</head>')) {
          html = html.replace('</head>', `    ${headInject}\n  </head>`);
        }
        cachedShell = {
          uiPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          rawHtml: html,
          gzipHtml: zlib.gzipSync(html, { level: 6 }),
        };
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
      if (acceptEncoding.includes('gzip')) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.send(cachedShell.gzipHtml);
        return;
      }
      res.send(cachedShell.rawHtml);
    } catch (err) {
      res
        .status(503)
        .type('text/plain')
        .send(
          `AGY Control UI bundle unavailable: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
  });

  // Brute-force guard & Bearer token authentication for all /api/v1/* and /mcp endpoints
  const authFailures = new Map<string, { count: number; resetAt: number }>();
  const AUTH_WINDOW_MS = 60_000;
  const AUTH_MAX_FAILS = 20;

  const requireAuth: express.RequestHandler = async (req, res, next) => {
    const clientIp = req.socket.remoteAddress || req.ip || 'unknown';
    const now = Date.now();
    const record = authFailures.get(clientIp);
    if (record && now < record.resetAt && record.count >= AUTH_MAX_FAILS) {
      res.setHeader('Retry-After', String(Math.ceil((record.resetAt - now) / 1000)));
      res.status(429).json({
        error: 'Too many failed authentication attempts. Try again shortly.',
      });
      return;
    }

    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const queryToken =
      typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const supplied = bearer || queryToken;

    let authorized = isTokenAuthorized(supplied);
    if (!authorized && supplied && !options.token) {
      await refreshTokenFromDiskThrottled();
      authorized = isTokenAuthorized(supplied);
    }

    if (!authorized) {
      if (authFailures.size > 1000) authFailures.clear();
      const current =
        record && now < record.resetAt
          ? record
          : { count: 0, resetAt: now + AUTH_WINDOW_MS };
      current.count += 1;
      authFailures.set(clientIp, current);
      res.status(401).json({ error: 'Unauthorized: invalid or missing Bearer token' });
      return;
    }

    if (record) {
      authFailures.delete(clientIp);
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  const requireCoordinator: express.RequestHandler = (_req, res, next) => {
    if (isWorkerRole) {
      res.status(403).json({
        error:
          'Forbidden: Coordinator administration/provisioning routes are disabled on Worker-role Gateways.',
      });
      return;
    }
    next();
  };

  app.use('/api/v1', requireAuth);
  app.use('/mcp', requireAuth);

  // Helper to wrap async handlers cleanly
  const wrap =
    (
      fn: (
        req: express.Request,
        res: express.Response,
      ) => Promise<void>,
    ): express.RequestHandler =>
    (req, res) => {
      void fn(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const isConflict =
          (err instanceof Error && err.name === 'DuplicateSwitchError') ||
          msg.startsWith('DUPLICATE_SWITCH:') ||
          msg.startsWith('AFFINITY_MISMATCH:') ||
          msg.includes('진행 중인 작업 보호');
        const isNotFound =
          msg.startsWith('RUNTIME_NOT_FOUND:') ||
          msg.includes('not found') ||
          msg.includes('찾을 수 없습니다');
        const status = isConflict ? 409 : isNotFound ? 404 : 400;
        res.status(status).json({
          error: msg,
        });
      });
    };

  // Internal in-memory MCP client so the Standalone App can invoke any registered UI tool cleanly
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const internalMcpServer = createAgyControlServer({ engine });
  const internalMcpClient = new Client(
    { name: 'agy-control-standalone-bridge', version: APP_VERSION },
    { capabilities: {} },
  );
  await Promise.all([
    internalMcpServer.connect(serverTransport),
    internalMcpClient.connect(clientTransport),
  ]);

  const WORKER_FORBIDDEN_TOOLS = new Set([
    'app_register_runtime',
    'app_switch_active_runtime',
    'app_start_runtime',
    'app_stop_runtime',
    'app_delete_runtime',
    'app_provision_worker',
    'app_launch_worker_elevation',
    'app_check_worker_activation',
    'app_start_worker_auth',
    'app_submit_worker_auth_code',
    'app_verify_worker_register',
    'app_start_worker',
    'app_stop_worker',
    'app_restart_worker',
    'app_sync_worker_version',
    'app_update_worker_config',
    'app_remove_worker',
    'app_update_quota_failover_policy',
    'app_execute_quota_failover',
  ]);

  app.post(
    '/api/v1/tools/:name',
    wrap(async (req, res) => {
      const toolName = paramStr(req.params.name);
      if (isWorkerRole && WORKER_FORBIDDEN_TOOLS.has(toolName)) {
        res.status(403).json({
          error: `Forbidden: Coordinator tool '${toolName}' cannot run on Worker-role Gateways.`,
        });
        return;
      }
      const args =
        req.body && typeof req.body === 'object'
          ? (req.body as Record<string, unknown>)
          : {};
      const result = await internalMcpClient.callTool({
        name: toolName,
        arguments: args,
      });
      if (result.isError) {
        const msg = Array.isArray(result.content)
          ? result.content
              .map((c) => ('text' in c ? String(c.text) : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        res.status(400).json({ error: msg || `Tool '${toolName}' failed` });
        return;
      }
      sendJsonMaybeGzip(req, res, result);
    }),
  );

  // --- Overview & Projects ---
  app.get(
    '/api/v1/overview',
    wrap(async (req, res) => {
      const ws =
        typeof req.query.workspaceDir === 'string'
          ? req.query.workspaceDir
          : undefined;
      const runtimeId =
        typeof req.query.runtimeId === 'string'
          ? req.query.runtimeId
          : undefined;
      res.json(await engine.getOverview(ws, runtimeId));
    }),
  );

  app.get(
    '/api/v1/projects',
    wrap(async (_req, res) => {
      res.json(await engine.getProjectsAndSettings());
    }),
  );

  app.get(
    '/api/v1/usage',
    wrap(async (req, res) => {
      const r = typeof req.query.range === 'string' ? req.query.range : 'all';
      const range =
        r === 'today' || r === '7d' || r === '30d' || r === 'all' ? r : 'all';
      const refreshQuota = req.query.refreshQuota === 'true';
      const runtimeId =
        typeof req.query.runtimeId === 'string'
          ? req.query.runtimeId
          : undefined;
      res.json(await engine.getUsageMetrics(range, { refreshQuota, runtimeId }));
    }),
  );

  app.get(
    '/api/v1/quota',
    wrap(async (req, res) => {
      const refresh = req.query.refresh === 'true';
      const runtimeId =
        typeof req.query.runtimeId === 'string'
          ? req.query.runtimeId
          : undefined;
      res.json(await engine.getAccountQuota(refresh, runtimeId));
    }),
  );

  app.get(
    '/api/v1/quota/accounts',
    wrap(async (req, res) => {
      const refresh = req.query.refresh === 'true';
      res.json(await engine.getAllAccountsQuota({ refresh }));
    }),
  );

  app.get(
    '/api/v1/models',
    wrap(async (req, res) => {
      const runtimeId =
        typeof req.query.runtimeId === 'string'
          ? req.query.runtimeId
          : undefined;
      res.json({ models: await engine.listModels(runtimeId) });
    }),
  );

  app.post(
    '/api/v1/quota/statusline',
    wrap(async (req, res) => {
      const payload =
        req.body && typeof req.body === 'object'
          ? (req.body as Record<string, unknown>)
          : {};
      res.json(await engine.ingestStatusLineQuota(payload));
    }),
  );

  app.post(
    '/api/v1/usage/snapshot',
    wrap(async (req, res) => {
      const r = typeof req.body?.range === 'string' ? req.body.range : 'today';
      const range =
        r === 'today' || r === '7d' || r === '30d' || r === 'all' ? r : 'today';
      const refreshQuota = req.body?.refreshQuota === true;
      res.json(await engine.notifyUsageSnapshot(range, 'rest-api', refreshQuota));
    }),
  );

  // --- Accounts & Multi-Mode Authentication ---
  app.get(
    '/api/v1/accounts',
    wrap(async (req, res) => {
      const verifyLive = req.query.verifyLive !== 'false';
      res.json(await engine.getAccountsSnapshot(verifyLive));
    }),
  );

  app.post(
    '/api/v1/accounts/verify',
    wrap(async (req, res) => {
      const refreshUsage = req.body?.refreshUsage !== false;
      res.json(await engine.verifyAccountSessionAndUsage(refreshUsage));
    }),
  );

  app.get(
    '/api/v1/accounts/browser-profiles',
    wrap(async (_req, res) => {
      const snap = await engine.getAccountsSnapshot(false);
      res.json({
        installedBrowsers: snap.installedBrowsers ?? [],
        profiles: snap.browserProfiles ?? [],
        oauthCapabilities: snap.oauthCapabilities ?? null,
        history: snap.switchHistory ?? [],
      });
    }),
  );

  app.post(
    '/api/v1/accounts/browser-profiles/scan',
    requireCoordinator,
    wrap(async (_req, res) => {
      res.json(await engine.scanBrowserProfiles());
    }),
  );

  app.post(
    '/api/v1/accounts/browser-profiles',
    requireCoordinator,
    wrap(async (req, res) => {
      const created = await engine.registerBrowserProfile({
        engine: req.body?.engine || 'chrome',
        displayName: String(req.body?.displayName ?? ''),
        profileDirectory: String(req.body?.profileDirectory ?? ''),
        userDataDir: req.body?.userDataDir,
        executablePath: req.body?.executablePath,
        detectedEmail: req.body?.detectedEmail,
        linkedAccountId: req.body?.linkedAccountId,
      });
      res.status(201).json(created);
    }),
  );

  app.delete(
    '/api/v1/accounts/browser-profiles/:profileId',
    requireCoordinator,
    wrap(async (req, res) => {
      res.json(await engine.deleteBrowserProfile(paramStr(req.params.profileId)));
    }),
  );

  app.post(
    '/api/v1/accounts',
    wrap(async (req, res) => {
      const created = await engine.addAccountProfile({
        alias: String(req.body?.alias ?? ''),
        authMethod: req.body?.authMethod,
        expectedEmail: req.body?.expectedEmail,
        envVarRef: req.body?.envVarRef,
        gcpProject: req.body?.gcpProject,
        gcpLocation: req.body?.gcpLocation,
        workspaceDir: req.body?.workspaceDir,
        isolateStorage: Boolean(req.body?.isolateStorage),
        preferredSwitchMode: req.body?.preferredSwitchMode,
        linkedBrowserProfileId: req.body?.linkedBrowserProfileId,
        linkedWorkerId: req.body?.linkedWorkerId,
      });
      res.status(201).json(created);
    }),
  );

  app.patch(
    '/api/v1/accounts/:id',
    wrap(async (req, res) => {
      res.json(
        await engine.updateAccountAlias(String(req.params.id), {
          alias: req.body?.alias,
          envVarRef: req.body?.envVarRef,
          gcpProject: req.body?.gcpProject,
          gcpLocation: req.body?.gcpLocation,
          preferredSwitchMode: req.body?.preferredSwitchMode,
          linkedBrowserProfileId: req.body?.linkedBrowserProfileId,
          linkedWorkerId: req.body?.linkedWorkerId,
          expectedEmail: req.body?.expectedEmail,
        }),
      );
    }),
  );

  app.post(
    '/api/v1/accounts/:id/link-browser',
    requireCoordinator,
    wrap(async (req, res) => {
      res.json(
        await engine.linkAccountBrowserProfile(
          paramStr(req.params.id),
          req.body?.browserProfileId ?? null,
          req.body?.preferredSwitchMode,
        ),
      );
    }),
  );

  app.post(
    '/api/v1/accounts/:id/launch-browser',
    requireCoordinator,
    wrap(async (req, res) => {
      res.json(
        await engine.launchAccountBrowserProfile({
          accountId: paramStr(req.params.id),
          browserProfileId:
            typeof req.body?.browserProfileId === 'string'
              ? req.body.browserProfileId
              : undefined,
          url: typeof req.body?.url === 'string' ? req.body.url : undefined,
        }),
      );
    }),
  );

  app.delete(
    '/api/v1/accounts/:id',
    wrap(async (req, res) => {
      res.json(await engine.deleteAccountProfile(String(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/accounts/switch',
    wrap(async (req, res) => {
      res.json(
        await engine.startAccountSwitch({
          operation: req.body?.operation,
          targetAccountId: req.body?.targetAccountId,
          authMethod: req.body?.authMethod,
          expectedEmail: req.body?.expectedEmail,
          confirmed: req.body?.confirmed,
          ignoreConflicts: req.body?.ignoreConflicts,
          forceManualLoginWait: req.body?.forceManualLoginWait,
          switchMode: req.body?.switchMode,
          browserProfileId: req.body?.browserProfileId,
          useOobTargetBrowser: req.body?.useOobTargetBrowser,
          requireLinkedBrowserProfile: req.body?.requireLinkedBrowserProfile,
        }),
      );
    }),
  );

  app.post(
    '/api/v1/accounts/switch/submit-code',
    requireCoordinator,
    wrap(async (req, res) => {
      const input = String(req.body?.input ?? '');
      if (!input.trim()) {
        res.status(400).json({ error: 'input is required' });
        return;
      }
      res.json(await engine.submitAccountSwitchCode(input));
    }),
  );

  app.post(
    '/api/v1/accounts/switch/confirm',
    wrap(async (req, res) => {
      res.json(
        await engine.confirmAccountSwitch({
          sessionId: req.body?.sessionId,
          ignoreConflicts: req.body?.ignoreConflicts,
          forceManualLoginWait: req.body?.forceManualLoginWait,
        }),
      );
    }),
  );

  app.post(
    '/api/v1/accounts/switch/cancel',
    wrap(async (req, res) => {
      res.json(await engine.cancelAccountSwitch(req.body?.sessionId));
    }),
  );

  app.post(
    '/api/v1/accounts/switch/recover',
    wrap(async (req, res) => {
      const action = req.body?.action;
      if (
        action !== 'recheck' &&
        action !== 'accept_actual' &&
        action !== 'retry_auth' &&
        action !== 'reset'
      ) {
        throw new Error(
          'recover action must be recheck, accept_actual, retry_auth, or reset',
        );
      }
      res.json(await engine.recoverAccountSwitch(action));
    }),
  );

  app.post(
    '/api/v1/accounts/logout',
    wrap(async (req, res) => {
      res.json(
        await engine.startAccountSwitch({
          operation: 'logout',
          confirmed: req.body?.confirmed === true,
          ignoreConflicts: req.body?.ignoreConflicts === true,
        }),
      );
    }),
  );

  app.get(
    '/api/v1/accounts/failover',
    wrap(async (req, res) => {
      const refresh = req.query.refresh === 'true';
      const evaluate = req.query.evaluate !== 'false';
      res.json(await engine.getQuotaFailoverSnapshot({ evaluate, refresh }));
    }),
  );

  app.patch(
    '/api/v1/accounts/failover/policy',
    requireCoordinator,
    wrap(async (req, res) => {
      const patch =
        req.body && typeof req.body === 'object' ? req.body : {};
      res.json(await engine.updateQuotaFailoverPolicy(patch));
    }),
  );

  app.post(
    '/api/v1/accounts/failover/execute',
    requireCoordinator,
    wrap(async (req, res) => {
      res.json(
        await engine.executeQuotaFailover({
          trigger:
            req.body?.trigger === 'threshold_low' ||
            req.body?.trigger === 'api_quota_error' ||
            req.body?.trigger === 'manual_failover'
              ? req.body.trigger
              : 'manual_failover',
          targetKey:
            typeof req.body?.targetKey === 'string'
              ? req.body.targetKey
              : undefined,
          force: req.body?.force !== false,
          reason:
            typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        }),
      );
    }),
  );

  app.post(
    '/api/v1/accounts/:id/runtime',
    wrap(async (req, res) => {
      const action = req.body?.action;
      if (action !== 'start' && action !== 'stop' && action !== 'status') {
        throw new Error('runtime action must be start, stop, or status');
      }
      res.json(
        await engine.manageIsolatedRuntime(String(req.params.id), action),
      );
    }),
  );

  // --- Multi-Runtime Broker & Router ---
  app.get(
    '/api/v1/runtime/identity',
    wrap(async (_req, res) => {
      res.json(await engine.getLocalWorkerIdentity());
    }),
  );

  app.get(
    '/api/v1/runtimes',
    wrap(async (req, res) => {
      const probe = req.query.probe === 'true';
      res.json(await engine.getRuntimesSnapshot(probe));
    }),
  );

  app.post(
    '/api/v1/runtimes',
    wrap(async (req, res) => {
      const created = await engine.registerRuntime({
        alias: String(req.body?.alias ?? ''),
        driver: req.body?.driver,
        expectedEmail: req.body?.expectedEmail,
        peerUrl: req.body?.peerUrl,
        peerToken: req.body?.peerToken,
        envVarRef: req.body?.envVarRef,
        osUser: req.body?.osUser,
        hostname: req.body?.hostname,
        gcpProject: req.body?.gcpProject,
        gcpLocation: req.body?.gcpLocation,
        workspaceDir: req.body?.workspaceDir,
      });
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/v1/runtimes/switch',
    wrap(async (req, res) => {
      const targetRuntimeId = String(req.body?.targetRuntimeId ?? '');
      if (!targetRuntimeId) {
        throw new Error('targetRuntimeId is required');
      }
      res.json(await engine.switchActiveRuntime(targetRuntimeId));
    }),
  );

  app.post(
    '/api/v1/runtimes/:id/probe',
    wrap(async (req, res) => {
      res.json(await engine.probeRuntime(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/runtimes/:id/start',
    wrap(async (req, res) => {
      res.json(await engine.startRuntime(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/runtimes/:id/stop',
    wrap(async (req, res) => {
      res.json(await engine.stopRuntime(paramStr(req.params.id)));
    }),
  );

  app.delete(
    '/api/v1/runtimes/:id',
    requireCoordinator,
    wrap(async (req, res) => {
      res.json(await engine.deleteRuntime(paramStr(req.params.id)));
    }),
  );

  // --- Self-Worker Endpoints (allowed on both Worker and local runtime) ---
  app.get(
    '/api/v1/worker/telemetry',
    wrap(async (req, res) => {
      const coordinatorVersion =
        typeof req.query.coordinatorVersion === 'string'
          ? req.query.coordinatorVersion
          : undefined;
      res.json(await engine.getSelfWorkerTelemetry(coordinatorVersion));
    }),
  );

  app.post(
    '/api/v1/worker/verify-model',
    wrap(async (req, res) => {
      const prompt =
        typeof req.body?.prompt === 'string' ? req.body.prompt : undefined;
      const model =
        typeof req.body?.model === 'string' ? req.body.model : undefined;
      res.json(await engine.verifySelfWorkerModel({ prompt, model }));
    }),
  );

  app.post(
    '/api/v1/worker/prompt',
    wrap(async (req, res) => {
      const prompt = String(req.body?.prompt ?? '').trim();
      if (!prompt) {
        res.status(400).json({ error: 'prompt is required' });
        return;
      }
      const model =
        typeof req.body?.model === 'string' ? req.body.model : undefined;
      const timeoutMs =
        typeof req.body?.timeoutMs === 'number' ? req.body.timeoutMs : undefined;
      res.json(await engine.runHeadlessPrompt({ prompt, model, timeoutMs }));
    }),
  );

  app.post(
    '/api/v1/worker/auth/login',
    wrap(async (req, res) => {
      const workerId =
        typeof req.body?.workerId === 'string' ? req.body.workerId : undefined;
      res.status(201).json(await engine.startSelfWorkerAuthLogin(workerId));
    }),
  );

  app.get(
    '/api/v1/worker/auth/status',
    wrap(async (req, res) => {
      const workerId =
        typeof req.query.workerId === 'string' ? req.query.workerId : undefined;
      res.json(engine.getSelfWorkerAuthStatus(workerId));
    }),
  );

  app.post(
    '/api/v1/worker/auth/submit',
    wrap(async (req, res) => {
      const workerId =
        typeof req.body?.workerId === 'string' ? req.body.workerId : undefined;
      const input = String(req.body?.input ?? '');
      if (!input.trim()) {
        res.status(400).json({ error: 'input is required' });
        return;
      }
      res.json(await engine.submitSelfWorkerAuthCode({ workerId, input }));
    }),
  );

  // --- Coordinator Automatic Worker Provisioner & Lifecycle Management ---
  app.use('/api/v1/workers', requireCoordinator);

  app.get(
    '/api/v1/workers/diagnostics',
    wrap(async (req, res) => {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      res.json(await engine.getHostProvisioningDiagnostics(refresh));
    }),
  );

  app.get(
    '/api/v1/workers',
    wrap(async (req, res) => {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      res.json(await engine.getWorkersSnapshot(refresh));
    }),
  );

  app.post(
    '/api/v1/workers/provision',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const rec = await engine.provisionWorker({
        alias: String(body.alias ?? ''),
        envType: body.envType,
        targetOsUser:
          typeof body.targetOsUser === 'string' ? body.targetOsUser : undefined,
        targetDistroOrHost:
          typeof body.targetDistroOrHost === 'string'
            ? body.targetDistroOrHost
            : undefined,
        peerToken:
          typeof body.peerToken === 'string' ? body.peerToken : undefined,
        expectedEmail:
          typeof body.expectedEmail === 'string'
            ? body.expectedEmail
            : undefined,
        envVarRef:
          typeof body.envVarRef === 'string' ? body.envVarRef : undefined,
        gcpProject:
          typeof body.gcpProject === 'string' ? body.gcpProject : undefined,
        gcpLocation:
          typeof body.gcpLocation === 'string' ? body.gcpLocation : undefined,
        autoStartAtBoot: Boolean(body.autoStartAtBoot),
        lazyStart:
          typeof body.lazyStart === 'boolean' ? body.lazyStart : undefined,
        idleTimeoutMinutes:
          typeof body.idleTimeoutMinutes === 'number'
            ? body.idleTimeoutMinutes
            : undefined,
        launchUac: Boolean(body.launchUac),
      });
      res.status(201).json(rec);
    }),
  );

  app.post(
    '/api/v1/workers/:id/launch-elevation',
    wrap(async (req, res) => {
      res.json(await engine.launchWorkerElevation(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/workers/:id/check-activation',
    wrap(async (req, res) => {
      res.json(await engine.checkWorkerActivation(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/workers/:id/auth/start',
    wrap(async (req, res) => {
      res.status(201).json(await engine.startWorkerAuth(paramStr(req.params.id)));
    }),
  );

  app.get(
    '/api/v1/workers/:id/auth/status',
    wrap(async (req, res) => {
      res.json(await engine.getWorkerAuthStatus(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/workers/:id/auth/submit',
    wrap(async (req, res) => {
      const codeInput = String(req.body?.input ?? '');
      res.json(
        await engine.submitWorkerAuthCode(paramStr(req.params.id), codeInput),
      );
    }),
  );

  app.post(
    '/api/v1/workers/:id/verify',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      res.json(
        await engine.verifyWorkerAndRegister(paramStr(req.params.id), {
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
        }),
      );
    }),
  );

  app.post(
    '/api/v1/workers/:id/start',
    wrap(async (req, res) => {
      res.json(await engine.startManagedWorker(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/workers/:id/stop',
    wrap(async (req, res) => {
      res.json(
        await engine.stopManagedWorker(paramStr(req.params.id), {
          force: Boolean(req.body?.force),
        }),
      );
    }),
  );

  app.post(
    '/api/v1/workers/:id/restart',
    wrap(async (req, res) => {
      res.json(await engine.restartManagedWorker(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/workers/:id/sync-version',
    wrap(async (req, res) => {
      res.json(await engine.syncManagedWorkerVersion(paramStr(req.params.id)));
    }),
  );

  app.patch(
    '/api/v1/workers/:id/config',
    wrap(async (req, res) => {
      const body = req.body ?? {};
      res.json(
        await engine.updateManagedWorkerConfig(paramStr(req.params.id), {
          autoStartAtBoot:
            typeof body.autoStartAtBoot === 'boolean'
              ? body.autoStartAtBoot
              : undefined,
          lazyStart:
            typeof body.lazyStart === 'boolean' ? body.lazyStart : undefined,
          idleTimeoutMinutes:
            typeof body.idleTimeoutMinutes === 'number'
              ? body.idleTimeoutMinutes
              : undefined,
          expectedEmail:
            typeof body.expectedEmail === 'string'
              ? body.expectedEmail
              : undefined,
        }),
      );
    }),
  );

  app.delete(
    '/api/v1/workers/:id',
    wrap(async (req, res) => {
      res.json(await engine.removeManagedWorker(paramStr(req.params.id)));
    }),
  );

  // --- Conversations ---
  app.get(
    '/api/v1/conversations',
    wrap(async (req, res) => {
      const pageSize = req.query.pageSize
        ? Number(req.query.pageSize)
        : undefined;
      const includeArchived = req.query.includeArchived === 'true';
      const projectId =
        typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const runtimeId =
        typeof req.query.runtimeId === 'string' ? req.query.runtimeId : undefined;
      res.json(
        await engine.listConversations({
          pageSize,
          includeArchived,
          projectId,
          runtimeId,
        }),
      );
    }),
  );

  app.post(
    '/api/v1/conversations',
    wrap(async (req, res) => {
      res.status(201).json(await engine.createConversation(req.body ?? {}, 'rest-api'));
    }),
  );

  app.get(
    '/api/v1/conversations/:id',
    wrap(async (req, res) => {
      const runtimeId =
        typeof req.query.runtimeId === 'string' ? req.query.runtimeId : undefined;
      res.json(await engine.getConversation(paramStr(req.params.id), runtimeId));
    }),
  );

  app.patch(
    '/api/v1/conversations/:id',
    wrap(async (req, res) => {
      res.json(
        await engine.updateConversation(
          { ...(req.body ?? {}), conversationId: paramStr(req.params.id) },
          'rest-api',
        ),
      );
    }),
  );

  app.delete(
    '/api/v1/conversations/:id',
    wrap(async (req, res) => {
      const runtimeId =
        typeof req.query.runtimeId === 'string' ? req.query.runtimeId : undefined;
      res.json(
        await engine.deleteConversation(
          paramStr(req.params.id),
          'rest-api',
          runtimeId,
        ),
      );
    }),
  );

  app.get(
    '/api/v1/conversations/:id/transcript',
    wrap(async (req, res) => {
      const limit = req.query.limit ? Number(req.query.limit) : 120;
      const runtimeId =
        typeof req.query.runtimeId === 'string' ? req.query.runtimeId : undefined;
      sendJsonMaybeGzip(
        req,
        res,
        await engine.getConversationTranscript(
          paramStr(req.params.id),
          limit,
          runtimeId,
        ),
      );
    }),
  );

  app.post(
    '/api/v1/conversations/:id/messages',
    wrap(async (req, res) => {
      const result = await engine.sendConversationMessage(
        {
          conversationId: paramStr(req.params.id),
          message: String(req.body?.message ?? ''),
          model:
            typeof req.body?.model === 'string' ? req.body.model : undefined,
          allowContinueFallback: Boolean(req.body?.allowContinueFallback),
          runtimeId:
            typeof req.body?.runtimeId === 'string'
              ? req.body.runtimeId
              : undefined,
        },
        'rest-api',
      );
      sendJsonMaybeGzip(req, res, result);
    }),
  );

  app.get(
    '/api/v1/conversations/:id/queue',
    wrap(async (req, res) => {
      res.json(await engine.getMessageQueue(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/conversations/:id/queue',
    wrap(async (req, res) => {
      const result = await engine.enqueueConversationMessage(
        {
          conversationId: paramStr(req.params.id),
          message: String(req.body?.message ?? ''),
          displayText:
            typeof req.body?.displayText === 'string'
              ? req.body.displayText
              : undefined,
          model:
            typeof req.body?.model === 'string' ? req.body.model : undefined,
          mode:
            req.body?.mode === 'plan' ||
            req.body?.mode === 'ask' ||
            req.body?.mode === 'agent'
              ? req.body.mode
              : undefined,
        },
        'rest-api',
      );
      res.status(201).json(result);
    }),
  );

  app.patch(
    '/api/v1/conversations/:id/queue',
    wrap(async (req, res) => {
      const action = String(req.body?.action ?? '');
      const validActions = new Set([
        'remove',
        'clear',
        'pause',
        'resume',
        'move',
        'edit',
        'retry',
        'send_now',
      ]);
      if (!validActions.has(action)) {
        throw new Error(`Invalid queue action: ${action}`);
      }
      const result = await engine.manageMessageQueue(
        {
          conversationId: paramStr(req.params.id),
          action: action as
            | 'remove'
            | 'clear'
            | 'pause'
            | 'resume'
            | 'move'
            | 'edit'
            | 'retry'
            | 'send_now',
          itemId:
            typeof req.body?.itemId === 'string' ? req.body.itemId : undefined,
          direction:
            req.body?.direction === 'up' ||
            req.body?.direction === 'down' ||
            req.body?.direction === 'top' ||
            req.body?.direction === 'bottom'
              ? req.body.direction
              : undefined,
          message:
            typeof req.body?.message === 'string'
              ? req.body.message
              : undefined,
          displayText:
            typeof req.body?.displayText === 'string'
              ? req.body.displayText
              : undefined,
        },
        'rest-api',
      );
      res.json(result);
    }),
  );

  app.delete(
    '/api/v1/conversations/:id/queue/:itemId',
    wrap(async (req, res) => {
      const result = await engine.manageMessageQueue(
        {
          conversationId: paramStr(req.params.id),
          action: 'remove',
          itemId: paramStr(req.params.itemId),
        },
        'rest-api',
      );
      res.json(result);
    }),
  );

  app.post(
    '/api/v1/conversations/:id/attachments',
    wrap(async (req, res) => {
      const saved = await engine.saveConversationImageAttachment(
        {
          conversationId: paramStr(req.params.id),
          fileName:
            typeof req.body?.fileName === 'string'
              ? req.body.fileName
              : undefined,
          mimeType: String(req.body?.mimeType ?? ''),
          dataBase64: String(req.body?.dataBase64 ?? ''),
        },
        'rest-api',
      );
      res.status(201).json(saved);
    }),
  );

  // --- Customizations ---
  app.get(
    '/api/v1/customizations',
    wrap(async (req, res) => {
      const ws =
        typeof req.query.workspaceDir === 'string'
          ? req.query.workspaceDir
          : undefined;
      res.json(await engine.listCustomizations(ws));
    }),
  );

  app.post(
    '/api/v1/customizations/skills',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveSkill(req.body, 'rest-api'));
    }),
  );

  app.delete(
    '/api/v1/customizations/skills',
    wrap(async (req, res) => {
      res.json(await engine.deleteSkill(String(req.body?.filePath ?? ''), 'rest-api'));
    }),
  );

  app.post(
    '/api/v1/customizations/rules',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveRule(req.body, 'rest-api'));
    }),
  );

  app.post(
    '/api/v1/customizations/hooks',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveHook(req.body, 'rest-api'));
    }),
  );

  app.patch(
    '/api/v1/customizations/hooks/toggle',
    wrap(async (req, res) => {
      res.json(await engine.toggleHook(req.body, 'rest-api'));
    }),
  );

  app.delete(
    '/api/v1/customizations/hooks',
    wrap(async (req, res) => {
      res.json(await engine.deleteHook(req.body, 'rest-api'));
    }),
  );

  app.post(
    '/api/v1/customizations/mcp',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveMcpServer(req.body, 'rest-api'));
    }),
  );

  app.patch(
    '/api/v1/customizations/mcp/toggle',
    wrap(async (req, res) => {
      res.json(await engine.toggleMcpServer(req.body, 'rest-api'));
    }),
  );

  app.delete(
    '/api/v1/customizations/mcp/:name',
    wrap(async (req, res) => {
      res.json(await engine.deleteMcpServer(paramStr(req.params.name), 'rest-api'));
    }),
  );

  app.post(
    '/api/v1/customizations/mcp/:name/refresh',
    wrap(async (req, res) => {
      res.json(await engine.refreshMcpServer(paramStr(req.params.name), 'rest-api'));
    }),
  );

  app.post(
    '/api/v1/customizations/plugins',
    wrap(async (req, res) => {
      res.status(201).json(await engine.scaffoldPlugin(req.body, 'rest-api'));
    }),
  );

  // --- Orchestration & Automations ---
  app.get(
    '/api/v1/orchestration',
    wrap(async (req, res) => {
      const ws =
        typeof req.query.workspaceDir === 'string'
          ? req.query.workspaceDir
          : undefined;
      res.json(await engine.getOrchestrationData(ws));
    }),
  );

  app.post(
    '/api/v1/orchestration/dispatch',
    wrap(async (req, res) => {
      res.json(await engine.dispatchBatch(req.body?.tasks ?? [], 'rest-api'));
    }),
  );

  app.post(
    '/api/v1/orchestration/automations',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveAutomation(req.body, 'rest-api'));
    }),
  );

  app.delete(
    '/api/v1/orchestration/automations/:id',
    wrap(async (req, res) => {
      res.json(await engine.deleteAutomation(paramStr(req.params.id), 'rest-api'));
    }),
  );

  app.get(
    '/api/v1/orchestration/automations/:id/logs/:file',
    wrap(async (req, res) => {
      res.json(
        await engine.readSidecarLog(
          paramStr(req.params.id),
          paramStr(req.params.file),
        ),
      );
    }),
  );

  app.post(
    '/api/v1/orchestration/templates',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveTemplate(req.body, 'rest-api'));
    }),
  );

  app.delete(
    '/api/v1/orchestration/templates/:id',
    wrap(async (req, res) => {
      res.json(await engine.deleteTemplate(paramStr(req.params.id)));
    }),
  );

  app.post(
    '/api/v1/orchestration/agents',
    wrap(async (req, res) => {
      res.status(201).json(await engine.saveCustomAgent(req.body, 'rest-api'));
    }),
  );

  // --- Unified Command Router (for Discord / Slack / Custom Chatbots) ---
  app.post(
    '/api/v1/commands',
    wrap(async (req, res) => {
      const cmd = String(req.body?.command ?? '');
      const source = String(req.body?.source ?? 'rest-api');
      res.json(await engine.executeCommand(cmd, source));
    }),
  );

  // --- Integrations / Webhooks ---
  app.get(
    '/api/v1/integrations',
    wrap(async (_req, res) => {
      res.json(await engine.getIntegrationsData());
    }),
  );

  app.patch(
    '/api/v1/integrations/gateway',
    requireCoordinator,
    wrap(async (req, res) => {
      const updated = await engine.updateGatewayNetwork(req.body ?? {});
      res.json(updated);
    }),
  );

  app.post(
    '/api/v1/integrations/gateway/rotate-token',
    requireCoordinator,
    wrap(async (_req, res) => {
      res.json(await engine.rotateGatewayToken());
    }),
  );

  app.post(
    '/api/v1/integrations/gateway/tunnel/start',
    requireCoordinator,
    wrap(async (req, res) => {
      const rawProvider = typeof req.body?.provider === 'string' ? req.body.provider : 'auto';
      const provider = ['auto', 'ngrok', 'cloudflared', 'ssh'].includes(rawProvider)
        ? (rawProvider as 'auto' | 'ngrok' | 'cloudflared' | 'ssh')
        : 'auto';
      res.json(await engine.startGatewayTunnel(provider));
    }),
  );

  app.post(
    '/api/v1/integrations/gateway/tunnel/stop',
    requireCoordinator,
    wrap(async (_req, res) => {
      res.json(await engine.stopGatewayTunnel());
    }),
  );

  app.post(
    '/api/v1/integrations/webhooks',
    wrap(async (req, res) => {
      const webhooks = await engine.saveWebhook(req.body);
      res.status(201).json({ webhooks });
    }),
  );

  app.patch(
    '/api/v1/integrations/webhooks/:id/toggle',
    wrap(async (req, res) => {
      const webhooks = await engine.toggleWebhook(
        paramStr(req.params.id),
        Boolean(req.body?.enabled),
      );
      res.json({ webhooks });
    }),
  );

  app.delete(
    '/api/v1/integrations/webhooks/:id',
    wrap(async (req, res) => {
      const webhooks = await engine.deleteWebhook(paramStr(req.params.id));
      res.json({ webhooks });
    }),
  );

  app.post(
    '/api/v1/integrations/webhooks/:id/test',
    wrap(async (req, res) => {
      res.json(await engine.testWebhook(paramStr(req.params.id)));
    }),
  );

  // --- Fast Auth Verification & Batched UI Bootstrap ---
  app.get('/api/v1/auth/check', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      authenticated: true,
      service: 'agy-control-gateway',
      version: APP_VERSION,
      lsConnected: engine.api.isConfigured(),
      sseClients: activeSseClients,
      lanOrigins: collectLanOrigins(actualListenPort),
      externalUrl: cachedExternalUrl,
      timestamp: new Date().toISOString(),
    });
  });

  app.get(
    '/api/v1/bootstrap',
    wrap(async (req, res) => {
      const fast = req.query.fast === '1' || req.query.fast === 'true';
      const payload = await engine.getBootstrapSnapshot({ fast });
      res.setHeader('Cache-Control', 'no-store');
      sendJsonMaybeGzip(req, res, payload);
    }),
  );

  // Authenticated raw binary/image asset streaming for standalone Web & Mobile APK
  app.get(
    '/api/v1/files/raw',
    wrap(async (req, res) => {
      const rawPath =
        typeof req.query.path === 'string'
          ? req.query.path
          : typeof req.query.filePath === 'string'
            ? req.query.filePath
            : '';
      const conversationId =
        typeof req.query.conversationId === 'string'
          ? req.query.conversationId
          : undefined;
      const download =
        req.query.download === '1' || req.query.download === 'true';
      const raw = await engine.readFileRaw(rawPath, conversationId);
      const asciiFallback = raw.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
      const utf8Encoded = encodeURIComponent(raw.fileName);
      res.setHeader('Content-Type', raw.mimeType);
      res.setHeader('Content-Length', String(raw.buffer.length));
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader(
        'Content-Disposition',
        `${download ? 'attachment' : 'inline'}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
      );
      if (raw.isSvg) {
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
      }
      res.send(raw.buffer);
    }),
  );

  // --- Real-time Event Stream (SSE) ---
  app.get('/api/v1/events', (req, res) => {
    req.socket?.setTimeout?.(0);
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true, 15_000);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    activeSseClients += 1;
    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };

    safeWrite(
      `retry: 1500\nevent: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`,
    );

    const lastEventIdHeader = req.headers['last-event-id'];
    const lastEventId =
      typeof lastEventIdHeader === 'string'
        ? lastEventIdHeader
        : typeof req.query.lastEventId === 'string'
          ? req.query.lastEventId
          : null;
    for (const missed of engine.getEventsSince(lastEventId)) {
      safeWrite(
        `id: ${missed.id}\nevent: ${missed.type}\ndata: ${JSON.stringify(missed)}\n\n`,
      );
    }

    const unsubscribe = engine.onEvent((event) => {
      safeWrite(
        `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    });

    const keepAlive = setInterval(() => {
      safeWrite(': keepalive\n\n');
    }, 15_000);
    keepAlive.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSseClients = Math.max(0, activeSseClients - 1);
      clearInterval(keepAlive);
      unsubscribe();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  // --- Streamable HTTP MCP Transport (/mcp) ---
  app.all('/mcp', async (req, res) => {
    const mcpServer = createAgyControlServer({ engine });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal server error',
          },
          id: null,
        });
      }
    }
  });

  const server = await new Promise<http.Server>((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.on('error', reject);
  });

  const tuneHttpServer = (srv: http.Server) => {
    srv.keepAliveTimeout = 65_000;
    srv.headersTimeout = 70_000;
    srv.on('connection', (socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
    });
  };
  tuneHttpServer(server);

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  actualListenPort = actualPort;

  // Bind optional external port-forward listener (e.g. 25569) alongside primary :3000 so router rules to either port work
  const requestedForwardPort =
    options.port === undefined && !isWorkerRole
      ? (config.externalPort ?? DEFAULT_EXTERNAL_PORT)
      : 0;
  let forwardServer: http.Server | null = null;
  if (
    requestedForwardPort > 0 &&
    requestedForwardPort !== actualPort &&
    requestedForwardPort !== 80 &&
    requestedForwardPort !== 443
  ) {
    forwardServer = await new Promise<http.Server | null>((resolve) => {
      const fsrv = app.listen(requestedForwardPort, host, () => resolve(fsrv));
      fsrv.once('error', () => resolve(null));
    });
    if (forwardServer) {
      tuneHttpServer(forwardServer);
    }
  }
  const activeForwardPort =
    forwardServer && typeof forwardServer.address() === 'object'
      ? ((forwardServer.address() as { port?: number } | null)?.port ?? null)
      : null;

  if (process.env.AGY_DISABLE_RUNTIME_MONITOR !== '1') {
    engine.startRuntimeHealthMonitor();
  }

  const connectHost =
    host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const baseUrl = `http://${connectHost}:${actualPort}`;

  return {
    server,
    forwardServer,
    engine,
    host,
    port: actualPort,
    forwardPort: activeForwardPort,
    baseUrl,
    token: activeToken,
    close: async () => {
      unsubscribeTokenSync();
      await Promise.allSettled([
        engine.shutdownRuntimes(),
        engine.shutdownAccounts(),
        internalMcpClient.close(),
        internalMcpServer.close(),
      ]);
      const closeHttp = (srv: http.Server | null) =>
        new Promise<void>((resolve, reject) => {
          if (!srv || !srv.listening) {
            resolve();
            return;
          }
          srv.closeAllConnections?.();
          srv.close((err) => (err ? reject(err) : resolve()));
        });
      await Promise.all([closeHttp(server), closeHttp(forwardServer)]);
    },
  };
}
