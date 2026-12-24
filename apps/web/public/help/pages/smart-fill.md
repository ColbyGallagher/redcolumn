# Smart Fill

Click inside a room and redcolumn finds its walls and draws the outline for you. Much faster than clicking every corner.

1. [Set the scale](#scale).
2. Choose {{Tools > Measure > Smart Fill}} (or press [[J]]).

   ![Tools, Measure, Smart Fill](img/pick-dynamicFill.png)
3. On the toolbar, choose what to make in **Fill as**: **Area**, **Perimeter**, **Volume**, **Polygon**, **Space** or **Polylength**.

   ![Fill as on the toolbar](img/smart-fill-toolbar.png)
4. Click inside each room.

   ![Two rooms filled with one click each](img/smart-fill-result.png)

## Rooms with door openings

By default Smart Fill only closes lines that stop just short of each other. To fill a room whose door opening is left open, set **Close gaps up to** on the toolbar:

- A number (for example `20`) is **screen pixels** at the zoom you're working at.
- A length with a unit (for example `3'6"` or `1 m`) is **real size**, on a page or viewport with a [scale](#scale).

Set it a little wider than the widest door opening. Openings up to that wide are closed across their middle, so the room is measured up to its walls on every side, not cut short. Door swings (the quarter-circle arcs of a door) up to that size are ignored, so they don't take a bite out of the room. Leave the box empty to go back to the default.

> **Note:** A space narrower than the gap size (a corridor or closet narrower than the door you set it for) counts as closed too. Lower the gap size to fill it.

You can still draw a line across an opening instead: lines and other markups count as walls.

## Scanned drawings

Smart Fill also works on scanned drawings (pages that are pictures, with no lines to follow). It reads the page's pixels and finds the walls even when the scan is grey or unevenly lit. Specks of scanner noise, room names and other text, and dot-pattern hatching are ignored, so clicking on a room name still fills the room. **Close gaps up to** works on scans the same way.

Marks smaller than 9 pt each way count as specks. This, the resolution the scan is read at, and how dark a line must be to count as a wall are in {{File > Preferences…}} › **Tools › Smart Fill**: **Speck Size**, **Scan Resolution**, **Largest Scan**, **Ink Contrast** and **Ink Darkness**. A very large sheet is read at a lower resolution than you set, so the picture never has more than 10 million pixels and Smart Fill stays quick.

> **Note:** On a scan, the outline follows the inside edge of the ink, to the nearest pixel at the scan resolution (150 dpi unless changed). Hatching drawn as long lines that touch the walls still divides a room: turn that layer off, or draw the outline with [Area](#measure-area).
