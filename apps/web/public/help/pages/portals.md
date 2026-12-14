# Portals: mirror takeoff across typical floors

A **portal** is an area that is the same on several sheets, such as the typical part of a floor plan that repeats on levels 2 to 8. Anything you measure or mark up inside the portal on one of those sheets also appears on the others, and stays in step when you change it. The parts of each sheet outside the portal are traced as usual.

## Define a portal

1. Open the sheet with the typical area and choose **Tools › Takeoff › Define Portal**.
2. Click the corners of the area that is the same on every typical floor. Press **Enter** or click the first corner to close the outline.
3. In **Define Portal**, name it and tick the **linked pages**. The page you outlined it on is always included. Pages of the other open documents are listed too (see below).
4. Click **Create Portal**.

The portal is outlined on every linked page. At first it sits at the same page coordinates on each of them; align a page whose drawing is plotted elsewhere (below).

## Align sheets that are plotted differently

Typical floors are often plotted a little differently: the drawing shifted on the sheet, or at a slightly different size. Align each such page once, and copies land where the drawing sits on it.

- **Two points:** go to the page and choose {{Tools > Takeoff > Align Portal Page}} (or click **Align…** beside the page in **Portals…**). Click two points on the portal's own page that you can find on both sheets, such as two grid line crossings far apart. The app then shows the page you are aligning: click the same two points, in the same order. The page's portal outline and its copies move, turn or scale to match.
- **Automatically:** in **Portals…**, click **Auto-align** beside the page. The app compares the page's drawing with the portal's page and works out the shift and size, as **Slip Sheet** does when it lines markups up.
- **Reset** puts a page back to the portal page's coordinates.

Each page keeps its own alignment. A copy on a page plotted at another size is drawn at that size, so it measures the same with that page's scale. Line widths and text sizes stay the same on every copy.

If a linked page has a different scale from the page you outlined it on, the dialog warns you. Mirrored measurements on that page would not match the others.

## What gets mirrored

- A markup or measurement you **draw wholly inside** the portal on any linked page is copied to every other linked page.
- A line, polyline, pen stroke, length, area, volume, space or count that **crosses the edge** is copied **cut at the edge**: each copy holds only the part inside the portal, and measures that part (an area's copy measures the area inside, a count's copy counts the items inside). The markup you drew is not cut. A path or area that leaves and comes back in gives a copy for each part inside.
- Boxes, text, arcs, curved sides and other markups that cross the edge stay on their own page.
- **Moving, reshaping, deleting** or changing the **style, subject, label, layer, assembly or custom columns** of any copy changes every copy. One **Undo** takes the change back on every page.
- Each copy keeps its own **status, replies, checkmark and flag**, so you can review each floor separately.
- If you **move a copy out of the portal** (or a box across its edge), that copy stops being linked and moves alone. The other copies stay where they are. Moving a line, area or count across the edge keeps it linked: the other copies are cut again.
- A **cut copy** follows the markup it was cut from. Reshape a cut copy by hand and it stops being linked; a comment or style change on it still reaches the others.
- Pasting a mirrored markup inside the portal makes a new mirrored markup. Pasting all of its copies together makes one new mirrored markup, not one per copy.
- Connectors, grouped markups, signatures and file attachments are not mirrored.
- In a Live Session, a copy on a markup you are not allowed to edit (someone else's) does not follow your changes.

## Quantities

Each copy is a real markup on its page, so it counts once per page. Totals by page and by assembly stay correct, and each copy is saved as an ordinary PDF annotation on its page that other PDF tools can read.

## Break a link

To make one floor different, select the copy and choose **Tools › Takeoff › Break Portal Link**. It becomes an ordinary markup on that page. The other copies stay linked to each other.

## Change or remove a portal

**Tools › Takeoff › Portals…** lists the document's portals. Pick one to rename it, change its linked pages, or **Remove Portal**. A page you link gets a copy of every markup already mirrored. A page you unlink keeps its copies, as ordinary markups. Removing a portal keeps its copies too, as ordinary markups on each page. So does deleting pages until a portal links only one.

Moving pages keeps every copy linked, and each page keeps its alignment. Rotating all of a portal's pages together turns the portal with them. Rotating only some of them takes those pages out of the portal: their copies stay where the rotation put them, as ordinary markups.

The scale warning appears only in the Define Portal and Portals dialogs. If you change a linked page's scale later, check the portal again in **Portals…**.

## New revisions (Slip Sheet)

When **Slip Sheet** replaces a linked page with a newer revision, the portal stays and links the new sheet. If the drawing moved or changed size on the new sheet, the page is aligned again and its copies move with it, even when **Move markups to line up with the new sheets** is off (other markups then stay where they were).

## Portals across documents

Typical floors are often separate files (Level 2, Level 3...). Open them all, then define the portal in one of them: **Define Portal** lists the pages of each other open document, and a portal can link pages in several. Markups drawn inside it in any of those documents are mirrored to the others, cut at the edge the same way. Undo in one document undoes there and in the others.

Each document saves the portal with its own linked pages and the names of the others, so they open linked again. Changes reach another document only while it is open: open the documents together when you edit the portal's markups. Align a page in another document with **Auto-align** in its **Portals…** (two-point alignment works in the document the portal was outlined in). **Remove Portal** removes it from the other open documents too.

Portals, their alignment and their links are saved in the PDF.
