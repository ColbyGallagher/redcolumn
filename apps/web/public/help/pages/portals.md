# Portals: mirror takeoff across typical floors

A **portal** is an area that is the same on several sheets, such as the typical part of a floor plan that repeats on levels 2 to 8. Anything you measure or mark up inside the portal on one of those sheets also appears on the others, and stays in step when you change it. The parts of each sheet outside the portal are traced as usual.

## Define a portal

1. Open the sheet with the typical area and choose **Tools › Takeoff › Define Portal**.
2. Click the corners of the area that is the same on every typical floor. Press **Enter** or click the first corner to close the outline.
3. In **Define Portal**, name it and tick the **linked pages**. The page you outlined it on is always included.
4. Click **Create Portal**.

The portal sits at the same page coordinates on every linked page and is outlined on each of them. Version 1 does not align sheets, so use it on sheets that are registered the same way.

If a linked page has a different scale from the page you outlined it on, the dialog warns you. Mirrored measurements on that page would not match the others.

## What gets mirrored

- A markup or measurement you **draw wholly inside** the portal on any linked page is copied to every other linked page.
- A markup that **crosses the edge** of the portal stays on its own page.
- **Moving, reshaping, deleting** or changing the **style, subject, label, layer, assembly or custom columns** of any copy changes every copy. One **Undo** takes the change back on every page.
- Each copy keeps its own **status, replies, checkmark and flag**, so you can review each floor separately.
- If you **move a copy out of the portal**, or across its edge, that copy stops being linked and moves alone. The other copies stay where they are.
- Pasting a mirrored markup inside the portal makes a new mirrored markup. Pasting all of its copies together makes one new mirrored markup, not one per copy.
- Connectors, grouped markups, signatures and file attachments are not mirrored.
- In a Live Session, a copy on a markup you are not allowed to edit (someone else's) does not follow your changes.

## Quantities

Each copy is a real markup on its page, so it counts once per page. Totals by page and by assembly stay correct, and each copy is saved as an ordinary PDF annotation on its page that other PDF tools can read.

## Break a link

To make one floor different, select the copy and choose **Tools › Takeoff › Break Portal Link**. It becomes an ordinary markup on that page. The other copies stay linked to each other.

## Change or remove a portal

**Tools › Takeoff › Portals…** lists the document's portals. Pick one to rename it, change its linked pages, or **Remove Portal**. A page you link gets a copy of every markup already mirrored. A page you unlink keeps its copies, as ordinary markups. Removing a portal keeps its copies too, as ordinary markups on each page. So does deleting pages until a portal links only one.

Moving pages keeps every copy linked. Rotating all of a portal's pages together turns the portal with them. Rotating only some of them takes those pages out of the portal: their copies stay where the rotation put them, as ordinary markups.

The scale warning appears only in the Define Portal and Portals dialogs. If you change a linked page's scale later, check the portal again in **Portals…**.

Portals and their links are saved in the PDF.

## Not in this version

- Aligning sheets that are offset (two-point align)
- Clipping markups at the portal's edge
- Carrying portals over to slip-sheeted revisions
- Portals across several documents
