import * as vscode from 'vscode';

export type LogLevel = 'info' | 'warn' | 'error';

let channel: vscode.LogOutputChannel | undefined;
/** Additional receiver of log lines (the File Transfer panel). */
let sink: ((level: LogLevel, msg: string) => void) | undefined;

export function initLog(): vscode.LogOutputChannel {
  channel = vscode.window.createOutputChannel('File Transfer', { log: true });
  return channel;
}

export function setLogSink(fn: ((level: LogLevel, msg: string) => void) | undefined): void {
  sink = fn;
}

/** Writes only to the output channel (used by operations, which handle the panel themselves). */
export function writeChannel(level: LogLevel, msg: string): void {
  channel?.[level](msg);
}

export const log = {
  info(msg: string): void {
    channel?.info(msg);
    sink?.('info', msg);
  },
  warn(msg: string): void {
    channel?.warn(msg);
    sink?.('warn', msg);
  },
  error(msg: string, err?: unknown): void {
    const text = err ? `${msg}: ${errorMessage(err)}` : msg;
    channel?.error(text);
    sink?.('error', text);
  },
  show(): void {
    channel?.show(true);
  },
};

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
