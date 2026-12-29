// The watcher that reap.ts starts. Windows only, as hosting is. Everything it is told comes through
// the environment, so that its own command line names none of the folders it looks for.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

if (process.argv[2] === 'launch') {
  spawn(process.execPath, [import.meta.filename], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
} else {
  const watched = Number(process.env.RC_REAP_PID);
  const dirs = JSON.parse(process.env.RC_REAP_DIRS ?? '[]');
  const alive = () => {
    try {
      process.kill(watched, 0);
      return true;
    } catch {
      return false;
    }
  };
  while (alive()) {
    if (!dirs.some((dir) => existsSync(dir))) process.exit(0);
    await new Promise((done) => setTimeout(done, 1000));
  }
  if (dirs.some((dir) => existsSync(dir))) await reap(dirs);
}

async function reap(dirs) {
  // The database first, and by its own program, so that it closes its files.
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir, { recursive: true })) {
      if (!String(file).endsWith('postmaster.pid')) continue;
      await run(join(process.env.RC_REAP_PG_BIN ?? '', 'pg_ctl.exe'), ['stop', '-D', dirname(join(dir, String(file))), '-m', 'fast', '-w', '-t', '30']).catch(() => {});
    }
  }
  // Then whatever else still names one of the folders: the app, its helpers and the server.
  const script = `
    $dirs = $env:RC_REAP_DIRS | ConvertFrom-Json
    Get-CimInstance Win32_Process | Where-Object {
      $line = "$($_.CommandLine)".Replace('/', '\').ToLowerInvariant()
      $_.ProcessId -ne $PID -and ($dirs | Where-Object { $line.Contains($_.ToLowerInvariant()) })
    } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }).catch(() => {});
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch {
      // Something still holds a file: it stays for Windows' own clean-up.
    }
  }
}
