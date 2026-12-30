<p align="center">
  <img src="media/icon.png" alt="boringFTP icon" width="128">
</p>

<h1 align="center">boringFTP</h1>

<p align="center">Deploy your project to FTP, FTPS and SFTP servers, straight from VS Code.</p>

![Remote Host view and File Transfer panel in VS Code](images/screenshot.png)

## What it does

- **Upload and download** files or folders with a right-click, or automatically on save.
- **Browse the server** in the Remote Host view: open, edit, create, rename, move and delete remote files.
- **Compare and sync** local and remote files, choosing what to do with each one.
- **Map folders** to remote paths and **exclude** what should never be uploaded.
- **Warn you** before overwriting a file that someone else changed on the server.
- **Keep passwords safe** in VS Code's Secret Storage, never in the config file.

## Installation

1. Download the `.vsix` file from the [latest release](https://github.com/netpaolo/boringFTP/releases/latest).
2. In VS Code, open the **Extensions** view.
3. Click **…** at the top of the view, choose **Install from VSIX...** and select the file.

To update, install the new `.vsix` the same way. To build it yourself, see `DEVELOPMENT.md`.

## Getting started

1. Open the **Deployment** view in the Activity Bar and click **+**.
2. Enter the server details and click **Test Connection**.
3. In **Mappings**, choose which local folder goes to which remote path.
4. Click **★** to make it the default server.

Now right-click any file or folder and open the **Deployment** menu, or press `Ctrl+Alt+Shift+U` (`Cmd+Alt+Shift+U` on macOS) to upload. To upload on every save, turn on automatic upload from the status bar.

Servers are saved in `.vscode/deployment.json`, which you can also edit by hand. For SFTP, the host can be an alias from `~/.ssh/config`.

## Good to know

- In multi-root workspaces, only the first folder is used.
- Over plain FTP, file dates have no time zone: check the proposed actions before you sync.
- The check for remote changes only runs when uploading up to 10 files.
- Recursive downloads and syncs do not follow symbolic links to folders.
- In `~/.ssh/config`, `ProxyCommand` and `Match` are not supported.

## License

Copyright (C) 2026 Paolo Raccuglia. Released under the GNU General Public License, version 3 or later: see the `LICENSE` file.
