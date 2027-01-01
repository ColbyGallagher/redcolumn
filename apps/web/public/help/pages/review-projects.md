# Review projects (redcolumn server)

If your organisation runs its own redcolumn server, or someone on your network shares a workspace from their computer, you can review drawings together in a **project**. Everyone on the project sees the same drawings, and markups, comments and statuses update live while the drawing is open.

> **Note:** This page is for server-based review projects. For shared OneDrive or folder projects, see [Projects](#projects).

## What a project is and the ways to run one

A project holds a set of PDF drawings (with their revisions), the people reviewing them, a live **Register** of every comment and issue, and optional **Review sessions** for assigning sets of drawings to specific reviewers.

In the project's **Process** tab, a project admin chooses how the project is reviewed:

- **Everyone sees everything** *(default for new projects)*: everyone on the project sees every comment, reply and status as soon as it is made, with no checking or releasing. Every Admin and Reviewer can change, move, delete, close and reopen any comment; Viewers are read-only. Admins can lock down closing or changing other people's comments in **Process**.
- **Firm and client (2 sides)**: separates the **Client** side and the **Firm** side. Drafts stay on their own side until released across a route.
- **Certified review (3 sides)**: a **Client**, an independent **Certifier** in the middle, and a **Delivery Partner**, with checking before comments leave a side.

You can switch between these options in **Process** at any time, as long as no side being removed already has work on it and no route being removed has already been used to send items (once a side has comments, markups or releases on it, that side and any used route cannot be removed). Existing drafts keep who could see them when they were made; new settings apply going forward.

## Set up a project step by step

### Sign in

Every sign-in says which server it is for (with its address in the desktop app), so check it before you type a password.

1. Open the **Projects** panel on the panel rail.
2. Click **Sign in** (**Sign in in browser** in the desktop app). Finish signing in in the browser window that opens. For a workspace hosted on someone's computer, the desktop app asks for your email and password directly, plus a code if two-factor authentication is on.

### Create a project

1. In the **Projects** panel, click **New project** (unless your server restricts project creation to server admins).
2. Enter a **Project name** (and optional number or description) and click **Create project**. You become the project's first **Admin**.

### Choose how it is reviewed

1. Open the project and select the **Process** tab.
2. New projects start on **Everyone sees everything**. To use separate sides or a check before comments go out, choose **Firm and client (2 sides)** or **Certified review (3 sides)**, assign people to sides, and click **Save changes**.
3. Under **Who can close a comment?** and **Who can change other people's comments?**, adjust who may close or edit others' comments if needed, and optionally turn on **Ticking a comment off closes it**.

### Invite people and choose roles

1. Click **Members** at the top right of the project.
2. Click **Invite member** to send an email invitation or **Create invite link** for a single-use link you can share.
3. Choose their role: **Admin**, **Reviewer**, or **Viewer** (see **What each role may do** below).

Removing someone also takes them off open review sessions and any check they were named on; the confirmation says if that leaves a check with nobody, so you can name another checker in **Process**.

### Add documents

1. On the **Documents** tab, click **Add PDFs…** or drag PDF files from your computer onto the documents area.
2. One file picked for a new document uploads at once. For several files, check the list of document numbers, names and revision labels first — a file that looks like a new revision of an existing document is suggested as one (choose **New document** if it is not).
3. Files that are not PDFs, or listed twice, are skipped and named. **Retry failed** resends only files that did not arrive.

### Create a review session

To ask specific people to review a set of drawings:

1. Either tick the drawings in the **Documents** table and click **Create review session…**, or click **Create review session…** under **Review sessions**.
2. Give the session a **Name**, optional **Note**, and optional **Due date (optional)**, choose the documents (and revisions) and the **Reviewers**, and save.

## Find your projects

Open a project from the **Projects** panel to see its tabs: **Documents**, **Register**, **Process**, and **Help**.

A project comes back to the section you left it on, also after a restart while its tab is still open, and the register keeps its filters and place until the app is closed. A notification about a review session opens **Documents**. If you have changes on the **Process** page that are not saved, leaving it (for another section, including through **How this works**, for another tab or project, or by signing out or closing the app) asks first whether to **Save changes**, **Discard** or **Stay**. Changes with a problem to fix cannot be saved, and it says why. Text typed in the **Register** is saved as you leave it; if it cannot be, or the server has not answered within a few seconds, you are asked first.

A project's tab, and the overview's, stands apart from the drawings' tabs: it is boxed and bold, with a folder (a project) or four tiles (all projects).

### The documents table

Each document is one row, showing its latest revision: the file's name with the document's number under it, the revision, the pages and the comments. Press a column's heading to sort by it, and again to turn the order round.

- **Comments** counts the comments **you** can see on the document, on any revision: how many are open (not closed or void) out of how many there are. Someone on another side can see a different number, because what has not been sent to you is not counted. A dash means it is not known, for example on a copy kept from before.
- A document's name, or **Open**, opens the latest revision. While that one is still being read, the name opens the one before it. **⋯** has the rest: **Export PDF**, **Add revision…**, **Sheets…**, **Open comments…** and **Edit as new revision…**, as your role allows.
- Where a document has earlier revisions, **earlier revisions** under its name lists them, each with **Open** and **Export PDF**.
- **Confirm sheets** on a row means nobody has yet said which sheets a new revision's pages continue.

Tick documents to act on several at once. Shift-click ticks everything between two boxes, and the box in the heading ticks all of them. **Open selected** opens each in a tab. With two ticked, **Open side by side** opens them in the split view, the one higher in the table on the left; a drawing already open is moved there with its tab. **Export PDFs** saves a copy of each with its markups, into a folder you choose where the app or browser can, and otherwise as downloads; one that fails does not stop the others. **Create review session…** starts a review session with the ticked documents already chosen (for admins and reviewers); they stay ticked if you close it without creating one. A session holds up to 200 documents.

### Review a document

Open a drawing from **Documents** (or use the issue number or **Open** in **Register**). In an **Everyone sees everything** project, markups you draw are shared at once. Along the top of the document:

- **History** lists what changed and by whom. Choose **Only the selected markup** to follow one markup.
- **Export PDF with markups** saves a copy with every markup on it.
- A message tells you when someone else is **also viewing this document**.

To bring an existing PDF and its markups into a project, use **Import PDF with markups…**.

### See where others are pointing

While someone else has the same revision open, their pointer moves on your drawing as a coloured arrow with their name, and yours moves on theirs. An arrow that stays still fades after a few seconds. Someone looking at another page has no arrow on yours; the list of who is here says which page they are on. A finger on a touch screen shows no arrow.

To switch this off, open **Preferences** (Interface › Display) and clear **Show Other People’s Cursors**, **Show My Cursor to Others**, or both.

### Edit a revision and issue it as a new one

Sometimes a drawing needs a change before it goes out again: a page turned, something redacted or comments flattened into it. Project admins (and server admins) can do this without leaving redcolumn.

1. In the project's **Documents**, choose **Edit as new revision…** beside a revision. redcolumn opens a copy of that revision as a draft. The original revision is not changed.
2. Change the draft. It stays on your device until you issue it.
3. Choose **Issue as a new revision…**, give it a revision label and say what changed, then click **Issue revision**.

The new revision shows which revision it was made from and by whom. Markups you added to the draft are not part of the file unless you flatten them first, and a redaction must be applied before you can issue. A digitally signed drawing can only be issued unchanged. To throw the draft away, choose **Discard draft**.

### Comment register

The **Register** tab lists every comment and markup you can see across all documents in the project.

- Filter by search text, document, status, discipline, tick state, or **Issues only**, and click **Clear filters** to reset.
- Use the issue number or **Open** to open that drawing at the exact page and markup.
- Click a subject or comment to edit it where it is (**Enter** saves, **Shift+Enter** adds a line, **Esc** cancels), change the status or tick directly, and expand **Replies** to add a reply or to edit or delete your own. When someone other than the author has changed the wording of a comment from your side, **Edited by** shows under it.
- Select rows to set a status or a tick on several items at once.
- Editing follows the same project roles and closing rules as an open drawing: a cell you may not change says why. What you save appears at once to anyone with the drawing open.
- Export with **Export Excel (.xlsx)**, **Export PDF**, or (when filtered to one document) **Export Annotated PDF**.

### Review sessions

A **review session** names a set of documents (at chosen revisions, defaulting to each document's latest ready revision) and the people asked to review them, with an optional note and optional **due date**.

- **Visibility:** A review session does not hide anything. Everyone on the project still sees the same documents and comments they could already see.
- **Who can create and manage them:** Project admins can create, edit, close and reopen any review session. Reviewers can create sessions and edit, close or reopen sessions they created. Viewers can see sessions in the project, but cannot be assigned as reviewers or create sessions.
- **Due dates:** A due date is a plain calendar date shown in your local format. Open sessions show **Due today**, **Due in N days** when upcoming, or **Overdue** once past. A reviewer who has marked their part finished does not see the session as overdue for them, and closed sessions are never overdue. Open sessions you are reviewing and have not finished appear first, soonest due first.
- **Notifications:** Newly added reviewers receive an in-app notification (naming the due date when set) that opens the project at that session. If the due date changes or documents are added/updated on an open session, reviewers are notified.
- **Finishing and closing:** Assigned reviewers can click **Mark my review as finished** (or undo it while the session is open) to show a tick beside their name. Removing someone from the project or changing their role to Viewer takes them off open sessions; closed sessions keep their historical list of reviewers by name.

Below **Review sessions**, **Included revisions** shows which document revisions the project's review includes.

## How a comment moves from raised to closed

### What makes something an issue

A markup starts as just a drawing on the page. It becomes an issue, with its own number, the first time anyone does one of these:

- sets its **Status**,
- **replies** to it, or
- **ticks** it (**Checkmark** / **Checked**).

A few details to keep in mind:

- Markups grouped together share **one** issue.
- In an **Everyone sees everything** project, the issue gets its project number straight away and everyone sees it at once.
- In a project with **more than one side**, an issue shows a temporary `Draft-…` label until it is first released across a route, when it receives its project number.

### How to change a status and close a comment

1. Open the drawing from **Documents**, or use the issue number or **Open** in **Register** to jump straight to that markup. (You can also change a status in the **Register** itself.)
2. Select the markup on the page or in the **Markups** list at the bottom.
3. To add a reply, right-click the markup (on the page or in the **Markups** list) and choose **Reply**.
4. To change its status or close it, do any of the following:
   - Right-click the markup and choose **Set Status**, then pick a status (such as **Actioned**, **Answered**, or **Closed**).
   - Click the **Status** dropdown in that row of the **Markups** list.
   - Choose a status from **Status** in the **Properties** panel on the right.

Every status change records who made it, when, and which revision of the drawing was open in front of them.

**Who may close a comment:** Decided by **Who can close a comment?** in the project's **Process** settings. On a new **Everyone sees everything** project, every **Admin** and **Reviewer** can close and reopen issues; **Viewers** can never close or change statuses. If **Closed** is disabled for you, hover over the status box, in the drawing or the **Register** (or read the note under **Status** in **Properties**), to see who may close and where a project admin can change it. If **Someone who replied to a comment cannot close it** is turned on, replying to a comment prevents you from closing it yourself.

### What the tick does

Each markup has a **Checkmark** box in the **Markups** list (shown as **Checked** in **Properties**, and **Check** in the right-click menu). It is a quick review mark, separate from the status, and **does not close the comment** unless **Ticking a comment off closes it** is turned on in the project's **Process** settings. With it on, ticking an open comment also closes it, in the drawing, in the **Register** and on several rows at once, and one **Undo** in the drawing takes both back. A comment that is already closed stays as it is, and **unticking does not reopen it**. Only someone who may close a comment can tick it then.

### Submit, check, release and answer (projects with more than one side)

When **Process** is set to **Firm and client (2 sides)**, **Certified review (3 sides)**, or a custom multi-side process, drafts stay on your side until they are sent across a route. Open the project's **Register** to move items across a route:

1. Tick the items you want to send using the checkboxes on the left of the register table.
2. **Submit for check** *(author or member of the sending side)*: if the route requires checking, sends selected drafts to the route's checkers.
3. **Approve** or **Return to author** *(named checker on the route, or a group admin)*: approves the item for release, or returns it to the author with an optional **Return note**.
4. **Release…** *(a reviewer or admin on the sending side, once approved if checking is required)*: opens the release preview and sends the selected items to the receiving side.
5. **Answer** *(the receiving side)*: once released, the receiving side sees the comments, adds replies and status changes, and releases their answers back along their return route.

## What each role may do

A person's role is set for one project, in its **Members** dialog. Whoever creates a project is its first **Admin**.

| What you can do | Admin | Reviewer | Viewer |
|---|---|---|---|
| Read documents, comments, history and the register, and export them | Yes | Yes | Yes |
| Add markups and comments | Yes | Yes | No |
| Change or delete your own comments | Yes | Yes | No |
| Change or delete other people's comments | Yes | Only where the Process settings allow it | No |
| Reply, change a status and tick | Yes | Yes | No |
| Close an issue | Only where the Process settings allow it | Only where the Process settings allow it | No |
| Add PDFs and new revisions | Yes | Yes | No |
| Issue an edited copy of a revision as a new revision | Yes | No | No |
| Confirm which sheets of a new revision match the old ones | Yes | No | No |
| Add document revisions to a review session | Yes | No | No |
| Create review sessions | Yes | Yes | No |
| Approve or return other people's comments in a check | Only for their own group's comments, or as a named checker | Only as a named checker | Only as a named checker |
| Send comments to another side | Only from a side that sends comments | Only from a side that sends comments | No |
| Change the Process settings | Yes | No | No |
| Invite people, set roles and remove members | Yes | No | No |
| Create a new project (unless the server keeps that to server admins) | Yes | Yes | Yes |

- **Yes** and **No** hold however the **Process** settings are set. **Only …** depends on them, and on which side a person is on.
- **Who can close a comment?** in the Process settings decides who closes issues. A new project starts with **Everyone sees everything**, where Admins and Reviewers close issues. **Firm and client (2 sides)** gives closing to the Client side, any Reviewer there included, and **Certified review (3 sides)** gives closing to the Certifier side. Admins on other sides then cannot close, not even issues they raised. A list that names particular people stops everyone else, Admins included.
- **Who can change other people's comments?** in a project with one side defaults to **Anyone who can comment** (Admins and Reviewers; original author stays recorded, and **History** keeps who changed or deleted what with the earlier wording). Admins can switch it to **Only project admins** at any time; projects with more than one side always restrict editing others' comments to Admins.
- The Process settings can name anyone on a side, a Viewer included, as a checker of what that side sends, and can require a check before it is sent.
- A side that only replies, with no route that carries comments, is not stopped from adding markups and raising issues, but those cannot be sent to the other side.
- Where a project has more than one side, no role shows or changes another side's comments before they have been sent over.
- A locked or closed review session takes no new comments, replies or status changes. Uploads and invitations still work.
- A project always keeps at least one Admin.

### Server admins

A **server admin** looks after the server itself, and is not a project role. A server admin is listed every project that is not archived. On a project they are not on, a server admin cannot add documents or revisions, issue edited revisions or confirm sheet matches, and must be added to it to open its documents, register or members.

If a project has no active Admin — for example, because its only Admin left or their account was deactivated — a server admin sees this in the **Projects** panel and can click **Assign admin** to choose an active account on the server to become its Admin. Everyone active on the project is notified, and the change is recorded in the project's history. On a single-team project, someone not yet on the project is added to its team; on a project with more than one side, they are not put on any side automatically and still have to be added to a side in **Process** to see documents and comments.

## Notifications

**Notifications** in the header of the projects view and each project shows project-level activity across the projects you belong to:

- **What is notified:** Documents added, new or edited revisions issued, sheet matches confirmed, revisions included in a review, review sessions created, updated, closed, reopened or finished by a reviewer, members joining, leaving, being removed or changing role, and changes to the project's **Process** settings — as well as checking, release and personal assignment notices. Individual markups, comments, replies, status changes and ticks do not create notifications.
- **Grouped uploads:** When someone adds several documents in a short space of time, they are grouped into a single notification (for example, *Alex added 12 documents*) rather than one per file. A notification you have already read is never changed; later uploads start a new one.
- **Opening and reading:** Clicking a notification opens the document, review session, members, process settings or project it refers to and marks it read. Use **Mark read**, **Mark all read** and **Show more** to work through older items. The unread count updates automatically while the app is open, and when you click **Notifications** or **Refresh**.
- **Visibility:** You are never notified of your own actions, and you only see notifications for projects, sides and document sets you currently have access to. Removing someone from a project hides its notifications from them immediately.

## More than one server

The desktop app keeps a list of the servers you use. The **Projects** panel shows each one with its projects, how it stands (signed in, signed out, cannot be reached) and **This computer** on the one you host.

- One server is selected at a time. Opening a project on another selects that server, then opens it. Changes not yet sent stay with their documents. If an upload is still under way, redcolumn asks first, because changing server stops it.
- A server that cannot be reached shows the projects it listed last.
- **Choose a server…**, at the foot of the panel or by **Choose another server** on a sign-in, lists your servers. From it you can also **Join with an invite link…**, **Add a server by address…** where your organisation allows it, and remove a server.

## Join a workspace hosted on someone's computer

This is for the desktop app. You need redcolumn installed and to be on the same network as the computer that hosts the workspace.

1. Open the invite link you were sent, or choose {{File > Join a Shared Workspace…}} and paste the link.
   With a server already chosen, the button is at the foot of the Projects panel. While that server cannot be reached, your other servers and **Disconnect** are there too.
2. Click **Join**. Nothing is sent to the other computer before you do.
3. Check the project you were invited to, then enter your name, email and password. If you already have an account there, sign in to it instead.
4. If redcolumn asks you to reload, save any open documents and click **Reload to finish**. The project then opens.

## Working offline and when the server cannot be reached

### When the connection drops

redcolumn keeps open documents on your device and carries on. Your changes are kept locally and sent when the server can be reached; click **Reconnect** to try now. A change that the server could not take — for instance because the markup was deleted meanwhile — goes to **Changes that were not saved**, where you can copy it, make it again, or discard it.

### When the server cannot be reached

redcolumn says who can help, in the **Projects** panel and above an open document. For a workspace hosted on someone's computer it names the person hosting it and lists the likely causes (the computer is off or not hosting, it has not been allowed on its network, or the two computers are on different networks). For an organisation's server it names the project's admins.

The names are kept with the copy of your projects on this computer, so they are there only while you are signed in. Signing out removes them. If there are none to show, for example because you joined with an earlier version, the message says whom to ask without naming them. The person hosting is named only if they are on one of your projects.

**Reconnect**, **Refresh** and **Try again** show that they are working and then say what happened. When a server still cannot be reached, the line under the button says when it was last tried.
