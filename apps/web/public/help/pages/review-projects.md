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

The Projects panel lists the projects and review sessions assigned to your account, with **New project** to start one, unless your server keeps that to server admins. Open a project to see its sections:

- **Documents**: the drawings in the project. **Add PDF…** puts a new one in.
- **Register** (comment register): every comment and markup in the project, which you can filter by document, discipline, status or tick, and export to Excel or PDF.
- **Members**: who is on the project. Project admins invite people and set their role (**Admin**, **Reviewer** or **Viewer**; see the table below). **Invite member** can send an email invitation or **Create invite link**, a single-use link to share. Removing someone also takes them off any check they were named on; the confirmation says which checks that leaves with nobody, so name another checker in the project's process settings.
- **Review sessions**: the sessions in the project.

## What each role may do

A person's role is set for one project, in its **Members** dialog. Whoever creates a project is its first **Admin**.

| What you can do | Admin | Reviewer | Viewer |
|---|---|---|---|
| Read documents, comments, history and the register, and export them | Yes | Yes | Yes |
| Add markups and comments | Yes | Yes | No |
| Change or delete your own comments | Yes | Yes | No |
| Change or delete other people's comments | Yes | No | No |
| Reply, change a status and tick | Yes | Yes | No |
| Close an issue | Only where the Process settings allow it | Only where the Process settings allow it | No |
| Add PDFs and new revisions | Yes | Yes | No |
| Issue an edited copy of a revision as a new revision | Yes | No | No |
| Confirm which sheets of a new revision match the old ones | Yes | No | No |
| Add document revisions to a review session | Yes | No | No |
| Approve or return other people's comments in a check | Only for their own group's comments, or as a named checker | Only as a named checker | Only as a named checker |
| Send comments to another side | Only from a side that sends comments | Only from a side that sends comments | No |
| Change the Process settings | Yes | No | No |
| Invite people, set roles and remove members | Yes | No | No |
| Create a new project (unless the server keeps that to server admins) | Yes | Yes | Yes |

- **Yes** and **No** hold however the **Process** settings are set. **Only …** depends on them, and on which side a person is on.
- **Who can close a comment?** in the Process settings decides who closes issues. A new project has one side, where Admins close issues. **Firm and client (2 sides)** gives closing to the Client side, any Reviewer there included, and **Certified review (3 sides)** gives closing to the Certifier side. Admins on other sides then cannot close, not even issues they raised. A list that names particular people stops everyone else, Admins included.
- The Process settings can name anyone on a side, a Viewer included, as a checker of what that side sends, and can require a check before it is sent.
- A side that only replies, with no route that carries comments, is not stopped from adding markups and raising issues, but those cannot be sent to the other side.
- Where a project has more than one side, no role shows or changes another side's comments before they have been sent over.
- A locked or closed review session takes no new comments, replies or status changes. Uploads and invitations still work.
- A project always keeps at least one Admin.

### Server admins

A **server admin** looks after the server itself, and is not a project role. Server admins are made with the server's `create-admin` command or by the hosting setup. A server admin is listed every project that is not archived. On a project they are not on, a server admin cannot add documents or revisions, issue edited revisions or confirm sheet matches, and must be added to it to open its documents, register or members.

If a project has no active Admin — for example, because its only Admin left or their account was deactivated — a server admin sees this in the **Projects** panel and can click **Assign admin** to choose an active account on the server (including themselves, an existing member, or someone not yet on the project) to become its Admin. Everyone active on the project is notified, and the change is recorded in the project's history. On a single-team project, someone not yet on the project is added to its team; on a project with more than one side, they are not put on any side automatically and still have to be added to a side in **Process** to see documents and comments. Assigning an admin gives a server admin no other access to the project, and as soon as the project has an active Admin, **Assign admin** is no longer available. Members of a project with no Admin are told whom to ask.

Whoever runs the server chooses who may create projects: everyone with an account (the usual choice), or only server admins (`PROJECT_CREATION=admins`). Where only server admins may, others are not offered **New project**, and ask a project's admin to invite them, or a server admin to create the project. A project's admins manage its members either way.

## Review a document

Open a document from the list. Markups you draw are shared at once. Along the top of the document:

- **History** lists what changed, by whom. Choose **Only the selected markup** to follow one markup.
- **Export PDF with markups** saves a copy with every markup on it.
- A message tells you when someone else is **also viewing this document**.

To bring an existing PDF and its markups into a project, use **Import PDF with markups…**.

## See where others are pointing

While someone else has the same revision open, their pointer moves on your drawing as a coloured arrow with their name, and yours moves on theirs. An arrow that stays still fades after a few seconds. Someone looking at another page has no arrow on yours; the list of who is here says which page they are on. A finger on a touch screen shows no arrow.

To switch this off, open **Preferences** (Interface › Display) and clear **Show Other People’s Cursors**, **Show My Cursor to Others**, or both.

## Edit a revision and issue it as a new one

Sometimes a drawing needs a change before it goes out again: a page turned, something redacted or comments flattened into it. Project admins (and server admins) can do this without leaving redcolumn.

1. In the project's **Documents**, choose **Edit as new revision…** beside a revision. redcolumn opens a copy of that revision as a draft. The revision itself is not changed.
2. Change the draft. It is only on your device until you issue it.
3. Choose **Issue as a new revision…**, give it a revision label and say what changed, then **Issue revision**.

The new revision shows which revision it was made from and by whom. Markups you added to the draft are not part of the file unless you flatten them first, and a redaction must be applied before you can issue. A digitally signed drawing can only be issued unchanged. To throw the draft away, choose **Discard draft**.

## When the connection drops

redcolumn keeps the document on your device and carries on. Your changes are kept and sent when the server can be reached; click **Reconnect** to try now. A change that the server could not take, for instance because the markup was deleted meanwhile, goes to **Changes that were not saved**, where you can copy it, make it again or discard it.
