# End-to-end tests

Playwright tests that drive redcolumn like a person: open a PDF, pick tools, click on the drawing, type in dialogs. Then they check the result: the markup made, its measurement, the page scale, the search hits. Every spec runs twice:

| Project | What runs | How |
|---|---|---|
| `web` | Chromium on the Vite dev server (port 5179) | `pnpm e2e:web` |
| `desktop` | The Electron app, unpackaged, on a `VITE_E2E=1` build in `apps/web/dist-e2e` | `pnpm e2e:desktop` |

`pnpm e2e` runs both. `pnpm verify` runs everything that must pass before a merge: typecheck, unit tests, the release build, a check that the build has no test hook, and both e2e projects.

CI runs the `web` project on every push and pull request (the `e2e-web` job in `.github/workflows/ci.yml`, on Linux, in four shards; a failed shard uploads its report and traces). It is not a required check yet, and the `desktop` project still runs only locally, so run `pnpm verify` yourself before merging. Tests known to fail are listed in [quarantine.md](quarantine.md) with the reason.

The four shards are weighted so that each takes about as long as the others (`PWTEST_SHARD_WEIGHTS` in `ci.yml`). When one falls clearly behind, refresh the weights with `node scripts/e2e-shard-weights.mjs <CI run log>`; the script's header says how. The variable is Playwright's own but undocumented: if an upgrade drops it, the shards go back to equal test counts.

The 3D specs (`specs/model3d*.spec.ts`) run in CI only when a change touches a path in `scripts/touches-3d.mjs`, and on every release. Locally they run with the rest.

## First run

```bash
pnpm install
pnpm --filter @nb/e2e exec playwright install chromium
```

`host-own.spec.ts` sets hosting up for real and is skipped unless `RC_PG_BIN` names the `bin` folder of the PostgreSQL 17 programs (64-bit Windows, desktop project).

## When something fails

`pnpm e2e:report` opens the HTML report. Failed tests include a screenshot and a trace (`playwright show-trace <trace.zip>`): every step, the DOM, the console and the network.

To run one spec or one test:

```bash
pnpm --filter @nb/e2e exec playwright test --project=web measure
pnpm --filter @nb/e2e exec playwright test --project=web -g "calibrate"
pnpm --filter @nb/e2e exec playwright test --project=web --headed --debug scale
```

`E2E_REUSE=1` keeps a dev server you already started on port 5179. `E2E_PORT` picks another port.

## How it works

- **Test hook.** Development and `VITE_E2E` builds set `window.__nb` (`apps/web/src/App.tsx`):
  - `viewer` and `tools` (pane A);
  - `commands()`, the live command table that menus, shortcuts and the palette use;
  - `assistant(method, params)`, the desktop MCP tools (`list_markups`, `get_page`, ...).

  Release builds never have it; `support/check-release.mjs` checks this.
- **Fixtures.** `fixtures/make-fixtures.mjs` draws `plan.pdf` at known positions: a 100 pt bar marked 10'-0", a 200 x 100 pt room, five symbols, and known words. `expected.json` records those positions. It also writes:
  - `plan-rev1.pdf`: a second, slightly different document (compare, overlay, insert and replace pages);
  - `sheets.pdf`: three sheets with a room name and a scale note in the same title-block boxes (page labels and scales from regions);
  - `forms.pdf`: fill-in lines and a check box (Auto-Create Fields);
  - `stitch.pdf`: a road cut onto three rotated sheets along match lines (stitched view; a port of `scripts/make_stitch_test_pdf.py`);
  - `picture.png` (image tool) and `notes.txt` (attachments).

  `road-disciplines.pdf` (and `road-disciplines.json`, where its match line is drawn) comes from the Kestrel Road demo set instead: `python scripts/make_road_disciplines.py e2e/fixtures/road-disciplines.pdf`. It has two roadworks plan sheets and the same two as drainage plans, the second drawn a little out of register (Apply Stitching to Other Sheets).

  The PDFs are committed; after changing the generator, run `pnpm e2e:fixtures` and commit the output.
- **Saving and printing answer themselves.** No dialog waits for a person:
  - `app.saved()` returns every file the app saved (Save As, Extract, Split, exports). On the web a stand-in for the browser's Save As picker keeps them; on the desktop the save dialog is answered with a folder in the test's profile.
  - `app.printed()` returns each print job's page count. Nothing reaches a printer: the web app's print frame is never added, and the desktop's print channels are replaced.
  - `support/files.ts` reads saved PDFs (pdf-lib) and zips back.
