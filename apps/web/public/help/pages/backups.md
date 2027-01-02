# Backups and restoring

A backup is a copy of everything hosted on your computer, so that you can get it back if the computer is lost or breaks. This is for [hosting on this computer](#hosting).

## Set up backups

Setup offers this once hosting is running. You can choose **Later**, and then **Set up backups…** in the hosting window.

1. **Choose folder…**: a drive you can unplug, or a folder on the network. redcolumn warns you when the folder is on the same drive as your projects, or cannot be reached.
2. redcolumn shows your recovery key. **Copy** it, or **Save as a text file…** somewhere away from the backups. The saved file can be printed.
3. Type the last group of the key, then **Confirm**.

**Keep the recovery key safe.** You need it to restore on another computer. Nobody can recover it for you, and without it the backups cannot be opened. redcolumn shows it only until you have confirmed it. If it is lost, choose **Change folder…**, pick the folder again and choose **Make a new recovery key**. If you never confirmed the earlier key and backups were made with it, redcolumn says first that they could never be opened, and asks you to tick that you understand.

redcolumn then makes a backup every day while it is hosting.

## The backups window

In the hosting window, choose **Backups…**. It shows where backups go, when the last one was made and when the next one is due.

- **Back up now** makes one at once.
- **Check backups** reads every backup and says which can be restored. A bad one can be removed after you have made a good one.
- **Change folder…** keeps backups somewhere else.

## When something needs your attention

The hosting window warns you until a folder and key are set up, and when no backup has been made for more than 2 days. The backups window lists what is wrong, each with what to do.

- **The folder could not be reached, or is full.** Plug in the drive, reconnect or free some space, then **Back up now**.
- **Some files are left out.** **See which files** names the project and document of each. After a restore they would not open. Put the file back, or close the program that is using it, and back up again. If it cannot be had back, **Go on without these files**.
- **Backups appeared or went by themselves.** **See which backups**, then **This is as it should be** if it is. Two computers must not use the same folder.
- **An update is waiting for a backup.** redcolumn backs up before it updates your data, and changes nothing until the backup has worked. With no backup folder, the start waits at that step: **Choose a backup folder…**, and it carries on by itself; **Not now** leaves hosting stopped. If the folder cannot be used, the window says why and takes you to the screen that puts it right; then **Try again**.

## Restore from a backup

Choose **Restore from a backup…** in the backups window. On a new computer, choose **Restore from a backup** on the first hosting screen, after agreeing to Microsoft's terms.

1. **Choose folder…**: the one that holds your backups.
2. Type the recovery key, then **Find backups**.
3. Choose a date, then **Continue**.
4. Read what will happen, tick **No other computer is still hosting this workspace**, then **Restore**.

A restore means that:

- hosting stops, and stays stopped until you start it;
- everyone has to sign in again, and unused invitations have to be sent again;
- what was done after the backup was made is not in it;
- people and passwords are as they were then, so check who can still sign in;
- what was hosted on this computer is kept, and can be put back.

**Two computers must not host the same workspace.** Stop hosting on the old computer before you restore, and do not start it there again.

**Cancel the restore** works until the restored copy is being put in place. You can close the window: redcolumn tells you how it went when you open it again.

If a restore was left half way, the backups window offers **Finish the restore**. Nothing is deleted.

## Workspaces set aside

**Workspaces set aside…** lists what restores replaced, with its date and size. **Put back…** hosts it again and sets the current one aside. **Delete…** removes it for good, after asking.
