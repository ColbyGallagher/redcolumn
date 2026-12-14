# Projects

A **Project** is a shared folder of PDFs in OneDrive, a SharePoint library or Dropbox. Everyone on the Project opens the files from redcolumn, checks them out to work on them, and checks them back in. Every check-in keeps a revision, and a **Project Record** logs who did what.

> **Note:** Projects are **experimental**. They need an account with the service the Project is kept in (Microsoft for OneDrive and SharePoint, or Dropbox), on a site set up for it. In the desktop app they can also be kept in a folder on your computer that a sync app shares.

![The Projects panel](img/projects-panel.png)

## Make a Project

1. Click **Projects** on the panel rail.
2. Click **+ New** and choose where the Project is kept. Only the places set up for this site are listed:
   - **New project in OneDrive** (just **New project** when it is the only one): in your own OneDrive.
   - **New project in a SharePoint library…**: in a document library your team uses.
   - **New project in Dropbox**: in your Dropbox (in the browser version only).
   - **New project in a folder on this computer…**: in a folder a sync app shares (desktop app).
3. Type a **Project name**, choose whether to encrypt it, and click **Create**. Sign in if asked.
4. Click **Add PDFs…** to add files, or **Add open document**. Make folders to organise them.

Check-out, check-in, revisions and the Project Record work the same wherever the Project is kept.

### In a SharePoint library

After the name, choose the library folder: paste its link from SharePoint (in the library, select the folder and click **Copy link**). Use a work or school Microsoft account that can edit that folder. The next time, **+ New** offers the folders you used before. The Project is shared with people in your organization first, and you invite others by email as usual. You own the Project because you made it, even though the library belongs to the team.

### In Dropbox

The first time, redcolumn asks where to keep the Dropbox sign-in: **This tab only** (signed out when the tab closes) or **This browser** (until you sign out). Dropbox then asks you to allow redcolumn in a window of its own. The Project goes in a folder named `redcolumn` in your Dropbox, shared through Dropbox.

To use Dropbox in the desktop app, open the Project folder in the desktop app as a folder on this computer: Dropbox's own app keeps it in sync. **Sign out of Dropbox** is under **+ New** while you are signed in.

## Invite people

1. Click **Manage project…**.
2. Under **Sharing**, add each person's email (their Microsoft account, or their Dropbox account for a Dropbox Project) and choose **Can view** (open and read) or **Can edit** (open, check out and in, add and change files).
3. Send them the link: click **Copy invite link**.

## Open a Project someone shared

Click their invite link, then **Open Project**. Or click **Open from link…** in the Projects panel and paste the Project link (or the OneDrive, SharePoint or Dropbox link to its folder).

For a Dropbox Project, the owner must invite you by email first: the link opens the Project once Dropbox has let you into the folder.

## Work on a file

Click a file to see what you can do:

| Button | Does |
|---|---|
| **Open** | Opens the file to read. |
| **Check Out** | Reserves the file for you, so nobody else changes it meanwhile. |
| **Check In…** | Sends your changes back, with a comment. A revision is kept. |
| **Undo Check Out** | Gives the file back without your changes. |
| **Release Check Out** | (Owner) frees a file someone else has checked out. |
| **Add Note…** | Adds a note about the file to the Project Record. |
| **Rename… / Delete** | Renames or deletes the file. |

Under revisions, **Open** an earlier version, or **Restore** it.

The panel also shows who else has the file open now, and on which page.

## Working offline

If the Project's storage can't be reached, check-ins are queued. Click **Send now** when you are back online (or **Retry** / **Discard** for one that failed).

## Project Record

**Project Record** lists every check-out, check-in, note and change, with who and when.

## All comments

Click **Comments** to see every comment and reply on the Project's files in one table. The files are read from where the Project is kept, so a big Project takes a moment. See [Comments](#comments).
