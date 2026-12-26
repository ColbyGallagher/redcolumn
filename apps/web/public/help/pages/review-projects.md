# Review projects (redcolumn server)

If your organisation runs its own redcolumn server, you can review drawings together on it. Everyone sees the same documents, and markups, comments and statuses update live for everyone who has the document open. To set up a server, see the self-hosting guide in the project's `docs/self-host` folder, or ask your IT team.

> **Note:** This page is for people who use a server. For shared OneDrive or folder projects, see [Projects](#projects).

## Sign in

1. Open the **Projects** panel on the panel rail.
2. Click **Sign in** (**Sign in in browser** in the desktop app). Finish signing in in the browser window that opens. redcolumn waits and carries on when you are done. For a workspace hosted on someone's computer, no browser opens: the desktop app asks for your email and password itself, then for a code if your account has two-factor authentication.

## Join a workspace hosted on someone's computer

This is for the desktop app. You need redcolumn installed and to be on the same network as the computer that hosts the workspace.

1. Open the invite link you were sent, or choose {{File > Join a Shared Workspace…}} and paste the link.
   With a server already chosen, the button is at the foot of the Projects panel. While that server cannot be reached, your other servers and **Disconnect** are there too.
2. Click **Join**. Nothing is sent to the other computer before you do.
3. Check the project you were invited to, then enter your name, email and password. If you already have an account there, sign in to it instead.
4. If redcolumn asks you to reload, save any open documents and click **Reload to finish**. The project then opens.

If a link has already been used and you joined with it, sign in when redcolumn asks, on this computer or another.

If redcolumn says it is not the computer the link was made for, it does not connect. Ask the person hosting for a new link.

To invite someone to a workspace hosted on your computer, open the project's **Members** and create an invite link. Send it only to the person it is for.

## When the server cannot be reached

redcolumn says who can help, in the Projects panel and above an open document. For a workspace hosted on someone's computer it names the person hosting it: ask them whether that computer is on, awake and hosting, and that you are on the same network. For an organisation's server it names the project's admins.

The names are kept with the copy of your projects on this computer, so they are there only while you are signed in. Signing out removes them. If there are none to show, for example because you joined with an earlier version, the message says whom to ask without naming them. The person hosting is named only if they are on one of your projects.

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

## When the connection drops

redcolumn keeps the document on your device and carries on. Your changes are kept and sent when the server can be reached; click **Reconnect** to try now. A change that the server could not take, for instance because the markup was deleted meanwhile, goes to **Changes that were not saved**, where you can copy it, make it again or discard it.
