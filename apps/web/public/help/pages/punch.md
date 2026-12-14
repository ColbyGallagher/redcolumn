# Punch lists and RFIs

Walk the job with the drawings, drop a numbered item wherever something needs fixing, give it a trade and photos, and track it from **Open** to **Closed**. Then send each trade its list as a PDF with a picture of the drawing around each item.

## Place punch items

1. Choose {{Tools > Punch > Punch Item}} (or press [[Alt+Shift+I]]), or {{Tools > Punch > Punch Callout}} for an item with a leader and a text box.
2. Drag a box (or click) on the drawing where the problem is.
3. Type what needs doing in the window that opens and click **OK**.

Each item is numbered on from the last one in the document (**P-001**, **P-002**, ...) and starts as **Open**. If the drawing has [Spaces](#spaces), its **Location** is filled in with the Space it is in.

The first time a punch tool is used, the document gets the punch columns and statuses. To add them yourself, choose {{Tools > Punch > Add Punch Columns & Statuses}}:

- **Location**, **Trade** (a dropdown of trades), **Assigned To** and **Due** (a date) columns;
- the statuses **Open**, **In Progress**, **Ready for Review** and **Closed**.

Columns and statuses are matched by name, in any case: a column the document already has called **Location**, **Trade**, **Assigned To** (or **Assignee**) or **Due** (or **Due Date**) is used as it is, whatever its type, instead of adding another.

Fill in the columns in the [Properties panel](#properties) under **Custom Columns**, or in the [Markups list](#markups-list). Add photos as in [Capture](#capture-photos).

## RFIs

{{Tools > Punch > RFI}} places a blue flag numbered **RFI-001**, **RFI-002**, ... Type the question in its comment. RFIs use the same statuses and columns as punch items.

## Change the status quickly

Select one or more items and:

- press [[Alt+BracketRight]] for the **Next Status** (Open, then In Progress, Ready for Review, Closed), or [[Alt+BracketLeft]] for the **Previous Status** ({{Tools > Punch > Next Status}} and {{Tools > Punch > Previous Status}});
- or right-click › **Set Status**, or pick it in the Properties panel.

## Show open items by trade

Choose {{Tools > Punch > Show Open Punch Items…}}, pick a trade (or **All trades**) and click **Show**. The Markups list shows only the punch items that are not Closed, for that trade. Click **Clear** on the list to show everything again.

## Punch Report

1. Choose {{Tools > Punch > Punch Report…}}.
2. Choose the **Items**: punch items, RFIs or both, only open ones, and one trade or all.
3. Choose **PDF** (a card per item: number, status, trade, who it is assigned to, when it is due, location, page and comment, with a **snapshot** of the drawing around it and its **photos**; the snapshot shows 8 times the item's size, at least 360 pt wide, set by **Snapshot Zoom** and **Smallest Snapshot** in {{File > Preferences…}} › **Import/Export › Reports**) or **CSV** (a row per item, for Excel).
4. Click **Export**.

> **Tip:** Punch items are ordinary markups (subject *Punch Item* or *RFI*, with custom columns and statuses), so Bluebeam Revu shows them in its Markups list too.
