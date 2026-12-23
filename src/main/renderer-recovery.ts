import { app, dialog, type BrowserWindow } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_RELOADS = 3;
const WINDOW_MS = 60_000;

/** Caps automatic reloads so a crash on startup can't become an endless loop. */
export class CrashLimiter {
  private reloads: number[] = [];

  /** Record a reload at `now` and allow it, unless the recent quota is spent. */
  allow(now: number): boolean {
    this.reloads = this.reloads.filter((t) => now - t < WINDOW_MS);
    if (this.reloads.length >= MAX_RELOADS) return false;
    this.reloads.push(now);
    return true;
  }

  reset(): void {
    this.reloads = [];
  }
}

/** Every way a renderer can disappear needs recovery, except a clean exit. */
export function shouldRecover(reason: string): boolean {
  return reason !== 'clean-exit';
}

export function rendererLogPath(): string {
  return join(app.getPath('userData'), 'logs', 'renderer.log');
}

/** Append one JSON line. Best-effort: logging must never block recovery. */
function log(event: string, details: object = {}): void {
  const entry = {
    at: new Date().toISOString(),
    event,
    ...details,
    version: app.getVersion(),
    electron: process.versions.electron,
    uptimeSec: Math.round(process.uptime()),
    // Chromium's accessibility tree only exists when another app asks for it,
    // and has crashed the renderer before (0.37.0, Electron 42.3.1).
    accessibility: app.accessibilitySupportEnabled,
  };
  console.error('renderer:', JSON.stringify(entry));
  try {
    mkdirSync(dirname(rendererLogPath()), { recursive: true });
    appendFileSync(rendererLogPath(), `${JSON.stringify(entry)}\n`);
  } catch (err) {
    console.error('renderer-recovery: could not write log', err);
  }
}

/**
 * Bring the window back when its renderer process dies. Electron leaves the
 * window open with nothing drawing in it, which looks like a blank app. The PTYs
 * live in main and survive, so a reload re-adopts every terminal, as ⌘R does.
 *
 * A hang is only logged: it may clear by itself, and a forced reload would throw
 * away unsaved edits.
 */
export function installRendererRecovery(win: BrowserWindow, isQuitting: () => boolean): void {
  const limiter = new CrashLimiter();

  const reload = () => {
    if (!win.isDestroyed() && !isQuitting()) win.webContents.reload();
  };

  const askToReload = async () => {
    const { response } = await dialog.showMessageBox(win, {
      type: 'error',
      message: 'The Treeline window keeps crashing',
      detail:
        'Your terminals are still running. Reload to try again, or quit to end them.\n\n' +
        `Details: ${rendererLogPath()}`,
      buttons: ['Reload', 'Quit'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response === 1) {
      app.quit();
      return;
    }
    limiter.reset();
    reload();
  };

  win.webContents.on('render-process-gone', (_e, { reason, exitCode }) => {
    if (isQuitting() || !shouldRecover(reason)) return;
    log('gone', { reason, exitCode });
    // Leave Electron's crash notification before touching the dead webContents.
    setImmediate(() => {
      if (win.isDestroyed() || isQuitting()) return;
      if (limiter.allow(Date.now())) reload();
      else void askToReload();
    });
  });

  win.on('unresponsive', () => log('unresponsive'));
  win.on('responsive', () => log('responsive'));
}
