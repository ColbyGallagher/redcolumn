# Host a session

## Start a session

1. Open the PDFs you want to review.
2. Click **Sessions** on the panel rail, then **+ Start** (or right-click a tab › **Add to Session** › **Start New Session…**).
3. On the **General** tab:

   ![Start a New Session](img/session-start.png)
   - Type a **Session name**, for example *Level 2 coordination*.
   - Choose **Where the session lives**: **A relay your team runs (no sign-in)** and type its **Relay address** (see below), **OneDrive** (sign in with Microsoft when asked), or, in the desktop app, **A shared folder on this computer**. Only the places this copy of redcolumn can use are listed; when there is only one, it is chosen for you.
   - Choose the **Options**: whether attendees who can comment may add documents, may save copies, and may invite others.
   - Optional: set when the session **Closes**.
4. Click **Next**. On the **Documents** tab, tick the PDFs to share.
5. Click **Next**. On the **Attendees** tab, add people by email and choose what each may do (see below).
6. Click **Start session**.

## On a relay

A relay is a small server your team runs (one command, or Docker). Nobody signs in, changes reach everyone at once, and it works in the browser as well as the desktop app. If the connection to the relay drops, redcolumn looks for changes every 10 seconds until it is back (**Relay Check Interval** in {{File > Preferences…}} › **Advanced › Connections**).

1. Someone starts the relay: on a computer with redcolumn's source, `pnpm build` then `pnpm relay`. On a network, give it an https address (browsers only encrypt on https). The administrator's guide is `docs/self-host/relay.md`.
2. In **Relay address**, type the relay's address, such as `https://relay.example:8787`. If you opened redcolumn from the relay itself, it is filled in already, and redcolumn remembers the last one you used.
3. Click **Start session**, then **Copy invitation link** (in the **⋮** menu) and send the link to everyone.

Good to know:

- Anyone with the invite link can join. **Attendees** sets what each person may do once they are in.
- The session is always **end-to-end encrypted**. The key is the part of the link after `#`, which is never sent to the relay. Keep the link: without it nobody can join again.
- The relay sees file names, attendee names and who is on which page, but not the documents, markups, chat or Record.
- Each attendee can change only the files their own browser made, so nobody can overwrite another person's work, and only you can end the session.
- In the desktop app, first add the relay's https address in **Preferences › Servers** and reload.

## In a shared folder on this computer

Use this when your team already shares a folder: a OneDrive, SharePoint or Teams folder synced to everyone's PC, a Dropbox folder, or a folder on a network drive. It needs the desktop app.

1. In **Where the session lives**, choose **A shared folder on this computer**, then click **Choose folder and start**.
2. Pick the shared folder. redcolumn makes a folder for the session inside it, named after the session.
3. Tell attendees where it is. They open it with **Join…** › **Open the session folder on this computer…**.

Good to know:

- Nobody signs in. Anyone who can open the folder can join, so who gets in depends on who the folder is shared with. **Attendees** only sets what each person may do once they are in.
- Changes appear as fast as the sync app copies files. That is usually a few seconds, and can be longer.
- There is no invite link and no end-to-end encryption. **Show session folder** opens the folder in File Explorer or Finder.
- **End session…** moves the session folder to your Recycle Bin. Only the person who started the session, on the computer they started it from, can end it.

## Who can do what

| Level | Can |
|---|---|
| **View documents** | See the documents, markups and chat. |
| **Add comments, edit own** | Add markups, reply and set statuses; change only their own markups. |
| **Add comments, edit anyone's** | Change anyone's markups too. |
| **No access** | Nothing. |

Set a level for **Anyone else with the invite link**, for each person, and for **Groups** of people. To change it later, click **Permissions…** in the panel.

## Invite people

- **Copy invitation link** (in the **⋮** menu) and send it any way you like. This is the only way for a relay session.
- OneDrive sessions: **Share invitations**, type email addresses, and send. OneDrive shares the folder with them and emails them.

## Manage the session

Click **Manage session…** to rename it, add or remove documents, change permissions, or end it.

- **Add documents:** **Add open** (open tabs) or **Add files…**.
- **Update a document to a new revision:** pick the new PDF. Markups stay on their pages.

## End the session

1. Click **End session…**.
2. Choose what to **Save before ending**: each document with the markups of the people you choose, the Record, every markup as CSV. Choose where to **Save to**: this computer, a new folder in your OneDrive, or a [Project](#projects).

The **Session Report** (**⋮** › **Session report**) is a PDF of the session: who attended and when, each document with its markups, and the Record. **Record as CSV** downloads every line of the Record.
3. Type the session's name to confirm, and end it.

The session folder and its files are removed for everyone. If anything fails to save, the session is not ended and nothing is removed.
