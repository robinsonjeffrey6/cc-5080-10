import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function repoRoot() {
  return REPO_ROOT;
}

export function multiarchTriplet() {
  return process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
}

export function runtimeDir() {
  return process.env.MX_RUNTIME_DIR || path.join(REPO_ROOT, '.runtime');
}

export function resolveChromeBin() {
  const candidates = [];
  if (process.env.MX_CHROME_BIN) candidates.push(process.env.MX_CHROME_BIN);
  candidates.push(path.join(runtimeDir(), 'root/usr/lib/chromium/chromium'));
  candidates.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable');
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore
    }
  }
  throw new Error(
    'No Chromium executable found. Run `npm run setup:runtime` (Debian) or set MX_CHROME_BIN to a Chromium/Chrome binary.'
  );
}

export function chromeLibraryPath() {
  const root = path.join(runtimeDir(), 'root');
  const triplet = multiarchTriplet();
  return [
    path.join(root, 'usr/lib', triplet),
    path.join(root, 'usr/lib', triplet, 'pulseaudio'),
    path.join(root, 'lib', triplet),
    path.join(root, 'usr/lib/chromium'),
  ].join(':');
}

export function launchOptions(extra = {}) {
  const executablePath = resolveChromeBin();
  const libPath = chromeLibraryPath();
  const env = { ...process.env };
  if (fs.existsSync(path.join(runtimeDir(), 'root'))) {
    env.LD_LIBRARY_PATH = `${libPath}${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ''}`;
  }
  return {
    executablePath,
    headless: true,
    env,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--force-color-profile=srgb',
    ],
    ...extra,
  };
}

export async function launchBrowser(extra = {}) {
  return puppeteer.launch(launchOptions(extra));
}

export async function browserRuntimeInfo(browser) {
  const version = await browser.version();
  let provisioned = null;
  const manifest = path.join(runtimeDir(), 'runtime-versions.json');
  try {
    provisioned = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  } catch {
    provisioned = null;
  }
  return {
    kind: 'chromium',
    version,
    executablePath: resolveChromeBin(),
    provisioned,
    userAgent: await browser.userAgent().catch(() => null),
  };
}
