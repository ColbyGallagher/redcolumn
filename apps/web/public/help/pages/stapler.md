# Stapler (convert or combine many files)

The Stapler turns files into PDFs, or joins them, and opens the results. It takes PDFs, pictures (PNG, JPEG, GIF, BMP, WebP), TIFF scans and DWG or DXF drawings.

1. Choose {{File > Stapler…}}.

   ![The Stapler window](img/stapler.png)
2. Click **Add File…** and pick the files. Each file you add becomes a job in the list, named after the file.
3. To change what a job makes, select it. Click **Output Folder…** (desktop app) to pick where its PDF is saved, or leave it on the **Source folder** (next to the original). Without a choice the PDF opens in a tab (**Open in tab**).
4. Click **Delete File** to take a job or a file out of the queue.
5. Click **Staple**.

Each PDF opens in its own tab. The original files are not changed.

Click **Combine Wizard…** to add several files at once (the window is titled Stapler Wizard). It works like [Combine PDFs](#combine): add files or a folder, sort them, and choose **One Output File** or **One Output File Per Document**. Click **OK** and its jobs join the queue.

To send jobs to the queue from the Combine window, click **Stapler Queue…** instead of **Create File**.

## From Windows Explorer

In the Windows desktop app, right-click files in File Explorer for two commands, **Combine Files in redcolumn** and **Convert Files in redcolumn**. They work on PDFs, pictures and DWG or DXF drawings. You can select any number of files. redcolumn collects them and opens one Combine window (for Combine) or the Stapler queue (for Convert).

## From the Mac Finder

The Mac app adds the same two commands to Finder as Quick Actions, plus **Open in redcolumn** for PDFs and TIFF scans. Select files in Finder, Control-click (or right-click) them and choose **Quick Actions**, then the command. If a command is not listed there, choose **Customize…** at the bottom of the Quick Actions menu and turn it on; in a list or column view the commands may be under **Services** instead.

redcolumn adds the Quick Actions the first time it starts once it has been moved off the disk image (not while it runs from the .dmg), and names them in the language you use it in. To remove them, delete the three redcolumn workflows from the Services folder in your Library (in Finder, hold Option and choose **Go** › **Library**, then open **Services**). redcolumn adds them again the next time it starts.

> **Tip:** Convert, with one output file per document, makes a PDF from every file in a folder without opening each one.
