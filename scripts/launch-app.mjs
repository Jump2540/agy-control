import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'agy-control',
);
const appDataDir =
  process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
  path.join(os.homedir(), '.gemini', 'antigravity');
const pluginDataDir =
  process.env.PLUGIN_DATA?.trim() ||
  path.join(appDataDir, 'plugin_data', 'agy-control');
const gatewayJsonPath = path.join(pluginDataDir, 'gateway.json');

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readGatewayCfg() {
  try {
    const raw = (await fs.readFile(gatewayJsonPath, 'utf8')).replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return { host: '127.0.0.1', port: 3000, token: '' };
  }
}

async function isHealthy(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/api/v1/health`, {
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureGatewayRunning() {
  let cfg = await readGatewayCfg();
  const host =
    cfg.host === '0.0.0.0' || cfg.host === '::'
      ? '127.0.0.1'
      : cfg.host || '127.0.0.1';
  const port = cfg.port || 3000;
  const baseUrl = `http://${host}:${port}`;

  if (!(await isHealthy(baseUrl))) {
    const deployedGw = path.join(pluginDir, 'dist', 'gateway.mjs');
    const localGw = path.join(rootDir, 'dist', 'gateway.mjs');
    const gwScript = (await exists(deployedGw)) ? deployedGw : localGw;
    if (!(await exists(gwScript))) {
      throw new Error("gateway.mjs not found. Run 'npm run build' first.");
    }

    const env = { ...process.env };
    if (!env.DISCORD_BOT_TOKEN && env.ANTIGRAVITY_DISCORD_BOT_TOKEN) {
      env.DISCORD_BOT_TOKEN = env.ANTIGRAVITY_DISCORD_BOT_TOKEN;
    }

    const child = spawn(process.execPath, [gwScript], {
      cwd: path.dirname(path.dirname(gwScript)),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    child.unref();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await isHealthy(baseUrl)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!(await isHealthy(baseUrl))) {
      throw new Error(`Timed out waiting for AGY Control Gateway at ${baseUrl}`);
    }
    cfg = await readGatewayCfg();
  }

  return { baseUrl, token: cfg.token || '' };
}

async function findAppBrowser() {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp =
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

    const candidates = [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    for (const c of candidates) {
      if (await exists(c)) return c;
    }
  } else if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
    for (const c of candidates) {
      if (await exists(c)) return c;
    }
  }
  return null;
}

async function main() {
  const noBrowser = process.argv.includes('--no-browser');
  const { baseUrl, token } = await ensureGatewayRunning();
  const launchUrl = token
    ? `${baseUrl}/#token=${encodeURIComponent(token)}`
    : `${baseUrl}/`;

  if (noBrowser) {
    console.log(`AGY Control Standalone App ready at ${baseUrl}/`);
    return;
  }

  const browserBin = await findAppBrowser();
  if (browserBin) {
    const appDataProfile = path.join(pluginDataDir, 'desktop-app-profile');
    const child = spawn(
      browserBin,
      [
        `--app=${launchUrl}`,
        `--user-data-dir=${appDataProfile}`,
        '--no-first-run',
      ],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    console.log(
      `Launched AGY Control Dedicated App window (${path.basename(browserBin)}) -> ${baseUrl}/`,
    );
    return;
  }

  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', launchUrl], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [launchUrl], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [launchUrl], { detached: true, stdio: 'ignore' }).unref();
  }
  console.log(`Opened AGY Control App in browser -> ${baseUrl}/`);
}

main().catch((err) => {
  console.error('Failed to launch AGY Control Desktop App:', err);
  process.exit(1);
});
