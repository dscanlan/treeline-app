// End-to-end harness for "a dead renderer must not leave a blank window".
//
// Launches the built app, runs a marker TUI in a scratch terminal, then sends the
// window's renderer process a real SIGSEGV (what a native Chromium crash looks
// like). Asserts that the UI comes back in a new process with the same shell
// re-adopted, that the crash was logged, and that repeated crashes end in a
// prompt instead of an endless reload loop.
//
// Everything is driven through the main process: Playwright's page object does
// not outlive a renderer crash.
//
// Run:  node tests/e2e/renderer-crash-harness.mjs
// Needs:  npm run build   (uses out/main/index.js)

import { _electron as electron } from 'playwright';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAIN = join(ROOT, 'out', 'main', 'index.js');
const userDataDir = mkdtempSync(join(tmpdir(), 'treeline-crash-e2e-'));
const LOG = join(userDataDir, 'logs', 'renderer.log');

// Redraws on SIGWINCH, and prints its own pid so we can tell "same process
// re-adopted" from "a new shell was opened".
const MARKER = join(userDataDir, 'marker.mjs');
writeFileSync(
  MARKER,
  [
    "process.stdout.write('\\x1b[?1049h');",
    "const draw = () => process.stdout.write('\\x1b[2J\\x1b[HCRASH_MARKER_' + process.pid + '_');",
    'draw();',
    "process.on('SIGWINCH', draw);",
    'setInterval(() => {}, 1 << 30);',
  ].join('\n'),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  return null;
}

const app = await electron.launch({
  args: [MAIN, '--no-sandbox', '--disable-gpu', `--user-data-dir=${userDataDir}`],
});

/** Evaluate in the window's renderer; null when it is dead or not answering. */
const inRenderer = (code) =>
  app.evaluate(async ({ BrowserWindow }, src) => {
    const wc = BrowserWindow.getAllWindows()[0]?.webContents;
    if (!wc || wc.isCrashed()) return null;
    return Promise.race([
      wc.executeJavaScript(src),
      new Promise((r) => setTimeout(() => r(null), 1000)),
    ]);
  }, code);
const rendererPid = () =>
  app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]?.webContents;
    return !wc || wc.isCrashed() ? 0 : wc.getOSProcessId();
  });
const marker = async () =>
  (await inRenderer("document.querySelector('.xterm-rows')?.innerText ?? ''"))?.match(
    /CRASH_MARKER_\d+_/,
  )?.[0] ?? null;
const uiMounted = () => inRenderer("(document.getElementById('root')?.childElementCount ?? 0) > 0");

async function crash() {
  const pid = await rendererPid();
  process.kill(pid, 'SIGSEGV');
  return pid;
}
/** Resolves to the replacement renderer's pid once its UI is mounted, else null. */
const recoveredFrom = (oldPid, timeoutMs) =>
  until(async () => {
    const pid = await rendererPid();
    return pid && pid !== oldPid && (await uiMounted()) ? pid : null;
  }, timeoutMs);

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

try {
  // Stand-in for the native "keeps crashing" prompt: record it, choose Reload.
  await app.evaluate(({ dialog }) => {
    globalThis.__prompts = [];
    dialog.showMessageBox = async (...args) => {
      globalThis.__prompts.push(args.at(-1).message);
      return { response: 0, checkboxChecked: false };
    };
  });

  const page = await app.firstWindow();
  await page.getByTitle('Open a scratch terminal in your home directory').click();
  await page.waitForSelector('.xterm-rows', { timeout: 15000 });
  await until(() => inRenderer("document.querySelector('.xterm-rows').innerText.trim().length > 0"));
  await sleep(1500);
  await page.locator('.xterm-screen').first().click();
  await page.keyboard.insertText(`${process.execPath} ${MARKER}`);
  await page.keyboard.press('Enter');
  const before = await until(marker);
  check('terminal is running before the crash', before, before);

  const first = await crash();
  const second = await recoveredFrom(first);
  check('UI comes back in a new renderer', second, `${first} -> ${second}`);
  const after = await until(marker, 6000);
  check('same terminal process is re-adopted', before && after === before, String(after));

  const logged = existsSync(LOG) ? readFileSync(LOG, 'utf8') : '';
  check('crash is logged with its reason', /"event":"gone".*"reason":"crashed"/.test(logged));

  if (second) {
    let recovered = true;
    for (let i = 0; i < 2; i++) recovered &&= !!(await recoveredFrom(await crash()));
    const quiet = await app.evaluate(() => globalThis.__prompts.length);
    check('first three crashes reload silently', recovered && quiet === 0);

    const last = await crash();
    const prompted = await until(() => app.evaluate(() => globalThis.__prompts.length));
    check('fourth crash in a minute asks first', prompted === 1, `prompts: ${prompted}`);
    check('choosing Reload brings the UI back', await recoveredFrom(last));
  } else {
    check('repeated crashes are limited', false, 'never recovered');
  }
} finally {
  await app.close().catch(() => {});
}
const pass = results.every(Boolean);
console.log('RESULT:', pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
