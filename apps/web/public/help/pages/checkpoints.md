# Checkpoints

redcolumn saves checkpoints of each open document's markups as you work, whether the changes come from you or from the [chat](#glean-chat). Restore one to bring back the markups as they were at that moment.

Open them with {{Document > Checkpoints…}}, or with the **Checkpoints** tab at the top of the chat.

## When a checkpoint is taken

- When a document is opened.
- After a big change: deleting three or more markups at once, or changing 20 or more at once, such as an import, a paste or Apply to All.
- After ten changed markups.
- When you stop, with changes that are not in a checkpoint yet: when you switch to another window, hide redcolumn, or close the document.
- At the end of every chat answer that changed markups.
- When you click **Take Checkpoint**.

A checkpoint with the same markups as the one before it is not saved again.

## The list

The newest checkpoint is at the top. Each one shows:

- who made the changes (**Your edits**, **Assistant**, **Opened**, or **Before a restore**) and when;
- what was happening, such as the last action or the chat message;
- how many markups it has;
- what restoring it would do now, such as **+2 back**, **−20 removed** and **3 changed**.

## Restore

Click **Restore**. The document's markups become the checkpoint's markups. Before restoring, redcolumn takes a checkpoint of the markups as they are now. You can also take back a restore with {{Edit > Undo}}.

## What checkpoints keep

Checkpoints keep markups only, in this browser profile on this computer. They are not added to the PDF. Changes to the pages themselves are kept as [Revisions](#revisions) under {{Document > Revisions…}}. Each document keeps its newest 60 checkpoints, up to 25 MB. Older ones are deleted first.

All these numbers can be changed in {{File > Preferences…}} under **Interface › Chat › Checkpoints**: **Checkpoint after Changes**, **Bulk Change**, **Big Delete**, **Checkpoints Kept per Document** and **Checkpoint Space per Document**.
