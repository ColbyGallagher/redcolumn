# Live Sessions

A **Live Session** lets several people mark up the same drawings at the same time, from anywhere. Everyone sees each other's markups appear as they are made, can chat, and can send markup alerts. Every action is kept in the session's **Record**.

## How it works

A session lives in one of three places. The host picks one when starting it:

| Where | Who signs in | How fast others see changes | Works in |
|---|---|---|---|
| **A relay your team runs** | Nobody | At once | The browser and the desktop app |
| **OneDrive** | Everyone, with a Microsoft account | Within a few seconds | Where the site has Microsoft sign-in set up |
| **A shared folder on your computer** | Nobody | As fast as the folder syncs | The desktop app |

- A **relay** is a small server your team runs on its own network or host (see [Host a session](#sessions-host)). Everyone joins with the invite link. Sessions on a relay are always **end-to-end encrypted**: the relay stores only scrambled files.
- In **OneDrive**, the host's own OneDrive keeps the documents and markups. There is no redcolumn server. Attendees join from an invite link or email and sign in with Microsoft.
- In a **shared folder on your computer** (desktop app): a OneDrive, SharePoint or Teams folder synced to your PC, a Dropbox folder, or a network drive. Everyone who can open the folder joins by choosing it. See [Host a session](#sessions-host).
- The host decides who can view, who can comment, and who can edit everyone's markups. People who may only comment can change only their own markups.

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

## Offline and rejoining

If your connection drops, or the relay restarts, keep working. The panel says **Offline**, your markups are kept on this device, and they sync when the connection returns.

Closing redcolumn does not leave the session: the next time you open it, you are back in, with everything that happened meanwhile. **Leave session** stops that.

## When two people change the same markup

Changes to different markups always all arrive. If two people change the **same** markup at the same moment, everyone ends up with one of the two versions (the same one for everyone), and the other change is not kept. A markup one person deleted while another changed it is kept, with the change. To avoid this, let attendees edit only their own markups (the default for **Add comments, edit own**).

## Next

- [Host a session](#sessions-host)
- [Join a session](#sessions-join)

> **Note:** OneDrive sessions need a site with Microsoft sign-in set up (`docs/CLOUD-SETUP.md`); a site can turn them off with `VITE_ENABLE_ONEDRIVE_SHARING=false`. A relay works on any site.
