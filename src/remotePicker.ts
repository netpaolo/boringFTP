import * as vscode from 'vscode';
import * as path from 'path';
import { RemoteEntry } from './clients/types';
import { errorMessage } from './log';

/** Browses remote folders with a QuickPick; returns the chosen folder. */
export async function pickRemoteFolder(list: (dir: string) => Promise<RemoteEntry[]>, start: string, title: string): Promise<string | undefined> {
  let current = start || '/';
  for (;;) {
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { target?: string; select?: boolean }>();
    qp.title = `${title} — ${current}`;
    qp.placeholder = 'Pick a folder, or "Use This Folder"';
    qp.busy = true;
    qp.show();
    let items: (vscode.QuickPickItem & { target?: string; select?: boolean })[] = [{ label: '$(check) Use This Folder', description: current, select: true }];
    if (current !== '/') items.push({ label: '$(arrow-up) ..', target: path.posix.dirname(current) });
    try {
      const entries = await list(current);
      items = items.concat(
        entries
          .filter((e) => e.type === 'dir' || (e.type === 'link' && e.linkIsDir))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => ({ label: `$(folder) ${e.name}`, target: path.posix.join(current, e.name) })),
      );
    } catch (err) {
      items.push({ label: `$(error) ${errorMessage(err)}` });
    }
    qp.items = items;
    qp.busy = false;
    const picked = await new Promise<(typeof items)[number] | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
    });
    qp.dispose();
    if (!picked) return undefined;
    if (picked.select) return current;
    if (picked.target) current = picked.target;
  }
}
