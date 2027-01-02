# Working on redcolumn

Read this before changing code, whether you are a person or an AI agent. [CONTRIBUTING.md](CONTRIBUTING.md)
covers how to get a change merged; this file covers how to make it.

**Scoped guides** (read the one for the area you touch):
[markup and PDF round trips](packages/markup/AGENTS.md) ·
[desktop app](apps/desktop/AGENTS.md) ·
[interface text and translation](packages/i18n/AGENTS.md) ·
[end-to-end tests](e2e/README.md)

## Where code belongs

pnpm monorepo, Node 24 (`.nvmrc`), pnpm version from `packageManager` in `package.json`.

| Folder | What it is | May import |
|---|---|---|
| `packages/i18n` | `msg()`, catalogs, locale-aware numbers | nothing in the repo |
| `packages/sheets` | sheet numbers, sheet links | nothing |
| `packages/pdf-core` | PDFium (WebAssembly) in a Web Worker | nothing |
| `packages/measure` | scales, measurements, snapping, symbol search | i18n |
| `packages/stitch` | stitching sheets along match lines | sheets |
| `packages/model3d` | the 3D model viewer | measure |
| `packages/markup` | markup model, PDF annotation import/export, XFDF, FDF, Bluebeam files | measure, sheets |
| `apps/web` | the React app (everything the user sees) | any package |
| `apps/desktop` | Electron shell: windows, files, IPC, installer | no workspace package; it loads the web build |
| `e2e` | Playwright tests, run against web and desktop | (drives the apps) |

A package imports only what its *May import* column names: no package imports `apps/*`, and
nothing imports `@nb/web`. Add a dependency between packages only with the maintainer's
agreement. Logic that can be tested without a browser belongs in a package or a plain `.ts`
module, not in a React component.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm dev                 # web app on Vite
pnpm check:client-data   # no client drawings or identifiers (also a pre-commit hook)
pnpm i18n:check          # catalogs, untranslated literals, logical CSS
pnpm typecheck
pnpm test                # every package's unit tests (node --test)
pnpm check:tests         # every *.test.* file is reached by some package's test script
pnpm check:e2e-coverage  # no new 'todo' commands in e2e/coverage.ts
pnpm check:unsafe        # no temp-folder, regex, HTML, shell, eval or unbounded-inflate patterns
pnpm build && pnpm check:bundle
pnpm e2e:web             # Playwright, web (see e2e/README.md for first-run setup)
pnpm verify:fast         # client-data + the check:* guards + typecheck + test
pnpm verify              # everything, including both e2e projects
```

Some slow tests do not run on every change:

- **Drive session timing** (`apps/web/src/studio/drive/folder.realtime.test.ts`, over a minute). If your change
  touches the Drive session or folder code (`apps/web/src/studio`, `apps/desktop/src/folderDrive.ts`), run
  `pnpm --filter @nb/web test` with `RUN_REALTIME_TESTS=1` set. The release workflow always runs it.
- **3D end-to-end specs** (`e2e/specs/model3d*.spec.ts`). CI runs them when a change touches a path listed in
  `scripts/touches-3d.mjs`, and every release runs them. Add new 3D folders to that list. If you change shared
  code that the 3D views depend on, run `pnpm e2e:web model3d` yourself.

Package test scripts list their files with globs. `src/*.test.ts` is **not recursive**: a test in
`src/sub/x.test.ts` never runs unless the file is listed or the glob is `"src/**/*.test.ts"`, in double
quotes (unquoted, the Linux shell does not recurse).
`pnpm check:tests` (in CI) fails if a test file is not reached.

## Rules that CI enforces

- **Client data.** The repository is public. Never commit client drawings, project names, drawing
  numbers, people's names, email addresses or local paths, in files, commit messages or PR text.
  Use the generated fixtures and fictional names. `scripts/check-client-data.mjs` checks files and,
  on a PR, every commit message and added line.
- **Interface text** goes through `msg()` from `@nb/i18n`, never as a bare literal
  ([packages/i18n/AGENTS.md](packages/i18n/AGENTS.md)).
- **Commands need tests.** Every command in `apps/web/src/commands/appCommands.ts` has an entry in
  `e2e/coverage.ts`. A new command gets `{ spec: '<file>' }` with a test that runs it, or
  `{ skip: '<reason>' }` if it cannot run unattended. Not `'todo'`: `pnpm check:e2e-coverage`
  fails on any `'todo'` not already in `e2e/coverage-todo.json`, and that list only shrinks. That every
  command is listed at all is checked by the e2e suite (the `e2e-web` job, not yet a required check).