- **Microphone and camera are fake.** Chromium and Electron start with fake media devices (`support/media.ts`: a beep and a test pattern, the permission prompt answered), so Tools › Sound and Video record unattended.
- **Ctrl or Cmd.** Press shortcuts and modifier-clicks with `ControlOrMeta`: on a Mac, Ctrl+click is a right-click and Ctrl+A or Ctrl+Home move the cursor, so a Mac user's shortcut is Cmd.
- **Isolation.** Each web test gets a new browser context. Each desktop test gets its own Electron process, profile folder and `APPDATA`, so it never touches your installed app's data. Teardown force-quits the app, so "Save changes?" prompts can't block it.
- **Settings.** Tests start in imperial feet. A spec can change this with `test.use({ settings: { unitSystem: 'metric', ... } })`.
- **Commands wait for a render.** `app.cmd(id)` waits until the app re-renders, so a command's `checked` and `enabled` are current when you read them.
- **Expected values are worked out by hand** from the fixture geometry. Never paste in whatever the app prints. If a value changes, check the arithmetic before you update the test.

## Bluebeam visual check

Do Bluebeam markups look the same in redcolumn as in Bluebeam? Chrome's PDF viewer stands in for Bluebeam, because both draw the appearance saved in the file, while redcolumn draws its own version from the annotation's values.

```bash
pnpm visual:bluebeam
```

It needs Google Chrome installed, as well as Playwright's Chromium, and takes one to two minutes. It runs in the release workflow (`.github/workflows/release.yml`, on a version tag or a manual run) and the installers are only built if it passes. It does **not** run on pull requests: run it yourself after changing how markups are imported or drawn.

`visual/fixture.ts` writes a PDF of Bluebeam-style markups (hatches, revision clouds, measurements, count ticks, images, text and shapes) on four pages turned 0°, 90°, 180° and 270°. It writes the dictionaries and appearance streams by hand and must not use `@nb/markup`, or redcolumn would be compared with itself. Each markup is cropped from both viewers and fails when ink is missing, extra, or much heavier or lighter, or when redcolumn did not import it. The failure names the markup and page, and `e2e/visual-report/index.html` shows every pair side by side (in CI, the `bluebeam-visual-report` artifact).

A difference that is meant to be there goes in `visual/accepted.ts`, for that markup only, with the reason. Don't raise the limits for everything.

What it does not catch: offsets of about 1.5 pt or less, small changes of size or line width, a character or two of wrong text, where a hatch's tiles start (the fixture's page size makes both viewers agree), anything that goes wrong on save or export, the desktop shell, and kinds of markup the fixture doesn't have (stamps, callouts, notes, line styles and others).

To compare a real drawing on your own machine, never committing it or its report:

```bash
BLUEBEAM_VISUAL_PDF=/path/to/drawing.pdf pnpm visual:bluebeam
```

Expect some failures there: overlapping markups and Bluebeam features redcolumn draws differently show up too. Read the report rather than the count.

## Compatibility check

One command for the whole Bluebeam compatibility check: the fixtures and matrix in `packages/markup/test/compat`, plus, for a PDF of your own, a page-by-page report.

```bash
pnpm compat                          # fixtures and matrix only; says the visual part was not run
pnpm compat path/to/drawing.pdf      # or REDCOLUMN_COMPAT_PDF=...
```

The result is one self-contained `report.html`, written to a new folder in the system temp folder (`--out` or `REDCOLUMN_COMPAT_REPORT` picks another, outside the repository). For every page it shows Chrome's PDF viewer, redcolumn and the difference, with figures, and it lists the annotations by type with whether redcolumn imported each. Chrome stands in for Bluebeam, as in the visual check above; redcolumn runs with its default Preferences. It needs Google Chrome, Playwright's Chromium, and Python with `pypdf` and `PyMuPDF` (`REDCOLUMN_PYTHON`). The other variables are those of `packages/markup/test/compat/run.ts`.

Never commit your PDF or the report. `pnpm compat` leaves `docs/compatibility.md` alone; `pnpm --filter @nb/markup compat` regenerates it.

It does not judge how alike the pictures are: read the report. It fails only when a step could not run or a fixture threw.

## Coverage

`coverage.ts` lists every command id. Each entry is one of:

- the spec that tests it;
- `skip` with a reason;
- `todo`.

`specs/coverage.spec.ts` fails when:

- the app has a command that isn't listed;
- the list has a command the app no longer has;
- a covered command doesn't appear in its spec.

It also prints the covered, skip and todo counts. Set `E2E_STRICT_COVERAGE=1` to fail on `todo` too. This will be the default once every command has a test.

`pnpm check:e2e-coverage` (in CI's `test` job, no browser needed) stops the `todo` list growing: every `todo` must be in `coverage-todo.json`, the commands that were `todo` when the check was added. A new command needs a test or a `skip` reason. When a listed command gets its test, delete it from `coverage-todo.json` as well.

To add a test, write it in the spec for its area and change the command's entry from `'todo'` to `{ spec: '<file>' }`.
