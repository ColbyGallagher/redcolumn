# Privacy policy

_Last updated: 10 December 2026_

redcolumn is a free, open-source PDF markup and takeoff app that runs in your web browser. This
policy explains what happens to your documents and information when you use it. It applies to the
app published from this repository (for example at `colbygallagher.github.io/redcolumn`). If
someone else runs their own copy, their policy applies to it.

## The short version

- **Your PDFs stay on your device.** Opening, marking up, measuring and saving documents happens
  entirely in your browser. The redcolumn project never receives your documents or markups.
- **There is no redcolumn server, no account and no tracking.** The app has no analytics,
  advertising, cookies of its own or error reporting.
- **The local assistant stays on your computer.** The desktop app can let an AI client you already
  run read the open drawing. That is off until you turn it on, and the redcolumn project never
  sees it.
- **Live Sessions and Projects use storage you choose.** Your own OneDrive or a SharePoint
  library (documents go to Microsoft under your account, not to us), Dropbox for Projects
  (documents go to Dropbox under your account), a shared folder, or a relay your team runs itself.
  The redcolumn project runs no relay.

## What stays on your device

The app keeps these in your browser's storage, on your device only:

- documents you open or save to the library, with their markups, measurements and revisions;
- your settings, profiles, tool sets, signatures and stamps, and the sheet-link marks you teach the app;
- your Digital IDs: each locked by its own password, or, for one on a smart card or USB token,
  only its certificate and which card it is on (the key stays on the card, and its PIN is never
  stored);
- a list of Live Sessions and Projects you have started or joined, which library files came from
  a Project, and check-ins and notes waiting to be sent;
- a search index: the text of documents you have searched (their pages' words, properties,
  comments and form field values), so later searches skip pages that cannot match. In the desktop
  app it also holds, for search by meaning, numbers describing what each passage of a page is
  about, worked out on your computer by a model that is part of the app (nothing is sent anywhere
  to do this). With "Encrypt local data" on in the desktop app the index is kept in memory only,
  and dropped when you close the app;
- the app itself and its OCR language data, so it works offline.

Clearing your browser's site data for redcolumn deletes all of it. Nobody else can see it,
including us.

## Loading the app

