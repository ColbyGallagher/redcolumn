# Erase, cut and edit PDF content

These tools change the **drawing itself**, not markups. Use them with care.

All three are in {{Edit > PDF Content}}:

![Edit, PDF Content](img/menu-pdf-content.png)

## Erase Content

Removes part of the drawing (lines, text and pictures) under a box.

1. Choose {{Edit > PDF Content > Erase Content}}.
2. Drag a box over what to remove. Let go and it is gone.

   To remove an irregular area, click its corners instead. Click the first corner again, double-click or press [[Enter]] to finish; [[Esc]] cancels. Only what lies inside the outline is removed, not everything in its bounding box.

   ![Dragging an erase box over a line of notes](img/erase-content.png)

## Bulk Redact

Removes what is inside the same boxes on many pages at once, such as a header, footer or note along the side that repeats on every page.

1. Choose {{Bulk > Bulk Redact…}}, or click **Bulk Redact** on the **Bulk** ribbon tab. It is also in {{Edit > PDF Content}}, the **Document** menu and {{Tools > Redaction}}.
2. The panel looks for text that repeats at the same place near the edges of most pages and adds a box for each: **Header**, **Footer**, **Left side** or **Right side**. Each box shows its text on the current page and how many of the chosen pages have text in it.
3. Remove any box you want to keep with **×**, or add your own with **+ Draw box**. Boxes are outlined on every page, so scroll through to check them. **Find repeated text** looks again (for example after changing the pages).
4. Choose what to **Remove**:
   - **Text only** (the default) leaves lines, shapes and pictures in the boxes as they are.
   - **Everything** also removes lines and shapes wholly inside a box and paints over the parts of pictures inside.
5. Choose **Leave blank**, or **Cover with** a coloured box.
6. Tick **Also delete markups inside the boxes** to delete markups there too.
7. Choose the **Pages**: all, odd, even, or a range such as `2-10, 15`.
8. Click **Redact N pages**.

On pages of another size, each box keeps its distance from the nearest edge, so a footer stays at the bottom.

## Cut Content

Copies an area of the drawing to the clipboard as a picture, then removes it from the page, so you can put it somewhere else (as an [Image](#tool-image)). It works like a Snapshot and Erase Content in one step.

1. Choose {{Edit > PDF Content > Cut Content}}.
2. Drag a box over the area, or click its corners to outline it (click the first corner again, double-click or press [[Enter]] to finish).
3. Paste the piece:
   - **Paste in Place** ([[Ctrl+Shift+V]]) puts it back where it was cut from, on the page you are looking at.
   - **Paste** ([[Ctrl+V]]) puts its top left corner at the pointer, at the size it was cut.

The pasted piece is an ordinary image markup: drag it to move it, drag its handles to resize it, or right-click it and choose **Change Colours…** to recolour it.

If the area cannot be copied, nothing is removed.

### What is removed

- Text, lines, shapes and pictures of the page itself, as described for Erase Content. This includes content hidden under something else.
- Markups are left alone and are not part of the copy.
- Lines crossing the edge are cut at the edge. Filled shapes and embedded drawings that reach outside the area cannot be cut, so the page is clipped to **hide** their part inside it. The same goes for Erase Content.

> **Warning:** Hidden is not removed. The hidden parts stay in the file, another program can recover them, and snapping still catches on their corners. To take private information out, use [Redaction](#tool-redaction).

One [[Ctrl+Z]] puts the removed content back.

## Edit Text

Changes the words of text in the PDF, or adds new text.

1. Choose {{Edit > PDF Content > Edit Text}}.
2. Click on the text to change. It flashes, and a box shows its words.

   ![Editing a line of text](img/edit-text.png)
3. Change the words and click **Replace**.

Click where there is no text to **add** new text to the page (in Helvetica, 10 pt).

> **Note:** If the PDF's own font doesn't have a letter you typed, the text is set in Helvetica instead.

> **Warning:** These change the PDF content for everyone who opens the saved file. Press [[Ctrl+Z]] to undo straight away. For removing private information safely, use [Redaction](#tool-redaction).
