import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginSrcDir = path.join(rootDir, 'plugin');
const distServer = path.join(rootDir, 'dist', 'server.mjs');
const distGateway = path.join(rootDir, 'dist', 'gateway.mjs');
const distUi = path.join(rootDir, 'dist', 'ui', 'index.html');

const targetDir = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'agy-control',
);

async function assertExists(filePath, label) {
  try {
    return await fs.stat(filePath);
  } catch {
    throw new Error(
      `Missing ${label} at ${filePath}. Run 'npm run build' first.`,
    );
  }
}

async function copyDirOverwrite(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirOverwrite(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function main() {
  const serverStat = await assertExists(distServer, 'built MCP server bundle');
  const gatewayStat = await assertExists(distGateway, 'built HTTP gateway bundle');
  const uiStat = await assertExists(distUi, 'built singlefile MCP App HTML');
  if (uiStat.size > 10 * 1024 * 1024) {
    throw new Error(
      `UI HTML bundle exceeds 10 MiB Antigravity limit (${uiStat.size} bytes)`,
    );
  }

  // Update files in place so a running Windows MCP server holding cwd doesn't cause EBUSY.
  await copyDirOverwrite(pluginSrcDir, targetDir);

  const destDist = path.join(targetDir, 'dist');
  await fs.mkdir(path.join(destDist, 'ui'), { recursive: true });
  await fs.copyFile(distServer, path.join(destDist, 'server.mjs'));
  await fs.copyFile(distGateway, path.join(destDist, 'gateway.mjs'));
  await fs.copyFile(distUi, path.join(destDist, 'ui', 'index.html'));

  const releasesDir = path.join(rootDir, 'releases');
  try {
    const entries = await fs.readdir(releasesDir, { withFileTypes: true });
    const apks = entries.filter((e) => e.isFile() && e.name.endsWith('.apk'));
    if (apks.length > 0) {
      const destRel = path.join(targetDir, 'releases');
      await fs.mkdir(destRel, { recursive: true });
      for (const apk of apks) {
        await fs.copyFile(path.join(releasesDir, apk.name), path.join(destRel, apk.name));
      }
    }
  } catch {
    // releases optional
  }

  console.log(`Deployed agy-control plugin to: ${targetDir}`);
  console.log(`- server.mjs: ${serverStat.size} bytes`);
  console.log(`- gateway.mjs: ${gatewayStat.size} bytes`);
  console.log(`- ui/index.html: ${uiStat.size} bytes`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
