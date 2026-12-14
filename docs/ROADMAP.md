# Roadmap

What is planned next for redcolumn, and how new work is tested. Sizes are rough: **S** (a day or
two), **M** (about a week), **L** (several weeks).

## Next

| Work | Notes | Size |
|---|---|---|
| Spreadsheet links for quantities, more | Done: Sync to Excel (local workbook, Windows desktop app). Next: a local `.xlsx`/CSV through the File System Access API, named cells and a Totals sheet | M |
| Account settings | A settings page for the Microsoft sign-in used by Live Sessions, with the Access section in [SECURITY-HARDENING.md](SECURITY-HARDENING.md) | S |
| Security hardening | Plain account of cloud access, a Content Security Policy, shorter-lived tokens, tighter sharing, and a local folder option in the Electron version: [SECURITY-HARDENING.md](SECURITY-HARDENING.md) | M–L |
| More storage providers | Dropbox and SharePoint, through the same provider interface as `apps/web/src/studio/drive/` | M |
| Customisable toolbars | Show, hide and arrange toolbar groups per profile | M |
| Docking panels | Panels that dock left, right or bottom, float, and group in tabs | L |
| Background jobs | Done: OCR, compare, overlay, Bulk commands, sequences, document processing, page images and Symbol Search run through `apps/web/src/jobs/jobQueue.ts` with progress, time left, a queue and Cancel. Next: Symbol Search matching and the pdf-lib rewrites (flatten, page labels) still run on the main thread, page by page or file by file | M |

## Later

- Detached windows for multi-monitor work (L).
- 3D models, after the #191 viewer: point clouds (LAS/E57) and IDS checks, redline on an issue's
  viewpoint, clash detection, 4D sequencing, and MCP tools for models.

## Not planned

- 3D PDF content (U3D/PRC), CAD and Office plugins, printer drivers and scanner capture: not
  practical in a browser app. 3D models themselves are supported: IFC files open in a 3D viewer
  linked to sheets registered to the same map (#191).

## Testing approach

- Each markup type: a round trip (create, export with `pdf-lib`, import with `importAnnotations`)
  alongside the tests in `packages/markup/src/*.test.ts`.
- Each measurement: value tests in `packages/measure`, including viewports and cutouts.
- Each document operation: a fixture PDF from `scripts/make_test_pdf.py`, the operation, then checks
  through `pdf-core` (page count, boxes, text).
- Redaction: after applying, extract text and render the region to prove nothing remains.
- Signatures: sign, then validate with our code and with an external validator.
- The installable offline app: `apps/web/test/browser/` drives Chromium with Playwright.
  `offline.cjs` and `updates.cjs` run against the production build (`pnpm --filter @nb/web
  preview`); `touch.cjs` against the dev server. Each takes `PDF=<file>`.
