# Print, scan or convert into redcolumn

In the desktop app, you can send drawings and documents to redcolumn from other programs: print from them, save into a hot folder, or open Word, Excel and PowerPoint files directly.

## Print to redcolumn (Mac)

The Mac app adds **Print to redcolumn** to the **PDF** menu of every print dialog (bottom left of the dialog). It is added the first time you start the app after moving it to Applications.

The menu item stays after you uninstall redcolumn. To remove it, delete the file **Print to redcolumn** (named like the menu item) in `~/Library/PDF Services`: in Finder, choose **Go › Go to Folder…** and enter that path. Until then, or if you move redcolumn and have not started it again, a printed PDF is still kept and opens in your usual PDF app.

1. In any program (Word, a CAD program, a browser), choose **File › Print**.
2. Click **PDF** at the bottom of the print dialog and choose **Print to redcolumn**.

The PDF opens in redcolumn and is kept in **Documents › redcolumn › Printed**, named after the document.

## The hot folder (Windows, Mac and Linux)

Files saved into the hot folder open in redcolumn on their own, while the app is running.

1. In **Documents**, make a folder named **redcolumn**, and inside it a folder named **Hot Folder**.
2. Start (or restart) redcolumn. It watches the folder from then on.

Each file opens once it has finished being written: redcolumn looks when the folder changes, and opens a file once it has not changed for 2 seconds (**Settle Time** in {{File > Preferences…}} › **Import/Export › Hot Folder**). A hot folder on a network drive that does not report changes needs **Also Look Every** set too. It is then moved into **Hot Folder › Imported** and opened from there, so markups you save go into that copy. Files redcolumn cannot open go to **Hot Folder › Not imported**.

### Print to the hot folder from any Windows program

Windows comes with a PDF printer, **Microsoft Print to PDF**:

1. In any program, choose **File › Print** and pick the printer **Microsoft Print to PDF**.
2. Click **Print**. Windows asks where to save the PDF.
3. Go to **Documents › redcolumn › Hot Folder** and click **Save**.

The PDF opens in redcolumn straight away. Plotter PDF drivers, scanners with **scan to folder**, and anything else that can save a PDF into a folder work the same way.

## Word, Excel and PowerPoint files

The desktop app opens **.docx**, **.xlsx**, **.pptx** (and older **.doc**, **.xls**, **.ppt**, OpenDocument and RTF) files as PDFs, when **LibreOffice** is installed on the computer. LibreOffice is free; redcolumn uses it on your computer to make the PDF, and nothing is uploaded.

- Save or copy the document into the hot folder, or open it from your file manager: right-click it, choose **Open With › Other…** (Mac) or **Open with › Choose another app** (Windows), and pick redcolumn. On a Mac, if redcolumn is greyed out under **Other…**, set **Enable:** to **All Applications**.
- The PDF is saved next to the original, with the same name (numbered if that name is taken). Files over 100 MB are not converted.
- Without LibreOffice, redcolumn says so and offers a link to download it.

DWG and DXF drawings need nothing extra: see [Open a DWG or DXF drawing](#open-drawings).

> **Note:** There are no add-ins for AutoCAD, Revit or Office. Print or save a PDF from those programs instead, as above.
