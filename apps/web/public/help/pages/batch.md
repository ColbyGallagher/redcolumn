# Bulk: run a task on many files

The **Bulk** menu does the same job to many PDFs in one go: flatten a whole issue, OCR a folder of scans, stamp every sheet, and so on.

![The Bulk menu](img/menu-batch.png)

## How every batch command works

1. Open the files once, so they are in [File Access](#file-access).
2. Choose the command from the {{Bulk}} menu.

   ![The Bulk Flatten window](img/batch-flatten.png)
3. Set the command's options (they are the same as for one file).
4. Under **Files**, tick the files to work on. **Choose…** ticks **All files**, **None**, the files of a [Set](#sets), or a File Access group.
5. Leave **Keep each file as it was as a revision** ticked, so you can go back. See [Revisions](#revisions).
6. Click **Run on *n* files**.

A list shows each file with ✓ (done) or ✗ (failed, with the reason). You can switch the **Command** at the top of the window without closing it.

## The batch commands

| Command | Does to each file | Same as, for one file |
|---|---|---|
| **Combine PDFs…** | Joins them into one PDF. | [Combine](#combine) |
| **Slip Sheet…** | Slips new revisions into sets. | [Slip sheet](#slip-sheet) |
| **Auto-Link Sheets…** | Links sheet references across the files. | [Bulk Auto-Link](#batch-link) |
| **Compare Documents… / Overlay Pages…** | Compares two sets. | [Compare](#compare), [Overlay](#overlay) |
| **Flatten… / Unflatten…** | Burns in (or brings back) markups. | [Flatten](#flatten) |
| **OCR…** | Makes scanned pages searchable. | [OCR](#ocr) |
| **Reduce File Size… / Repair…** | Shrinks or repairs. | [Reduce and repair](#reduce-repair) |
| **Colour Processing…** | Turns drawings grey or black. | [Colour processing](#colour) |
| **Headers & Footers… / Remove Headers & Footers…** | Adds or removes headers, footers, page and Bates numbers (numbered on across the files). | [Headers and footers](#header-footer) |
| **Apply Stamp…** | Places a stamp on each file. | [Stamp](#tool-stamp) |
| **Crop Pages… / Page Setup…** | Crops or resizes every page. | [Crop](#page-crop), [Page setup](#page-setup) |
| **Split…** | Splits each file; all parts come in one ZIP. | [Split](#page-split) |
| **Page Labels (AutoMark)…** | Writes sheet numbers into each file. | [Bulk Page Labels](#batch-page-labels) |
| **Sign & Seal…** | Signs each file with a Digital ID. | [Bulk Sign](#batch-sign) |
| **Markup Summary… / Print…** | One report, or one print run, for all. | [Bulk Summary and Print](#batch-summary-print) |
| **Download Copies…** | Downloads each file with its markups (several in one ZIP). | [Save a copy](#save) |
| **Run Script…** | Runs a markup script on each file's markups. | [Scripts](#scripts) |

To run several of these one after another, and save the list to run again, use {{Bulk > Sequences…}}: see [Bulk Sequences](#sequences).

## Long jobs

OCR, Compare and Overlay, the Bulk commands, sequences, Flatten and the other Document processing commands run as **jobs**. You can keep working while they run, except during a sequence: its window stays open over the drawing until it ends or you click **Cancel**.

- The jobs bar, at the bottom left, shows each job: what it is doing, how many of how many are done, and about how long is left.
- Long jobs run **one at a time**. A job started while another runs shows **Waiting…** and starts when the one before it ends.
- **Cancel** on a job stops it. A job still waiting is removed and does nothing. A running bulk job or sequence stops at the next file and keeps the files it already finished. **Cancel all** stops every job.

> **Tip:** Progress shows at the bottom of the screen while a job runs.
