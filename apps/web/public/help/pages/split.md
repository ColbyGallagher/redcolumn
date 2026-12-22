# Split the view

Split the drawing area in two to look at two documents (or two parts of the same document) at once.

![Two drawings side by side in a split view](img/split-view.png)

## Split the view

1. Choose {{View > Split Vertical}} (or press [[Ctrl+2]]) for left and right panes.
   Choose {{View > Split Horizontal}} (or press [[Ctrl+H]]) for top and bottom panes.
2. With two or more files open, the active file stays in one pane and the file you used most recently before it goes in the other. With only one file open, it is shown on both sides, and each side scrolls and zooms on its own (turn on **Synchronise Panes When Splitting a Single Document** in {{File > Preferences}} › Document to start them synchronised). Both views are the same document: a markup you add in one pane appears in the other, and Undo and Save work as usual.

Each pane has its own tabs, zoom and page. Click in a pane to make it the active one: menus and tools work on the active pane.

To show a different file in the second pane, click in it and open the file (or right-click a file in the Files panel and choose **Open in Split View**). You can also right-click a tab and choose **Move to Right Pane**.

## Two views of the same document

To look at two pages of one drawing at once (a plan and its details, say) while other files are open, choose {{View > Split Same Document}}. The file in front is shown in both panes.

- Each pane has its own page, zoom and selection: selecting a markup in one pane leaves the other alone.
- Markups are shared: one you draw, move or delete in one pane changes in the other straight away.
- Turn on **Synchronise Document** or **Synchronise Page** (below) to make them scroll together.

## Open the document in a second window

On two screens, choose {{View > New Window for This Document}}. The document in front opens in a window of its own, which you can drag to the other screen and maximise.

- The window has its own page and zoom, so you can keep a sheet's details there while you work on the plan in the main window.
- It is the same document: a markup drawn in either window shows in the other at once, and Undo, Save and the Markups list cover both.
- Keyboard shortcuts work in the window: page keys, zoom keys, [[Delete]], [[Ctrl+Z]] and the tool keys act on the window's view. Choose tools from the main window's toolbar: the last window you clicked or typed in is the one they work on, so click in the main window before pressing keys for it. A panel or dialog that a shortcut opens ([[Ctrl+F]], for example) shows in the main window: click there before typing in it.
- **Synchronise Document** and **Synchronise Page** work between the two windows too.
- If the document in front of the main window changes, the second window follows it.
- Close the window, or choose **New Window for This Document** again, to go back to one view. {{View > Split Vertical}} brings the second view back into the main window beside the first.

> **Note:** If your browser blocks pop-ups, the second view opens beside the first instead. Allow pop-ups for this site to get a separate window.

## Move them together (Sync)

Turn on **Sync** in the status bar so both panes pan, zoom and change page together.

![The Sync button in the status bar](img/split-sync.png)

The {{View}} menu has two kinds of sync:

![View menu split commands](img/view-menu-split.png)

| Command | What it does |
|---|---|
| **Synchronise Document** | Both panes move together, and turn pages together. |
| **Synchronise Page** | Both panes pan and zoom together, but each stays on its own page. |
| **Switch** ([[Ctrl+1]]) | Swaps the two panes. |
| **Balance** ([[Shift+F12]]) | Makes both panes the same size. |
| **Unsplit** | Goes back to one pane. |

> **Tip:** Drag the bar between the panes to make one bigger.

> **Tip:** With a 3D model in one pane and a sheet registered to the map in the other, **Sync** keeps the model looking down on what the sheet shows. See [3D models and sheets on the map](#model-sheets).

> **Note:** To see the differences between two revisions highlighted for you, use [Compare](#compare) or [Overlay](#overlay) instead.
