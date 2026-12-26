# Review projects (redcolumn server)

If your organisation runs its own redcolumn server, you can review drawings together on it. Everyone sees the same documents, and markups, comments and statuses update live for everyone who has the document open. To set up a server, see the self-hosting guide in the project's `docs/self-host` folder, or ask your IT team.

> **Note:** This page is for people who use a server. For shared OneDrive or folder projects, see [Projects](#projects).

## Sign in

1. Open the **Projects** panel on the panel rail.
2. Click **Sign in** (**Sign in in browser** in the desktop app). Finish signing in in the browser window that opens. redcolumn waits and carries on when you are done. For a workspace hosted on someone's computer, no browser opens: the desktop app asks for your email and password itself, then for a code if your account has two-factor authentication.

## Join a workspace hosted on someone's computer

This is for the desktop app. You need redcolumn installed and to be on the same network as the computer that hosts the workspace.

1. Open the invite link you were sent, or choose {{File > Join a Shared Workspace…}} and paste the link.
2. Click **Join**. Nothing is sent to the other computer before you do.
3. Check the project you were invited to, then enter your name, email and password. If you already have an account there, sign in to it instead.
4. If redcolumn asks you to reload, save any open documents and click **Reload to finish**. The project then opens.

If a link has already been used and you joined with it, sign in when redcolumn asks, on this computer or another.

If redcolumn says it is not the computer the link was made for, it does not connect. Ask the person hosting for a new link.

To invite someone to a workspace hosted on your computer, open the project's **Members** and create an invite link. Send it only to the person it is for.

## Find your projects

The Projects panel lists the projects and review sessions assigned to your account, with **New project** to start one. Open a project to see its sections:

- **Documents**: the drawings in the project. **Add PDF…** puts a new one in.
- **Register** (comment register): every comment and markup in the project, which you can filter by document, discipline, status or tick, and export to Excel or PDF.
- **Members**: who is on the project. Project admins invite people and set their role (**Admin**, **Reviewer** or **Viewer**). **Invite member** can send an email invitation or **Create invite link**, a single-use link to share.
- **Review sessions**: the sessions in the project.

## Review a document

Open a document from the list. Markups you draw are shared at once. Along the top of the document:

- **History** lists what changed, by whom. Choose **Only the selected markup** to follow one markup.
- **Export PDF with markups** saves a copy with every markup on it.
- A message tells you when someone else is **also viewing this document**.

To bring an existing PDF and its markups into a project, use **Import PDF with markups…**.

## Edit a revision and issue it as a new one

Sometimes a drawing needs a change before it goes out again: a page turned, something redacted or comments flattened into it. Project admins (and server admins) can do this without leaving redcolumn.

1. In the project's **Documents**, choose **Edit as new revision…** beside a revision. redcolumn opens a copy of that revision as a draft. The revision itself is not changed.
2. Change the draft. It is only on your device until you issue it.
3. Choose **Issue as a new revision…**, give it a revision label and say what changed, then **Issue revision**.

The new revision shows which revision it was made from and by whom. Markups you added to the draft are not part of the file unless you flatten them first, and a redaction must be applied before you can issue. A digitally signed drawing can only be issued unchanged. To throw the draft away, choose **Discard draft**.

## When the connection drops

redcolumn keeps the document on your device and carries on. Your changes are kept and sent when the server can be reached; click **Reconnect** to try now. A change that the server could not take, for instance because the markup was deleted meanwhile, goes to **Changes that were not saved**, where you can copy it, make it again or discard it.
