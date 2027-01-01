# Live Sessions

> **Note:** Where the desktop app offers hosting on this computer, this is the older way of sharing and will be removed. It is shown only if you already have a session, and no new one can be started. See [Host on this computer](#hosting).

A **Live Session** lets several people mark up the same drawings at the same time, from anywhere. Everyone sees each other's markups appear as they are made, can chat, and can send markup alerts. Every action is kept in the session's **Record**.

> **Note:** Live Sessions are **experimental** and may change.

## How it works

- The **host** starts the session in **their own** OneDrive. The documents and markups live in a folder there. There is no redcolumn server.
- **Attendees** join from an invite link or email, and sign in with their Microsoft account.
- In the desktop app, the session can instead live in a **shared folder on your computer**: a OneDrive, SharePoint or Teams folder synced to your PC, a Dropbox folder, or a network drive. Nobody signs in. Everyone who can open the folder joins by choosing it. See [Host a session](#sessions-host).
- The host decides who can view, who can comment, and who can edit everyone's markups.

![The Sessions panel](img/sessions-panel.png)

## Open the Sessions panel

Click **Sessions** on the panel rail. **My Sessions** lists sessions you have hosted or joined. **Active** shows current ones; **All** includes ended and removed ones.

## In a session

Once you are in a session, the panel shows:

| Part | What it is for |
|---|---|
| **Documents** | The session's PDFs. Click one to open it. Session tabs show a **Live** badge. |
| **Attendees** | Who is in the session and who is online now. |
| **Chat** | Type in **Message everyone** and click **Send**. |
| **Record** | Everything that happened: who joined, markups added and changed, statuses, messages. **Report** makes a PDF Session Report; **CSV** downloads the Record. **All comments** (in the **⋮** menu) lists every comment and reply across the session's documents in one table. |
| **Leave session** | Leaves and closes its documents. You can rejoin later. |

## Markup alerts

Right-click a markup › **Send Markup Alert…** and type a message. Everyone in the session is shown that markup with your message.

## Offline

If your connection drops, keep working. The panel says **Offline**, and your markups sync when the connection returns.

## Next

- [Host a session](#sessions-host)
- [Join a session](#sessions-join)

> **Note:** OneDrive sessions and Projects are switched off unless the site sets `VITE_ENABLE_ONEDRIVE_SHARING=true` (see `docs/CLOUD-SETUP.md`). Without it, use a shared folder on your computer in the desktop app.
