# Preferences

Preferences change how redcolumn behaves on this device.

Open them with {{File > Preferences…}} (or press [[Ctrl+K]]). Pick a category on the left; its sections open beneath it. Type in **Find a setting** at the top: only the categories and sections that have it are left (each with a count of matching sections), and the matching words are highlighted. On/off settings are switches.

Click **Save** to keep your changes, or **Cancel** (or ×) to forget them; **Unsaved changes** shows while there are any. **Reset to defaults** puts every setting back as it came (press **Save** to keep that too). **Export** saves your preferences, name and custom words to a file; **Import** reads such a file back, for example on another computer.

Settings marked with a small circle (○) are saved, imported and exported with the rest, but redcolumn does not use them yet.

## General

![Preferences: General › Options](img/prefs-general-options.png)

- **Options** — **User** (the name on every markup you make; also the **Author** box in the {{Edit}} menu), **Tab Truncation** (which part of a long document name its tab cuts short), **Language** (the language of menus and messages: **Match the system**, or a language you choose, such as Deutsch or Français, which are previews; it applies the next time redcolumn starts), **Show Full-Screen Crosshair**, **Show Pickbox Cursor** (a small square, as in CAD, at the pointer in Select mode and when a tool snaps), **Open PDF on Startup** (a Library document that opens in front every time; **Browse…** adds one from disk), **Reopen Files from Last Session on Startup** (refreshing the page in a browser always reopens them), and **Reopen project drawings on startup** (off to begin with: drawings opened from a server project come back in the order of their tabs, with the same one in front, at their newest revision; only for the account that had them open, on the same server; signing out or turning this off forgets them).
- **Document** — **Enable Document Recovery** (changes not yet saved to a document's file stay marked unsaved after you close it or restart, and a notice says so; off, **Don't Save** undoes them), **Page Layout** (how a document is laid out when you first open it: **Auto-Detect** shows drawings larger than tabloid a page at a time and scrolls smaller pages), **Default Size for New PDFs** and **New PDFs Start in Landscape** (what the New PDF window starts on), **Maximum Zoom**, the furthest you can zoom in, and **Optimise Slow Drawings**. When a sheet takes a long time to draw because of how it was exported (hundreds of thousands of separate hatch lines, hatches clipped the slow way, pictures far sharper than the page shows them), redcolumn can draw the document from an optimised copy instead: **Ask when a sheet is slow to draw** offers it, **Always, without asking** just does it, and **Never** leaves every sheet as it is. The sheet you are looking at is optimised first, then the rest in the background, and each sheet is drawn from the copy only after it has been checked to look the same as the original. Printing, exporting, OCR and Compare always use the original, and the file itself never changes.
- **Units** — **Metric** (the default) or **Imperial**, and the default **Length**, **Area** and **Volume** units within it (metric: mm, cm, m or km; mm², cm², m² or km²; mm³, cm³ or m³). Scale and unit lists only offer this system's scales and units; preset scales and pages with no scale show measurements in the default units. Every length shows in the **Length** unit, every area in the **Area** unit and every volume in the **Volume** unit, whatever the page's scale or the file's measurements use (pages in the other unit system keep their own). Switching between metric and imperial converts the grid spacing.
- **Navigation** — what the plain mouse wheel does in single page and in continuous view (**Zoom** or **Scroll**; in single page view, **Scroll** turns the page once you reach its top or bottom), **Reverse Mouse Wheel when Zooming**, **Smooth Mouse Wheel Zoom** (off by default; each wheel notch glides to its new zoom instead of jumping there), **Sensitivity** (how far a wheel notch scrolls and how fast a trackpad zooms), **Zoom to Search Results** (off keeps your current zoom when clicking a search result), **Centre on Search Results** (off only moves the view when a clicked match is out of sight), and under **Zoom Steps** how far each wheel notch, [[Ctrl]]+wheel notch and **+** / **−** press zooms.
- **Grid & Snap** — **Grid Spacing** (on the paper, in millimetres or inches as set by **Units**), **Show Grid** and **Snap to Grid**; **Snap to Content** and **Snap to Markup**, which kinds of points snap (**Lines**, **Curves**, **Mid-Points**, **End-Points**, **Intersections**), the snap **Sensitivity** in screen pixels and the **Snap Colour**. See [Snapping](#snapping).
- **Spelling** — **Enable Spell Check** underlines misspelt words as you type markup text and comments. **Include Upper Case Words** makes [Check Spelling](#spelling) check words in capitals too (off, it skips them: on drawings they are mostly abbreviations). **Active Dictionary** is the English Check Spelling uses (Australian, British or US). **Custom Words** are the words you added: **+** adds one, **×** removes the selected one.

![Preferences: General › Grid & Snap](img/prefs-general-grid-snap.png)

## Interface

- **File Access** — how many documents {{File > Open Recent}} lists, and how far back.
- **Markups List** — **Zoom Fit Markups when selected** (off, clicking a markup in the list only goes to its page), **Wrap Comment Text** (the list's own wrap setting), **Exclude Filtered Markups on Export** (CSV and Markup Summary exports leave out what the list's filters hide; off, they export every markup), what the page does with **Filtered Markups** (show, dim or hide them), and how faint dimmed ones are.
- **Layers** — **Hide Child Layers when Hiding Parent Layers**, **Show Layers On Page Only** (the Layers panel lists only the layers the current page uses), and the **Dial**: **Isolate** shows one layer at a time, **Fade** draws the other markup layers faintly instead (a PDF's own layers can only be hidden).
- **Display** — **Page Colours** (**As printed**, **Dark Mode** or **Dimmer**; see [Dark pages](#display)), **Disable Line Weights**, **Keep View Between Pages**, **Show Rulers**, **Show Spaces** and **Show Hyperlink Areas** (outlines [sheet links](#links)). **Keep the Toolbar on One Row** is off by default, so the toolbar wraps onto a second row when its controls do not fit. Turn it on and the bar stays one row: the controls that do not fit fold into a **⋯ More** button, which opens the whole row over the page, so selecting a markup never moves the page down. The ribbon's tabs also narrow their spacing before a name is cut short.

![Preferences: Interface › Markups List](img/prefs-interface-markups-list.png)

## Tools

![Preferences: Tools › Markup](img/prefs-tools-markup.png)

- **Markup** — **Reuse Tools** (see [Reuse a tool](#reuse)), **Show a short animation when hovering over a tool** (rest the pointer on a markup or Modify tool for a moment to see how it is used), **Auto-size Text Box and Call-out Markups** (fitted to their text after each edit), **Retain Layer Information when copying Markups**, **Always Show Reply Indicators**, **Embed Fonts** (saved documents carry the fonts markup text uses), comment pop-ups (rest the pointer on a markup with a comment: **Show Author and Date in Pop-Ups**, **Pop-Up Opacity**), **Copy Highlighted Text into Markup Comment**, **Default Image Encoding** for placed pictures, **Snapshot Resolution** (of the pictures [Snapshot](#tool-snapshot) copies), **Confirm before Deleting Markups**, **Drag on the Page to Select Markups** (with Select, dragging on an empty part of the page draws a selection box instead of panning), and **Connect Shapes: In-Line Tolerance** (how far apart, in points, shapes may be and still count as one row or column for Connect Shapes; rest the pointer on a setting to see what it does).
- **Sketch** — **Rotation Input** (typed angles from east, or **Relative** to the segment before), **Ellipse Mode** and **Draw to Scale**. See [Draw to Scale](#draw-to-scale).
- **Forms** — the **Highlight Colour** and **Opacity** of fillable fields, and **Enable Single Key Shortcuts**: with the Forms panel open, **T**, **C**, **R**, **D**, **L**, **B** and **S** start drawing a text field, check box, radio button, drop-down, list box, button or signature field.
- **Signature** — **Password Time-out** (minutes a Digital ID stays unlocked after you type its password; 0 asks every time), **Back Up…** and **Restore…** for your Digital IDs and the certificates you trust, the digest **Algorithm** new signatures use, their **Format** (**PAdES**, the European standard that Acrobat and eIDAS validators check, or the older **PKCS #7** for old readers), and **Restrict changes that invalidate digital signatures** (changes that would rewrite a signed document are refused).
- **Eraser** — its size, and **Erase Whole Markups**. See [Eraser](#tool-eraser).
- **Tool Library** — how clicking a saved tool works. See [Use the Tool Library](#tool-library).
- **Smart Fill** — how [Smart Fill](#smart-fill) reads scanned pages: **Speck Size**, **Scan Resolution**, **Largest Scan**, **Ink Contrast** and **Ink Darkness**.

## Sets

How drawing [Sets](#sets) list their sheets.

- **Set Options** — whether a sheet of the same set opens in place of the document in front or in a new tab (and, separately, when that document has unsaved changes), what each row shows, **Show preview of PDF** (a picture of the sheet when you rest the pointer on it), whether **Categories** come from the set's template (**Auto**), are set by hand, or are not used, the **Default Template**, and **Always Prompt for Template Selection** when you make a set.
- **Sorting** — **Sort By**, **Sort Tagged Pages By Sheet Number**, the **Sort Order**, **Stack Multi-Page Documents**, and revisions: sheets with the same sheet number (or, with **Wildcard**, file names matching the **Wildcard Syntax**, e.g. `*_Rev#`) are revisions of one another. **Previous Revisions** are crossed out or hidden, and **Current Revisions** can stack them. When a new revision joins a set, **Copy markups from Previous to Current** copies the earlier sheet's markups to it (recovering flattened ones first, and flattening them after, if asked), and **Stamp previous revisions as 'Superseded'** stamps the earlier sheet.
- **Categories** — each template's categories and the start of the sheet number that puts a sheet in each: **+** and **×** add and remove rows, **New** starts an empty template, **Save As…** copies the template under a new name, and **Save** and **Load…** write a template to a file and read it back.
- **Tags** — the tags you can type on each sheet (in the Sets panel, right-click a sheet or click **#**). Sheet numbers and names are read off the pages unless **AutoMark** is off. Revision numbers, disciplines and sheet types can be tagged automatically from the sheet number.

![Preferences: Sets › Categories](img/prefs-sets-categories.png)

## Import/Export

**Images** — the camera's **Photo Resolution** and **Camera Portrait Orientation** for {{File > Create > From Camera…}} (and **Scanned Colour Images as JPEG**, else they are kept losslessly), the **Video Resolution** of video notes ({{Tools > Video…}}), **Import Image Resolution** for pictures placed on a page, what **Image Drag/Drop Behaviour** does with pictures dropped on a page (attach the photo, place an image markup, or add a page), the colourspace and resolution of pictures made into PDFs, and for {{File > Export > Page Images…}} the starting colourspace and resolution, **TIFF Compression** (CCITT Group 4 is black and white), **Create Multi-Page TIFFs** and the **Page Number** pattern image files are named with (e.g. `Page 001`).

## Advanced

![Preferences: Advanced › Offline](img/prefs-advanced-offline.png)

**Offline**:

- Whether the app is saved for offline use on this device.
- **Storage** — how much space your documents use, and **Keep on This Device**, which asks the browser not to clear your documents when space runs low (the desktop app is already kept).
- **OCR languages** — in the browser, download them now so [OCR](#ocr) works offline. The desktop app includes them all, so there is nothing to download.

## MCP

In the desktop app, **MCP** has the **Enable MCP server** switch and the setup text for each AI client. See [AI assistant (MCP tools)](#mcp) for what the client can do and which AI models suit which jobs.

> **Tip:** Settings for *what the screen shows* (toolbar, panels, tool library, list columns) are kept in [Profiles](#profiles) instead, so you can switch them all at once.