The app is served by GitHub Pages (and preview copies by Vercel). Like any website host, they
receive standard request information when your browser loads the app, such as your IP address,
browser type and the pages requested, and handle it under their own privacy policies
([GitHub](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement),
[Vercel](https://vercel.com/legal/privacy-policy)). We do not receive or use this information.

## Checking for updates (desktop app)

In the desktop app, Help › Check for Updates, and the installed app a few seconds after launch, ask
GitHub for the newest release of this project (`api.github.com/repos/ColbyGallagher/redcolumn/releases/latest`,
or that release's update file). GitHub receives your IP address and the request's standard headers, and
handles them under its privacy policy. Nothing from your documents is sent. The installed Windows and Mac
apps download a newer version from that GitHub release (on a Mac, the DMG named in `latest-mac.yml` or
`latest-arm64-mac.yml`); elsewhere nothing is downloaded until you open the release page and choose to.
An organisation can turn all of this off with the managed policy.

## The downloads page

The website's downloads page (`/downloads`) asks GitHub for the newest release, at the same
address, to show its version and file sizes. GitHub receives your IP address and the request's
standard headers. The page keeps the answer in your browser tab for a few minutes and stores
nothing else. It reads which operating system you use to highlight the matching download; that
stays in your browser.

## Live Sessions (OneDrive)

Live Sessions let several people mark up the same PDFs. They are optional and only start when you
sign in to Microsoft.

- **Where the files go:** the session's PDFs, markups, chat and activity record are saved in a
  folder in the host's OneDrive, and shared with the people the host invites. Your browser talks
  to Microsoft directly.
- **Sign-in:** you sign in with Microsoft in a pop-up from them. The app receives permission to
  use your OneDrive, and your name and email, so others in the session
  can see who made each markup. These sign-in details stay in your browser and are never sent to
  us.
- **OneDrive access:** Microsoft offers three levels of access. redcolumn asks for the smallest
  first, and for more only when sharing a folder or opening someone else's needs it. Before
  Microsoft's window opens for more, the app says why in its own dialog, and you can cancel.
  1. **The app's own folder** (`Apps/redcolumn`). This is all most people ever grant. Sessions,
     Projects and settings backup live here.
  2. **Your OneDrive.** Needed to share a session or Project folder by link or by email. This
     permission lets the app read and change any file in your OneDrive. redcolumn uses it only on
     the session or Project folder you are sharing.
  3. **Your OneDrive and files shared with you.** Needed only to join a session or Project in
     someone else's OneDrive. This permission also reaches files other people have shared with
     you. redcolumn uses it only on the folder in the invite you opened.

  Microsoft remembers what you allowed until you withdraw it (Microsoft account → Privacy → Apps
  and services). The app uses the wider access only for the calls that needed it (sharing, or the
  folder you opened), and only in that tab: everything else, and the next visit, starts again from
  the app's own folder. The app only deletes its own check-out lock files and session folders it
  made in `Apps/redcolumn`.
- **How long you stay signed in to Microsoft:** by default only while the tab is open; closing it
  signs you out. Tick **Stay signed in on this device** before signing in to keep the sign-in in
  this browser instead (Microsoft limits it to about a day without use). After 30 minutes with no
  cloud work (no session or Project open), the app forgets the sign-in in that tab. **Sign out**
  forgets it in the app; **Sign out everywhere** also ends your Microsoft session in this browser.
  The sign-in token is only ever sent to Microsoft Graph.
- **Seeing what was allowed and done:** **Preferences › Account › Access** shows who is signed in,
  the access in use and where the sign-in is kept. **Activity** lists what the app created, saved,
  shared and deleted in OneDrive from this browser. That list stays in your
  browser and is never sent anywhere. Before the first sign-in, the app shows a
  short summary of what goes where.
- **Encryption:** new sessions are encrypted end to end unless the host turns it off. The key is
  in the invite link after `#`, which is never sent to Microsoft or us, so Microsoft stores only
  scrambled files. File names and attendee names are still visible to people the folder is shared
  with.
- **What other attendees see:** your name or email, your markups, chat messages, and which page
  you are viewing while you are in the session.
- **Removing it:** delete the session folder in your OneDrive. You can withdraw the app's access
  at any time from your Microsoft account (Privacy → Apps and services).

Microsoft handles these files under its own terms and privacy policies.

## Live Sessions on a relay

A relay (services/relay) is a small server that whoever runs it (your team, not the redcolumn
project) sets up. A session there is always end-to-end encrypted: the key is the part of the
invite link after `#`, which the browser never sends to the relay.

- **What the relay stores:** the session's files as ciphertext (documents, markups, chat, the
  Record), plus file names, attendees' display names (and email, if you gave one), which page each
  attendee is on and when they were last seen, and a hash of a random key your browser keeps for
  that relay (so only your browser can change the files it made).
- **What stays in your browser:** the session key, your relay key and your identity keys.
- **Removing it:** the host's **End session** deletes the session from the relay; the relay's
  operator can also delete its data folder.

## Spreadsheet sync

If you turn on **Sync to Excel** in the Markups list (desktop app on Windows), redcolumn writes that
list (the columns, filter and sort you see: subjects, comments, authors, dates, measurements) to an
Excel workbook you choose on your computer, and rewrites it when markups change. It works locally
only: nothing is uploaded, and nothing goes to us. Stopping the sync does not delete the workbook.
The app keeps the workbook's link on this computer so it can carry on after a restart.

## Projects (OneDrive)

Projects are shared folders of PDFs for a team. They are optional and only start when you sign in
to Microsoft.

- **Where the files go:** a Project is a folder in the owner's OneDrive, under `Apps/redcolumn`.
  It holds the PDFs, every revision of each, who checked each in and when, and the Project
  Record. People who check a file in write to that folder with their own account. Your browser
  talks to Microsoft directly; nothing passes through us.
- **Sign-in and access:** the same Microsoft sign-in and permissions as Live Sessions (see
  above). The owner can see, and change, who the folder is shared with through the app; that list
  comes from OneDrive.
- **What other people on the Project see:** your name or email on the files you add and check
  in, your check-outs, your notes and your activity in the Project Record, and your comments on
  revisions.
- **Deleting:** deleting a file or folder in the app only hides it from the Project. Its files
  stay in the OneDrive folder until the owner deletes them there. Removing the whole Project means
  deleting its folder in OneDrive.
- **Link sharing:** a new Project is shared by link so people can join from an invite link. The
  owner can turn the link off or make it view-only in the Projects panel.

A Project can also be kept in a **SharePoint document library** your organization runs. It uses
the same Microsoft sign-in and permissions; the folder is made in the library folder whose link you
paste, the browser remembers that link (on this device only) to offer it again, and the
organization's SharePoint sharing and retention rules apply.

Microsoft handles these files under its own terms and privacy policy.

## Projects (Dropbox)

Projects can be kept in Dropbox, in the browser version, when the site is set up for it. Nothing
goes to Dropbox until you choose a Dropbox Project and sign in.

- **Where the files go:** a Project is a Dropbox shared folder, `/redcolumn/<name> (redcolumn
  project)` in the owner's Dropbox, holding the same files as a OneDrive Project. Members invited
  by the owner have it added to their own Dropbox. Your browser talks to Dropbox directly; nothing
  passes through us.
- **Sign-in:** you allow redcolumn in Dropbox's own window. The app is allowed to read and change
  files in your Dropbox and their sharing, and to read your name and email (so others on the
  Project see who did what). It uses that only on the Project folders it makes or that you open,
  and on `/redcolumn`.
- **Tokens:** the access token (it lasts four hours) and the refresh token are kept in this tab
  only, so closing the tab signs you out, unless you choose to stay signed in in this browser. They
  are sent only to Dropbox's API servers, never to us or anyone else. **Sign out of Dropbox**
  revokes them at Dropbox and deletes them here. You can also withdraw the app's access in
  Dropbox (Settings › Connected apps).
- **What other people on the Project see:** as for OneDrive Projects, and Dropbox shows them your
  Dropbox name and email as a member of the folder.
- **Removing it:** delete the Project folder in Dropbox.

Dropbox handles these files under its own terms and privacy policy.

## Optional features that contact other services

These only run when you use them:

- **Digital signatures:** if you turn on trusted time stamps or long-term validation, or check
  whether a certificate has been revoked, the desktop app contacts the certificate service named in your settings or in the
  certificate (for example DigiCert). It sends a fingerprint of the signature or certificate, not
  the document.
- **Email invitations** to a Live Session or Project are sent by OneDrive when the
  host shares the folder.
- **Community library:** Tools › Takeoff › Browse Library asks GitHub
  (`raw.githubusercontent.com`) for the list of shared trade packs when you open it, and for a
  pack when you add one. The requests carry no cookies, sign-in or referrer, and nothing from your
  documents or settings; GitHub receives your IP address and the request's standard headers, and
  handles them under its privacy policy. Packs you add are kept on your device like your own.
- **Help → Send Log Files** saves a file of recent app messages to your device. Nothing is sent
  unless you choose to send that file to someone.

## Local assistant (desktop app)

The desktop app can let GitHub Copilot, Claude, Codex, or Cursor read the open drawing, run commands,
and edit markups. Deletes and document changes wait for Allow in redcolumn. This is off until you
turn it on under File › Preferences › MCP.

- It runs only inside the desktop app on that computer. The listener accepts connections from
  this computer only. The redcolumn project does not receive the drawing, the questions, or the
  replies.
- The client you use sends what you ask to its own vendor, the same as any other local tool you
  connect to it. That includes what the tools return: the markup list, and, when the assistant asks
  to see or read a page, a picture of that page or part of it and its text, or a picture of stitched
  sheets joined together.
- **AI Compare Documents** (Document menu) gives the connected client the text of two open documents, but
  only when you press Compare in that panel or click Allow on the client's request. The panel shows the result, marked as the client's judgement.
- Turning the assistant off stops the app listening. Quitting the desktop app stops it too.

## Children

redcolumn is a tool for professional drawings and is not directed at children.

## Changes

Changes to this policy are made in this file in the public repository, so its full history is
visible on GitHub. The date at the top shows the latest change.

## Contact

Questions about this policy: open an issue at https://github.com/ColbyGallagher/redcolumn/issues.
