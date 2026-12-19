// Development only: rebuild from source and reopen the app, so changes to the main process, the core or the UI
// show without going back to the terminal. A packaged app never registers it (main.ts checks app.isPackaged).
import { app, BrowserWindow } from 'electron';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

/** How much of a failed build's output comes back to the window. */
const BUILD_OUTPUT_LINES = 15;
const BUILD_COMMAND = 'npm run build';
/** Quit-time events that end a running build: closing the window, and quitting without it (Cmd+Q, Ctrl+C). */
const QUIT_EVENTS = ['window-all-closed', 'will-quit'] as const;

let isRestarting = false;
let runningBuild: ChildProcess | null = null;
let wasBuildStopped = false;

/**
 * Builds and, if it passes, closes the windows so the app's usual shutdown runs (chats stop, enterprise sessions
 * end), then starts again with the same command line. A failed build throws with the end of its output and leaves
 * the app running. Quitting during the build stops it and nothing reopens.
 */
export async function rebuildAndRestart(root: string): Promise<void> {
  if (isRestarting) throw new Error('Already rebuilding.');
  isRestarting = true;
  for (const event of QUIT_EVENTS) app.once(event as 'will-quit', stopBuild);
  try {
    await runBuild(root);
  } catch (e) {
    isRestarting = false;
    throw e;
  } finally {
    for (const event of QUIT_EVENTS) app.removeListener(event as 'will-quit', stopBuild);
  }
  if (BrowserWindow.getAllWindows().length === 0) return;
  app.relaunch();
  // Closing the windows ends in app.quit(), whose before-quit handler (main.ts) stops the engine first.
  for (const w of BrowserWindow.getAllWindows()) w.close();
}

function runBuild(root: string): Promise<void> {
  return new Promise((resolve, reject) => {
    wasBuildStopped = false;
    // Through the shell, which finds npm.cmd on Windows. Its own process group elsewhere, so stopBuild reaches npm's children.
    const child = spawn(BUILD_COMMAND, { cwd: root, shell: true, windowsHide: true, detached: process.platform !== 'win32' });
    runningBuild = child;
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { output += d; });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => { output += d; });
    child.on('error', (e) => { runningBuild = null; reject(e); });
    child.on('close', (code) => {
      runningBuild = null;
      if (code === 0) return resolve();
      if (wasBuildStopped) return reject(new Error('The app is quitting, so the build was stopped.'));
      const tail = output.trim().split(/\r?\n/).slice(-BUILD_OUTPUT_LINES).join('\n');
      // The relaunched app has no terminal, so the window may be the only place this shows; the log keeps it too.
      console.error(`[dev restart] ${BUILD_COMMAND} failed:\n${output}`);
      reject(new Error(`Build failed, so Weft wasn't restarted:\n${tail}`));
    });
  });
}

/** Ends the build and everything it started (tsc, the UI build), so none of it outlives the app. */
function stopBuild() {
  const pid = runningBuild?.pid;
  if (!pid) return;
  wasBuildStopped = true;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-pid); } catch { /* already gone */ } }
}
