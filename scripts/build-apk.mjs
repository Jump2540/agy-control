import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(rootDir, 'android');
const releasesDir = path.join(rootDir, 'releases');

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveJavaHome() {
  if (process.env.JAVA_HOME && (await exists(path.join(process.env.JAVA_HOME, 'bin', 'java.exe')))) {
    return process.env.JAVA_HOME;
  }
  const candidates = [
    'C:\\Program Files\\Eclipse Adoptium\\jdk-17.0.20.8-hotspot',
    'C:\\Program Files\\Android\\Android Studio\\jbr',
  ];
  for (const c of candidates) {
    if (await exists(c)) return c;
  }
  // Scan Eclipse Adoptium for JDK 17
  try {
    const adoptium = 'C:\\Program Files\\Eclipse Adoptium';
    const dirs = await fs.readdir(adoptium);
    const jdk17 = dirs.find((d) => d.startsWith('jdk-17'));
    if (jdk17) return path.join(adoptium, jdk17);
  } catch {
    // ignore
  }
  return process.env.JAVA_HOME || '';
}

async function resolveAndroidSdk() {
  const fromEnv = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (fromEnv && (await exists(fromEnv))) return fromEnv;
  const winDefault = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Android',
    'Sdk',
  );
  if (await exists(winDefault)) return winDefault;
  const macDefault = path.join(os.homedir(), 'Library', 'Android', 'sdk');
  if (await exists(macDefault)) return macDefault;
  const linuxDefault = path.join(os.homedir(), 'Android', 'Sdk');
  if (await exists(linuxDefault)) return linuxDefault;
  throw new Error('Android SDK directory not found. Set ANDROID_HOME.');
}

async function resolveGradleCmd() {
  const wrapperBat = path.join(
    androidDir,
    process.platform === 'win32' ? 'gradlew.bat' : 'gradlew',
  );
  if (await exists(wrapperBat)) return wrapperBat;

  const wrapperDists = path.join(os.homedir(), '.gradle', 'wrapper', 'dists');
  try {
    const distNames = (await fs.readdir(wrapperDists)).filter((d) =>
      d.startsWith('gradle-8.'),
    );
    distNames.sort().reverse();
    for (const dn of distNames) {
      const subDirs = await fs.readdir(path.join(wrapperDists, dn));
      for (const hashDir of subDirs) {
        const innerDirs = await fs.readdir(path.join(wrapperDists, dn, hashDir));
        for (const inner of innerDirs) {
          const bin = path.join(
            wrapperDists,
            dn,
            hashDir,
            inner,
            'bin',
            process.platform === 'win32' ? 'gradle.bat' : 'gradle',
          );
          if (await exists(bin)) return bin;
        }
      }
    }
  } catch {
    // fallback to system gradle
  }
  return process.platform === 'win32' ? 'gradle.bat' : 'gradle';
}

async function resolveBuildTool(sdkDir, baseName) {
  const btDir = path.join(sdkDir, 'build-tools');
  const versions = (await fs.readdir(btDir)).sort().reverse();
  for (const v of versions) {
    const p = path.join(btDir, v, baseName);
    if (await exists(p)) return p;
  }
  return null;
}

