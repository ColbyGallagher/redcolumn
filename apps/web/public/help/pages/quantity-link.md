# Quantity Link

**Quantity Link…** puts takeoff totals into single cells of your own Excel estimate, and keeps them up to date as the markups change. Each link is one cell and one filter: for example, the **Area** of every markup with the subject *5/8 GWB* on pages 1-3, on the layer *Walls*. Everything else in the workbook (your formulas, formatting and other sheets) is left as it is, and formulas that use a linked cell are worked out again.

1. Choose {{Tools > Takeoff > Quantity Link…}}, or **Quantity Link** in the **Output** group of the **Takeoff** tab.
2. Click **Choose Workbook…** and pick your estimate (.xlsx).
3. Click **Add Link…**, then fill in:
   - **Cell or name**: the cell, as `Takeoff!B4` (`'Level 1'!C7` when the sheet name has spaces), or a name defined in the workbook (Excel's {{Formulas > Define Name}}) that refers to one cell.
   - **Total**: Length, Perimeter (of areas), Area, Wall Area, Volume, Count (the items in count measurements), Number of markups, Cost (from assemblies), or one of your number or calculation columns.
   - The filter: **Subject**, **Label**, **Layer**, **Colour**, **Author**, **Status** and **Space** list the values the document has. Pick one or more in a list (hold [[Ctrl]] to pick several); a list with nothing picked matches every markup. **Pages** takes a range such as `1-3, 5, 8-`.
   - **Description** (optional): a note for yourself.

   The window shows the total the cell will get as you change the filter.
4. Click **Save Link**. Add a link for each cell.

The window lists the links with their totals now. **Edit** or **Remove** changes one.

## Keeping the cells up to date

- In the **desktop app**, the cells update by themselves whenever a total changes. While the workbook is open in Excel (Windows or Mac), the values are written into Excel and it saves the workbook; while it is closed, redcolumn writes the file itself, and Excel does not need to be installed. On a Mac, the first time, allow redcolumn to control Microsoft Excel when macOS asks.
- In a **browser that can write to files** (Chrome, Edge), the cells update by themselves too, while the document is open. After a reload, click **Update Now** once to let the browser write to the workbook again.
- In **other browsers**, click **Download Updated Workbook**. It saves a copy of the workbook with the cells filled in; replace your workbook with it.

**Update Quantity Links** ({{Tools > Takeoff > Update Quantity Links}}) writes every link's total now, without opening the window.

Totals are in each page's display units, as the Markups list shows them. A link whose markups are measured in different units (feet on one page, metres on another) is not written: the window says so, and its cell keeps its value.

> **Note:** A cell that holds a formula is never written over: the window says which link points at one. Choose a cell without a formula, and use your own formulas in other cells to work with the total.

> **Links travel with the workbook.** The links are saved in the workbook itself, on a hidden sheet named **_redcolumn_qlinks**, with one row per drawing set. Anyone who opens the same drawings and links the same workbook gets the links back, on any computer. Leave that sheet in place. The drawings are recognised by the PDF's contents, or by its file name when the PDF has changed since; if two drawing sets share a file name, keep their links in different workbooks. While Excel has the workbook open, changed links are written into it there too.

To keep the whole Markups list in a workbook instead, see [Keep the list in a spreadsheet](#sheet-sync).
