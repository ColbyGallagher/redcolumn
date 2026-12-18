// Builds what the desktop project runs: the web app with its test hook into apps/web/dist-e2e
// (VITE_E2E=1, never the shipped dist), the Electron main process (apps/desktop/dist) and
// search by meaning's model (apps/desktop/dist/semantic).
import { show } from '../../scripts/lib/cli.mjs';

/** Runs a program from the repository root (no shell); stops the build if it fails. */
const step = (cmd, args, env = {}) => {
  const code = show(cmd, args, { env: { ...process.env, ...env } });
  if (code !== 0) process.exit(code);
};

step('pnpm', ['--filter', '@nb/web', 'exec', 'vite', 'build', '--outDir', 'dist-e2e', '--emptyOutDir'], { VITE_E2E: '1' });
step('pnpm', ['--filter', '@nb/desktop', 'build']);
// Search by meaning's model (cached after the first download), so the desktop tests can use it.
step(process.execPath, ['apps/desktop/scripts/fetch-search-models.mjs']);
