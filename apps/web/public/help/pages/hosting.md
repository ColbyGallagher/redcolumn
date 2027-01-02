# Host on this computer

Hosting turns your computer into the place your team's projects are kept, with no other server to set up. It is offered in the Windows desktop app where your version includes it. If you do not see it, your version does not include it yet.

Choose {{File > Host on This Computer…}}. You can also open it from the Collaborate panel and from **Preferences › Servers**. The button in the panel reads **Start hosting on this computer** until hosting runs, then **Hosting on this computer**, with a green dot.

## What works today

- Only this computer can use your host until you let others on your network connect. See below.
- This app signs in to your own host by itself once it is set up.
- Only you and other server admins can create projects on your host, unless you turn on **Let other people create projects on this server** in the hosting window. Other people work in the projects they are invited to. A change applies at once; their apps show or hide **New project** the next time they read the project list, for example when they choose **Refresh** in the Projects panel or restart the app.
- Backups go to a folder you choose. Until one is set up, what is hosted is lost if this computer is lost or its disk fails. See [Backups and restoring](#backups).
- The computer has to be on, and redcolumn has to be running. Closing its windows keeps hosting; quitting redcolumn stops it.

## Setting it up

1. Read what hosting does. It needs a download and 5 GB of free space. It cannot be set up in a folder that OneDrive or Dropbox keeps in step, or on a network drive, because that damages the database.
2. Agree to Microsoft's terms for the three Microsoft Visual C++ runtime files that come with the download.
3. Enter a name for this computer, your name, your email and a password. You will use the email and password to sign in.
4. Wait while the database program is downloaded and set up. The window lists the steps and ticks each one off; the last is signing you in. You can close the message meanwhile, but keep redcolumn open.

**Cancel setup** stops it. Finished steps are kept, so setting up again is quicker.

## Letting others on your network connect

The last step of setup, after backups, is **Let others connect**. Choose **Allow on this network** and answer Yes when Windows asks for permission, or choose **Only this computer for now** to keep hosting on this computer only. The same button is in the hosting window later. A start is not shown as finished while this is still to do: it stays as one more step in the list.

While hosting runs and other computers cannot connect, or redcolumn cannot tell whether they can, a **Needs your attention** notice shows at the top of the hosting window and in the Collaborate panel, and the button there carries a mark. The notice lists what else is waiting for you too, such as backups that are not set up. After **Only this computer for now**, the hosting window keeps one line saying so; the notice comes back when you make an invitation, which needs the network.

Allowing adds one rule to Windows Firewall, named `redcolumn host`. It lets other computers connect to redcolumn's server on its port, on private and company (domain) networks only. It also removes any rule that blocks that one program. Adding it needs an administrator.

- **Public network.** redcolumn never opens your computer to a network that Windows treats as public, and never changes that setting. If the network is your own or your office's, open Windows Settings › Network & internet, choose the connection and set its network profile to **Private**. Do not do this on a network you do not trust.
- **Not an administrator, or your organisation forbids it.** Choose **Copy details for IT** and send what it copies to whoever looks after your computers. It names the program, the port, the network profiles, where the database program is downloaded from and the policy settings that matter.
- **After an update or a change of port**, the rule may no longer match. The hosting window says so and offers **Allow on this network** again.

**Stop letting others connect** in the hosting window goes back to this computer only. Hosting starts again, so anyone connected is disconnected; you are asked first and told how many. The Windows Firewall rule stays, which does no harm while nothing listens on the network, and letting others in again needs no permission. To delete the rule, open **Windows Defender Firewall with Advanced Security**, choose **Inbound Rules**, select `redcolumn host` and choose **Delete**. Windows asks for an administrator.

Until another computer has connected, the hosting window says that it is waiting for the first person. Other computers must be on the same network as yours, or connected to it by VPN. Security software other than Windows Firewall may also need to allow redcolumn. redcolumn does not notice a rule that blocks every program, or a range of ports. Where your organisation restricts PowerShell (Constrained Language Mode), redcolumn cannot read the firewall, and only this computer can use what it hosts.

## After setting up

Setup goes on to backups: a folder and a recovery key. **Later** leaves them for afterwards. See [Backups and restoring](#backups). Then it offers to let others on your network connect.

When the app has signed in to your host, the last screen offers **Create a project**. Once you have let others on your network connect, it also offers **Invite people**. Invitations are made for a project, so create one first.

The app reloads to reach your host for the first time. If something is not saved yet, save it and choose again.

If the app could not sign in, the window says why and asks for your account there. If your account asks for a second code, enter it in the same place. **Not now** leaves it for later; **Sign this app in** brings it back. If **Preferences › Servers** already has another workspace at this computer's address, remove that one first.

## Starting it again

**Start hosting** shows the steps: starting the database, checking your data, updating it where this version needs that, starting the server and signing you in. If this app is not signed in to your host, **Your account on this computer** asks for your email and password first. Where hosting starts by itself, the window asks when you next open it.

## Forgotten passwords and new accounts

Only the hosting computer can do this. Whoever uses this Windows account can already read everything hosted here, so it may also reset passwords.

- **Forgot your password?** in the hosting window, or on the sign-in screen for your own host, lists the accounts on this computer. Choose one and type a new password twice. That signs the account out on every computer. Two-factor sign-in stays on, and its code is still asked for. An account that has been turned off, or that signs in through another provider, cannot be reset.
- **Create a new account** makes a server admin. It does not become a member of existing projects by itself.
- **Accounts…**, in the hosting window while it hosts, lists the accounts. **Reset password…** sets a temporary password that you can tell a colleague who forgot theirs.

For any other server, ask the person who hosts or runs it.

## The notification area

While it hosts, redcolumn has an icon in the notification area, next to the clock. Its menu has **Open redcolumn**, a line saying how many people are connected, **Invite people…** (once you have let others connect), **Stop hosting** and **Quit**. Closing the last window leaves redcolumn there. If hosting fails, the icon says so and offers **Try again**.

## Sleep, sign-in and quitting

**Start hosting when I sign in to Windows** is off unless you turn it on. redcolumn then starts in the notification area with no window. It is offered in the installed app. Windows, or Task Manager's list of startup apps, can switch it off.

**Keep this computer awake while hosting** is on unless you turn it off. It stops the computer going to sleep by itself while it hosts. Closing a laptop's lid may still put it to sleep.

Quitting redcolumn while it hosts asks first and says how many other people are connected. Questions about unsaved changes come first. Shutting Windows down or signing out stops hosting without asking.

## Updates

An update never installs while redcolumn keeps hosting. It installs when you quit, which asks first, or when you choose to restart and update. Restarting to update asks first and says how many other people are connected. Hosting stops before the installer starts, and starts again when redcolumn opens after the update. If the update installed because you quit, choose **Start hosting** again, unless hosting starts when you sign in.

## Stop hosting on this computer

**Stop hosting on this computer…** in the hosting window takes hosting off this computer. It is not the same as **Stop hosting**, which only stops it until you start it again. You choose what happens to what is hosted:

- **Keep the data.** Hosting is turned off and redcolumn no longer starts it, also not at sign-in. The data stays on this computer. To host it again, choose **Host that data again** on the first screen. Only this computer can use it then, until you let others connect again, and you sign in once more.
- **Delete everything.** The hosted projects and files, anything set aside by a restore and the database program are deleted. It cannot be got back. You are shown when the last backup was made, or that there is none, and type this computer's name to go ahead.

Backups in the folder you chose are never deleted by either choice.

Other people who are connected are disconnected. What they have not sent yet stays on their computers, and can only be sent if you kept the data and host it again. This app's own entry for the server is removed from **Preferences › Servers**, with the copies kept for working offline, as when you sign out.

If something cannot be deleted because another program has it open, the hosting window says what is left. Close that program, or restart the computer, and choose **Try again**. Opening redcolumn again also finishes it.

**The Windows Firewall rule** stays, because deleting it needs an administrator. To delete it, open **Windows Defender Firewall with Advanced Security**, choose **Inbound Rules**, select `redcolumn host` and choose **Delete**.

**Uninstalling redcolumn** does not delete hosted projects. It stops redcolumn starting at sign-in and, if there are projects, says which folder they are in.

If you put off confirming your recovery key, its only copy is on this computer. redcolumn says so before deleting it, and offers to show it first: without the key the backups can never be opened. The same applies when you delete a workspace that was set aside. If removing fails, hosting that was running is started again.

## Privacy

Everything hosted stays on your computer. Whoever can use your Windows account can read it, and so can whoever runs the computer. Nothing is sent to the redcolumn project.

## If something goes wrong

The window says what happened. **Try again** starts over from where it stopped, and **Open logs** opens the folder of log files, which someone helping you may ask for.

## Seeing what it is doing

While this computer is hosting, the status bar at the foot of the window says **Hosting**, with the number of other people connected. It also says when hosting is starting, has stopped unexpectedly or has failed. Click it, or choose {{File > Host on This Computer…}} again, to open the hosting window. The window says whether the computer is hosting and how many other people are connected. You are not counted. On a very narrow window there is no room for the note in the status bar.

**Stop hosting** asks first, and says how many other people are connected. They can keep working on documents they have opened; their changes stay on their computers and sync when you start again. **Start hosting** starts it again. After you quit and reopen redcolumn, hosting stays stopped until you start it, unless it starts when you sign in. The app signs in to it again when it starts.
