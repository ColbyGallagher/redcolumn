# Host on this computer

Hosting turns your computer into the place your team's projects are kept, with no other server to set up. It is offered in the Windows desktop app where your version includes it. If you do not see it, your version does not include it yet.

Choose {{File > Host on This Computer…}}. You can also open it from the Projects panel when no server is chosen, and from **Preferences › Servers**.

## What works today

- Hosting works on this computer only. Letting others on your network connect comes in a later update, so there is no invite link to give them yet.
- This app signs in to your own host by itself once it is set up.
- Only you and other server admins can create projects on your host, unless you turn on **Let other people create projects on this server** in the hosting window. Other people work in the projects they are invited to. A change applies at once; their apps show or hide **New project** the next time they read the project list, for example when they choose **Refresh** in the Projects panel or restart the app.
- **Backups are not set up.** If this computer is lost or its disk fails, what is hosted on it is lost.
- The computer has to be on, and redcolumn has to be running. Closing its windows keeps hosting; quitting redcolumn stops it.

## Setting it up

1. Read what hosting does. It needs a download and 5 GB of free space. It cannot be set up in a folder that OneDrive or Dropbox keeps in step, or on a network drive, because that damages the database.
2. Agree to Microsoft's terms for the three Microsoft Visual C++ runtime files that come with the download.
3. Enter a name for this computer, your name, your email and a password. You will use the email and password to sign in.
4. Wait while the database program is downloaded and set up. You can close the message meanwhile, but keep redcolumn open.

**Cancel setup** stops it. Finished steps are kept, so setting up again is quicker.

## After setting up

When the app has signed in to your host, the last screen offers **Create a project**. Once other computers can reach your host it also offers **Invite people**. Invitations are made for a project, so create one first.

The app reloads to reach your host for the first time. If something is not saved yet, save it and choose again.

If the app could not sign in, the window says why. **Sign this app in** tries again. If your account asks for a second code, **Sign in** takes you to where you enter it. If **Preferences › Servers** already has another workspace at this computer's address, remove that one first.

## The notification area

While it hosts, redcolumn has an icon in the notification area, next to the clock. Its menu has **Open redcolumn**, a line saying how many people are connected, **Invite people…** (once other computers can reach your host), **Stop hosting** and **Quit**. Closing the last window leaves redcolumn there. If hosting fails, the icon says so and offers **Try again**.

## Sleep, sign-in and quitting

**Start hosting when I sign in to Windows** is off unless you turn it on. redcolumn then starts in the notification area with no window. It is offered in the installed app. Windows, or Task Manager's list of startup apps, can switch it off.

**Keep this computer awake while hosting** is on unless you turn it off. It stops the computer going to sleep by itself while it hosts. Closing a laptop's lid may still put it to sleep.

Quitting redcolumn while it hosts asks first and says how many other people are connected. Questions about unsaved changes come first. Shutting Windows down or signing out stops hosting without asking.

## Updates

An update never installs while redcolumn keeps hosting. It installs when you quit, which asks first, or when you choose to restart and update. Restarting to update asks first and says how many other people are connected. Hosting stops before the installer starts, and starts again when redcolumn opens after the update. If the update installed because you quit, choose **Start hosting** again, unless hosting starts when you sign in.

## Privacy

Everything hosted stays on your computer. Whoever can use your Windows account can read it, and so can whoever runs the computer. Nothing is sent to the redcolumn project.

## If something goes wrong

The window says what happened. **Try again** starts over from where it stopped, and **Open logs** opens the folder of log files, which someone helping you may ask for.

## Seeing what it is doing

While this computer is hosting, the status bar at the foot of the window says **Hosting**, with the number of other people connected. It also says when hosting is starting, has stopped unexpectedly or has failed. Click it, or choose {{File > Host on This Computer…}} again, to open the hosting window. The window says whether the computer is hosting and how many other people are connected. You are not counted. On a very narrow window there is no room for the note in the status bar.

**Stop hosting** asks first, and says how many other people are connected. They can keep working on documents they have opened; their changes stay on their computers and sync when you start again. **Start hosting** starts it again. After you quit and reopen redcolumn, hosting stays stopped until you start it, unless it starts when you sign in. The app signs in to it again when it starts.
