# Development

## Setup

```bash
npm ci
```

`node_modules` holds platform-specific binaries (esbuild, vsce-sign, keytar). When the project folder is shared between computers (MEGA, Dropbox…), the copy made on macOS does not work on Linux and vice versa: run `npm ci` again on each machine before building or testing.

## Build, test, run

```bash
npm run compile      # type check + development build in dist/
npm run watch        # incremental build
npm test             # unit tests (see below)
```

Press **F5** in VS Code to launch an Extension Development Host: the *Run Extension* configuration starts `npm run watch` first.

`npm test` bundles `test/*.test.ts` with esbuild into `out/test/` and runs them with Node's test runner. The tested modules (`pathMapper`, `paths`, `parallel`, `sshConfig`, `syncDecision`) do not depend on VS Code, so they run outside the editor. If a tested module imported `vscode`, the test fails right away: keep that logic in modules without VS Code dependencies.

## Project layout

| Path | Contents |
|---|---|
| `src/extension.ts` | activation, command registration |
| `src/config.ts` | `.vscode/deployment.json` loading/saving, secrets in the Secret Storage |
| `src/connections.ts` | one connection per server (plus extra ones for parallel transfers), credentials, host key check, `~/.ssh/config` |
| `src/clients/` | FTP/FTPS (`basic-ftp`) and SFTP (`ssh2-sftp-client`, jump hosts) clients behind a common interface |
| `src/transfer.ts` | uploads, downloads, remote operations linked to local files |
| `src/transferPanel.ts` | File Transfer panel (webview in the bottom area) and operation progress |
| `src/parallel.ts` | worker pool for parallel transfers |
| `src/sync.ts`, `src/syncDecision.ts`, `src/syncState.ts` | Sync dialog, per-file decision, state recorded at each transfer |
| `src/pathMapper.ts`, `src/paths.ts` | local ↔ remote path mapping and exclusions |
| `src/sshConfig.ts` | `~/.ssh/config` parser |
| `src/remoteTree.ts`, `src/remoteFs.ts`, `src/remoteCache.ts`, `src/remotePicker.ts` | Remote Host view, `boringftp://` file system, folder listing cache, remote folder picker |
| `src/settingsPanel.ts`, `src/optionsPanel.ts` | server configuration and Deployment Options webviews |
| `src/autoUpload.ts`, `src/statusBar.ts`, `src/log.ts` | automatic upload, status bar, File Transfer output channel |
| `schemas/deployment.schema.json` | JSON schema for `.vscode/deployment.json` |
| `esbuild.mjs` | bundler config (patches `ssh2-sftp-client` for the CommonJS bundle) |
| `test/`, `scripts/test.mjs` | unit tests and their runner |

All user-facing text (UI, messages, docs) and code comments are in English.

## Releasing

1. Bump `version` in `package.json` and `package-lock.json` (`npm version <x.y.z> --no-git-tag-version`).
2. Add the version to `CHANGELOG.md`.
3. Build and install the package:

   ```bash
   npm run package                                  # builds boringftp-<version>.vsix
   code --install-extension boringftp-<version>.vsix --force
   ```

4. Publish:

   ```bash
   npx @vscode/vsce ls                              # files that will end up in the package
   npx @vscode/vsce publish --no-dependencies --allow-missing-repository --readme-path out/README.md
   ```
