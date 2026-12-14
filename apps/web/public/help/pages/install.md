# Install the app and work offline

redcolumn is a desktop app for Windows, macOS and Linux. Installed, it:

- opens from its own icon, in its own window
- opens PDFs straight from your file manager, and saves back to the same file
- works with no internet connection
- keeps your documents and markups on your computer

## Install on Windows

1. Click **Install app** at the top right of the screen, or choose {{Help > Install App…}}.
2. Click **Download for Windows**.
3. Open **redcolumn-Setup.exe** from your Downloads folder and follow the steps.

Windows may warn that the publisher is unknown, because the installer is not signed. Choose **More info**, then **Run anyway**.

## Install on a Mac

1. Click **Install app** at the top right of the screen, or choose {{Help > Install App…}}.
2. Click **Apple Silicon** for a Mac with an M-series chip, or **Intel** for an older Mac. Apple menu › **About This Mac** shows which you have.
3. Open the downloaded **.dmg** and drag **redcolumn** into **Applications**.

The app is not signed, so macOS blocks it the first time you open it:

- On macOS 14 (Sonoma) or earlier, right-click (or Control-click) **redcolumn** in **Applications**, choose **Open**, then choose **Open** again in the warning.
- On macOS 15 (Sequoia) or later, right-click → **Open** no longer gets past the warning. Open the app once and choose **Done**, then go to **System Settings** › **Privacy & Security** and choose **Open Anyway**.

You only need to do this once.

## Install on Linux

1. Choose {{Help > Install App…}}, then **All releases**.
2. Download **redcolumn-x86_64.AppImage** (64-bit Intel and AMD processors).
3. Make it runnable: right-click the file, choose **Properties** › **Permissions** and tick **Allow executing file as program**, or run `chmod +x redcolumn-x86_64.AppImage`.
4. Double-click it to start redcolumn.

The AppImage needs FUSE 2. On Ubuntu 24.04 and later, install it with `sudo apt install libfuse2t64`. Nothing is installed, so deleting the file removes the app.

Once it has started from Applications, the Mac app also adds **Combine Files in redcolumn**, **Convert Files in redcolumn** and **Open in redcolumn** to Finder's **Quick Actions** (see [Stapler](#stapler)).

The **Install app** button is not shown once you are using the desktop app.

## Working offline

- Every PDF you open is kept on your device and works offline.
- When there is no network, the status bar shows **Offline**.
- Live Sessions, Projects and cloud storage wait until you are back online.
- OCR needs a one-time download before it works offline. See [Preferences](#preferences) › **Advanced** › **Offline**.

## Updates

redcolumn checks for a newer version each time it starts, or when you choose {{Help > Check for Updates}}. On Windows and on a Mac it downloads the update in the background (the button at the top shows **Downloading update** and how far it has got), checks that the download is complete and unchanged, and installs it when you close redcolumn. Click **Restart to update** to install it now; save your documents first.

On a Mac the update replaces the app where it is, so redcolumn must be in a folder you can change, such as **Applications**. If it cannot update itself there (it was opened from the .dmg or from Downloads, or the download failed), the button says **Update to** and the version instead: click it to open the download page, then drag the new version into Applications and replace the old one.

**What a Mac update trusts.** The Mac app is not signed with an Apple Developer ID, so macOS cannot vouch for an update. redcolumn checks instead that:

- the update comes from this project's release page on GitHub (`github.com/ColbyGallagher/redcolumn/releases`) over https, and from no other address: a redirect to any host other than GitHub's own download servers is refused;
- the version is newer than the one you have (an older release is never installed), and is the version of the release it was downloaded from;
- the downloaded disk image matches the SHA-512 checksum in that release's update file.

The checksum comes from the same release as the disk image, so it proves the download is complete and unchanged on the way, not who made it: anyone who can publish a release on that GitHub project can publish an update. That is the same trust as downloading the app from the release page yourself. If you need more, your IT department can turn automatic updates off with the `disableAutoUpdate` policy ([Deploy to an organisation](#deploy)) and install releases it has checked.

On Linux, download the new AppImage and delete the old one. Your documents and markups are kept.