- **Commands need help.** A new command in `appCommands.ts` is named in a page under
  `apps/web/public/help/pages`, in bold (`**Stapler…**`) or as a menu path (`{{File > Stapler…}}`), and
  every page is listed in `toc.js`. `pnpm check:help-coverage` fails on a new command with no help text.
  `scripts/help-coverage-baseline.json` lists the commands documented before this check and only shrinks.

- **Unsafe patterns.** `pnpm check:unsafe` (`scripts/check-unsafe.mjs`) fails on code that has caused
  security bugs; use the safe helper instead:

  | Instead of | Use |
  |---|---|
  | `os.tmpdir()`, a `'/tmp/...'` path | `makeTempDir(prefix)` / `removeTempDir(dir)`: `scripts/lib/safe-node.mjs` (scripts, e2e, Node tests), `apps/desktop/src/safe.ts` (desktop) |
  | `new RegExp(` built from a value | `escapeRegExp()` around every interpolated part: `@nb/i18n` (web, measure), `@nb/sheets` (sheets, stitch, markup), or the two files above |
  | `innerHTML =`, `outerHTML =`, `srcdoc =`, `insertAdjacentHTML`, `dangerouslySetInnerHTML`, `document.write` | DOM nodes (`textContent`, `createElement`) or React elements |
  | `child_process` `exec`/`execSync`, a `shell:` option | `execFile`/`spawn` with an argument array; for pnpm/npx on Windows, `run`/`start` in `scripts/lib/cli.mjs` |
  | `eval()`, `new Function()` | nothing: never run code built from text (in tests, pass functions through a Playwright handle) |
  | zlib inflate/gunzip without `maxOutputLength`, `DecompressionStream`, pdf-lib's `decodePDFRawStream`, fflate, pako | `inflateBounded()` / `decodePdfStream()` from `@nb/markup/inflate` |

  A use that is safe for a reason the check cannot see is marked on its line or the line above with
  `// unsafe-ok: <why>`. The reason is required and printed on every run; keep these rare.

## When a test is required

- **Bug fix:** a test that fails before the fix and passes after it. Say in the PR that you saw it fail.
- **New behaviour:** unit tests for the logic; an e2e test for a new command or tool.
- **Refactor:** existing tests must pass unchanged. Changing an assertion to make it pass is not a
  refactor: explain why the old expectation was wrong.
- Expected values are worked out from the input, never pasted from what the code printed.
- Never weaken, skip or delete a failing test to get green. If a test is wrong or flaky, say so in
  the PR and let the maintainer decide. Quarantined e2e tests are listed, with the reason, in
  `e2e/quarantine.md`; nowhere else.

## Needs the maintainer's approval first

Open an issue or ask before starting any of these, and call them out in the PR:

- `.github/` (workflows, templates), repository settings, release and version bumps;
- dependencies or `pnpm-lock.yaml`;
- security-sensitive code: `apps/desktop/src` main process, preload and IPC, the web app's CSP
  (`apps/web/src/security`), sign-in and tokens, PDF signing;
- the saved-file format: what `packages/markup` writes into PDFs, XFDF, FDF or Bluebeam files;
- deleting user data, or changing where it is stored;
- large features, new top-level folders, or rewrites.

Never use `pull_request_target`, or any other trigger that runs fork code with secrets or a write
token, for CI or AI review. Fork PRs run `ci.yml` on plain `pull_request` with read-only
permissions; keep it that way.

## Scope of a PR

One change per PR, small enough to review in one sitting (as a guide, under ~400 changed lines
excluding tests and fixtures). No drive-by refactors, renames or formatting changes. Link the issue.

## Definition of done

- The change does what the issue's acceptance criteria say, and you tried it in the app.
- `pnpm verify:fast` passes locally, plus `pnpm e2e:web` for anything the user can see.
- Tests as above; `pnpm i18n:check` and `pnpm check:client-data` pass.
- The PR template is filled in: linked issue, what you tried by hand, screenshots for UI changes,
  test results.
- CI is green. Claims in a PR (including an agent's "all tests pass") are unverified until CI shows
  them; CI results are the evidence.
