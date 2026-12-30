<p align="center">
  <img src="media/icon.png" alt="boringFTP icon" width="128">
</p>

<h1 align="center">boringFTP</h1>

<p align="center">Deploy your project to FTP, FTPS and SFTP servers, straight from VS Code.</p>

## What it does

- **Upload and download** files or folders with a right-click, or automatically on save.
- **Browse the server** in the Remote Host view: open, edit, create, rename, move and delete remote files.
- **Compare and sync** local and remote files, choosing what to do with each one.
- **Map folders** to remote paths and **exclude** what should never be uploaded.
- **Warn you** before overwriting a file that someone else changed on the server.
- **Keep passwords safe** in VS Code's Secret Storage, never in the config file.

## Installation

boringFTP is installed from its `.vsix` file:

1. In VS Code, open the **Extensions** view.
2. Click **…** at the top of the view and choose **Install from VSIX...**
3. Select the `boringftp-<version>.vsix` file.

Or from a terminal:

```bash
code --install-extension boringftp-<version>.vsix
```

To update, install the new `.vsix` the same way.

To build the `.vsix` from the source code, you need Node.js 22 or later. Run this in the project folder:

```bash
npm ci
npm run package
```

## Getting started

1. Open the **Deployment** view in the Activity Bar and click **+**.
2. Enter the server details and click **Test Connection**.
3. In **Mappings**, choose which local folder goes to which remote path.
4. Click **★** to make it the default server.

Now right-click any file or folder and open the **Deployment** menu. To upload to the default server, you can also press `Ctrl+Alt+Shift+U` (`Cmd+Alt+Shift+U` on macOS).

To upload on every save, turn on automatic upload from the status bar.

## Configuration

Servers are saved in `.vscode/deployment.json`. You can use the settings page or edit the file by hand:

```json
{
  "defaultServer": "production",
  "uploadOnSave": "explicit",
  "servers": [
    {
      "id": "production",
      "name": "Production",
      "type": "sftp",
      "host": "example.com",
      "username": "deploy",
      "authMethod": "privateKey",
      "privateKeyPath": "~/.ssh/id_ed25519",
      "rootPath": "/var/www/example",
      "mappings": [{ "localPath": "", "deploymentPath": "/" }],
      "excludedLocalPaths": [".git", ".vscode", "node_modules", "**/*.log"]
    }
  ]
}
```

- **Mappings**: `deploymentPath` is relative to `rootPath`. If several mappings match, the most specific one wins.
- **Exclusions**: `node_modules` matches at any depth, `storage/logs` is relative to the project, and patterns like `**/*.log` work too.
- **SSH config**: for SFTP, the host can be an alias from `~/.ssh/config`, jump hosts included. `ProxyCommand` and `Match` are not supported.

Other options are in the VS Code settings, under **BoringFTP**.

## Good to know

- In multi-root workspaces, only the first folder is used.
- Over plain FTP, file dates have no time zone: check the proposed actions before you sync.
- The check for remote changes only runs when uploading up to 10 files.
- Recursive downloads and syncs do not follow symbolic links to folders.

## License

Copyright (C) 2026 Paolo Raccuglia. Released under the GNU General Public License, version 3 or later: see the `LICENSE` file.