async function ensureReleaseKeystore(javaHome, keystorePath) {
  if (await exists(keystorePath)) {
    return;
  }
  await fs.mkdir(path.dirname(keystorePath), { recursive: true });
  const keytool = javaHome
    ? path.join(javaHome, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool')
    : 'keytool';
  const pass = process.env.AGY_KEYSTORE_PASSWORD || 'agycontrol-release-pass';
  const alias = process.env.AGY_KEY_ALIAS || 'agycontrol';

  console.log(`Generating persistent Android release keystore at ${keystorePath}...`);
  execFileSync(
    keytool,
    [
      '-genkeypair',
      '-v',
      '-keystore',
      keystorePath,
      '-alias',
      alias,
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '10000',
      '-storepass',
      pass,
      '-keypass',
      pass,
      '-dname',
      'CN=AGY Control, OU=Antigravity, O=AGY Control, L=Seoul, C=KR',
    ],
    { stdio: 'inherit' },
  );
}

async function main() {
  const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));
  const versionName = process.env.AGY_VERSION_NAME || pkg.version || '1.0.0';
  const [maj = 1, min = 0, pat = 0] = versionName
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const computedCode = String(maj * 10000 + min * 100 + pat);
  const versionCode = process.env.AGY_VERSION_CODE || computedCode;
  const githubRepo = process.env.AGY_GITHUB_REPO || 'Jump2540/agy-control';

  // 1. Build singlefile web bundle if not skipped
  if (!process.argv.includes('--skip-ui')) {
    console.log('1/4 Building web UI bundle...');
    if (process.platform === 'win32') {
      execFileSync('cmd.exe', ['/d', '/c', 'npm', 'run', 'build:ui'], {
        cwd: rootDir,
        stdio: 'inherit',
      });
    } else {
      execFileSync('npm', ['run', 'build:ui'], {
        cwd: rootDir,
        stdio: 'inherit',
      });
    }
  }

  // 2. Copy dist/ui/index.html -> android/app/src/main/assets/www/index.html
  const srcHtml = path.join(rootDir, 'dist', 'ui', 'index.html');
  const destHtml = path.join(androidDir, 'app', 'src', 'main', 'assets', 'www', 'index.html');
  await fs.mkdir(path.dirname(destHtml), { recursive: true });
  await fs.copyFile(srcHtml, destHtml);

  // 3. Configure SDK, Java, Keystore
  const javaHome = await resolveJavaHome();
  const sdkDir = await resolveAndroidSdk();
  const gradleCmd = await resolveGradleCmd();
  const keystorePath = path.join(rootDir, 'keystore', 'agy-release.jks');
  await ensureReleaseKeystore(javaHome, keystorePath);

  console.log(`2/4 Building signed Android Release APK (v${versionName}, code ${versionCode})...`);
  const env = {
    ...process.env,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    ANDROID_HOME: sdkDir,
    ANDROID_SDK_ROOT: sdkDir,
    AGY_VERSION_NAME: versionName,
    AGY_VERSION_CODE: versionCode,
    AGY_GITHUB_REPO: githubRepo,
    AGY_KEYSTORE_PATH: process.env.AGY_KEYSTORE_PATH || keystorePath,
  };

  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(gradleCmd)) {
    execFileSync('cmd.exe', ['/d', '/c', gradleCmd, 'assembleRelease', '--no-daemon'], {
      cwd: androidDir,
      env,
      stdio: 'inherit',
    });
  } else {
    execFileSync(gradleCmd, ['assembleRelease', '--no-daemon'], {
      cwd: androidDir,
      env,
      stdio: 'inherit',
    });
  }

  const builtApk = path.join(
    androidDir,
    'app',
    'build',
    'outputs',
    'apk',
    'release',
    'app-release.apk',
  );
  if (!(await exists(builtApk))) {
    throw new Error(`Expected release APK not found at ${builtApk}`);
  }

  // 4. Verify signature with apksigner
  console.log('3/4 Verifying APK signature...');
  const apksigner = await resolveBuildTool(
    sdkDir,
    process.platform === 'win32' ? 'apksigner.bat' : 'apksigner',
  );
  if (apksigner) {
    if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(apksigner)) {
      execFileSync('cmd.exe', ['/d', '/c', apksigner, 'verify', '--print-certs', builtApk], {
        env,
        stdio: 'inherit',
      });
    } else {
      execFileSync(apksigner, ['verify', '--print-certs', builtApk], {
        env,
        stdio: 'inherit',
      });
    }
  }

  await fs.mkdir(releasesDir, { recursive: true });
  const outApk = path.join(releasesDir, `AGY-Control-v${versionName}.apk`);
  await fs.copyFile(builtApk, outApk);
  const stat = await fs.stat(outApk);
  console.log(`4/4 Release APK ready: ${outApk} (${stat.size} bytes)`);
}

main().catch((err) => {
  console.error('APK build failed:', err);
  process.exit(1);
});
