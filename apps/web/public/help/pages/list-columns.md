# Columns and custom columns

## Show or hide columns

Click **Columns ▾** on the list's toolbar and tick the columns to show.

![The Columns menu](img/list-columns-menu.png)

Built-in columns include ID, Subject, Page, Page Label, Space, Measurement, Length, Area, Volume, Wall Area, Depth, Slope, Plan Length, Plan Area, Slope Factor, Pitch, Slope Angle, Slope %, Assembly, Author, Date, Creation Date, Status, Checkmark, Comments, Lock, Layer, Type, Colour and Capture.

**Reset Column Layout** puts the columns back to how they started.

## Add your own columns

Custom columns let you track anything: trade, cost code, due date, who is responsible.

1. Click **Manage Columns…** (or {{Tools > Markups List > Columns & Statuses…}}).

   ![The Markup Columns & Statuses window](img/columns-dialog.png)
2. Under **Add column**, click the kind of column:

   | Kind | For |
   |---|---|
   | **Text** | a single line of text |
   | **Multiline text** | longer notes |
   | **Dropdown** | picking one value from a list you write |
   | **Number** | numbers, with decimal places |
   | **Date** | a date |
   | **Checkmark** | a tick box |
   | **Calculation** | a value worked out from other columns, e.g. `[Quantity] * [Unit Cost]` (see [Formulas](#formulas)) |

   ![A new column added](img/columns-dialog-add.png)
3. Give it a **Name**, and fill in its settings (dropdown choices, decimal places, a default value).
4. Tick **Required** if every markup must have a value. The list warns you about markups missing one.
5. Click **Save**.

Fill in the new column by clicking its cells in the list, or in the [Properties panel](#properties) under **Custom Columns**.

> **Tip:** Click **+ Punch list columns** to add Location, Trade, Due date, Assigned to and a Done tick, plus punch-list statuses, in one click.

## Link a field to other markups' values

A **Number** column's field can follow other markups instead of being typed. For example, a room's area measurement can have a *Wall Length* column that adds up the wall measurements drawn beside it.

1. Select the markup whose field you want to fill (the room), and open the [Properties panel](#properties).
2. Under **Custom Columns**, click 🔗 beside the field. A bar appears over the drawing.
3. Click the markups to add up on the drawing. Each one you click is highlighted and the bar shows the running total; click one again to take it out. You can move to other pages and pick markups there too. Clicking off markups moves the drawing as usual.
4. Click **Done** (or press Enter). **Cancel** (or Esc) leaves the field as it was.

Each markup gives its measurement. To take another value (its length, area or volume, or one of its own number or calculation columns), or to pick markups from a list instead, click **Choose Values…** in the bar.

The field now shows the total, with 🔗 in front, and changes as soon as a linked markup does. Each value counts as its measurement shows it, at the page scale's precision (a wall that shows 20'-0" counts as 20 ft), or at its column's decimal places. A linked field cannot be typed into: click **Unlink** to keep its value as an ordinary one, or **Edit Link…** to see its markups highlighted on the drawing and add or remove some.

- **Deleting a linked markup** removes it from the link, and the field adds up the markups left. Undo brings both back. If no linked markup is left, the field keeps its last value.
- **A link cannot loop**: a field cannot follow a value that is worked out from the field itself.
- **Saved files** carry the field's value as an ordinary column value, so Bluebeam Revu and other programs show the number. The link is kept in redcolumn's own data in the file. If the value is changed in another program, redcolumn shows the field as **Link broken** when the file is opened again: click **Restore Link** to go back to the linked total, or **Keep Value** to keep the new value and drop the link. A field whose linked markup is missing from the file is shown as broken the same way.

## Use the same columns every time

- **Set as profile default** — new documents start with these columns and statuses.
- **Export XML / Import XML…** — share your columns with colleagues.
