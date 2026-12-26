# Review projects (redcolumn server)

If your organisation runs its own redcolumn server, you can review drawings together on it. Everyone sees the same documents, and markups, comments and statuses update live for everyone who has the document open. To set up a server, see the self-hosting guide in the project's `docs/self-host` folder, or ask your IT team.

> **Note:** This page is for people who use a server. For shared OneDrive or folder projects, see [Projects](#projects).

## Sign in

1. Open the **Projects** panel on the panel rail.
2. Click **Sign in** (**Sign in in browser** in the desktop app). Finish signing in in the browser window that opens. redcolumn waits and carries on when you are done. For a workspace hosted on someone's computer, no browser opens: the desktop app asks for your email and password itself, then for a code if your account has two-factor authentication.

## Find your projects

The Projects panel lists the projects and review sessions assigned to your account, with **New project** to start one, unless your server keeps that to server admins. Open a project to see its sections:

- **Documents**: the drawings in the project. **Add PDF…** puts a new one in.
- **Register** (comment register): every comment and markup in the project, which you can filter by document, discipline, status or tick, and export to Excel or PDF.
- **Members**: who is on the project. Project admins invite people and set their role (**Admin**, **Reviewer** or **Viewer**; see the table below). **Invite member** can send an email invitation or **Create invite link**, a single-use link to share.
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
| Close an issue | Yes | Only if the Process settings name them | No |
| Add PDFs and new revisions | Yes | Yes | No |
| Issue an edited copy of a revision as a new revision | Yes | No | No |
| Confirm which sheets of a new revision match the old ones | Yes | No | No |
| Add document revisions to a review session | Yes | No | No |
| Approve or return other people's comments in a check | Yes | Only if the Process settings name them as a checker | No |
| Send comments to another side | Yes | Yes | No |
| Change the Process settings | Yes | No | No |
| Invite people, set roles and remove members | Yes | No | No |
| Create a new project (unless the server keeps that to server admins) | Yes | Yes | Yes |

- The table is what a project allows to start with. Its **Process** settings can change what a reviewer may do: they can name reviewers to close issues or to check comments, require a check before comments are sent, and put a person on a side that only replies and does not start comments.
- Where a project has more than one side, no role shows or changes another side's comments before they have been sent over.
- A locked or closed review session takes no changes from anybody.
- A project always keeps at least one Admin.

### Server admins

A **server admin** looks after the server itself, and is not a project role. An account becomes a server admin when it is made with the server's `create-admin` command or from an invitation for an admin account. A server admin is listed every project that is not archived, but to open its documents, register or members they have to be added to the project like anybody else.

Whoever runs the server chooses who may create projects: everyone with an account (the usual choice), or only server admins (`PROJECT_CREATION=admins`). Where only server admins may, others are not offered **New project**, and ask a server admin to create the project or to have them invited to one. A project's admins manage its members either way.

## Review a document

Open a document from the list. Markups you draw are shared at once. Along the top of the document:

- **History** lists what changed, by whom. Choose **Only the selected markup** to follow one markup.
- **Export PDF with markups** saves a copy with every markup on it.
- A message tells you when someone else is **also viewing this document**.

To bring an existing PDF and its markups into a project, use **Import PDF with markups…**.

## When the connection drops

redcolumn keeps the document on your device and carries on. Your changes are kept and sent when the server can be reached; click **Reconnect** to try now. A change that the server could not take, for instance because the markup was deleted meanwhile, goes to **Changes that were not saved**, where you can copy it, make it again or discard it.
