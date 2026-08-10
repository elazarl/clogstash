import * as vscode from 'vscode';

import { Dispatcher } from './dispatch';
import { HandleRegistry } from './handles';
import { ControlSocketServer } from './server';
import { resolveSocketPath } from './socketPath';
import { VSCodeTerminalHost } from './vscodeHost';

const CONFIG_SECTION = 'termCli';

let output: vscode.OutputChannel | undefined;
let server: ControlSocketServer | undefined;
let host: VSCodeTerminalHost | undefined;
let statusItem: vscode.StatusBarItem | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel('Terminal CLI');
  context.subscriptions.push(output);

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  statusItem.command = 'termCli.showSocketPath';
  context.subscriptions.push(statusItem);

  const version =
    (context.extension.packageJSON as { version?: string }).version ?? '0.0.0-dev';

  host = new VSCodeTerminalHost({
    captureOutput: () => config().get<boolean>('captureOutput', true),
    captureLimit: () => config().get<number>('captureLimit', 200000),
    log,
  });
  context.subscriptions.push(host);

  const dispatcher = new Dispatcher(host, new HandleRegistry(), {
    socketPath: () => server?.path ?? '',
    allowCreate: () => config().get<boolean>('allowCreate', true),
    allowSend: () => config().get<boolean>('allowSend', true),
    version,
  });

  server = new ControlSocketServer({
    handle: (request) => dispatcher.handle(request),
    log,
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('termCli.showSocketPath', showSocketPath),
    vscode.commands.registerCommand('termCli.restart', () => restart()),
    vscode.commands.registerCommand('termCli.stop', () => stop()),
    vscode.commands.registerCommand('termCli.showLog', () => output?.show(true)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration(`${CONFIG_SECTION}.enabled`) ||
        event.affectsConfiguration(`${CONFIG_SECTION}.socketPath`)
      ) {
        void restart();
      }
    }),
    { dispose: () => void server?.stop() }
  );

  if (config().get<boolean>('enabled', true)) {
    await start();
  } else {
    render();
  }
}

export async function deactivate(): Promise<void> {
  await server?.stop();
  host?.dispose();
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(CONFIG_SECTION);
}

function log(message: string): void {
  output?.appendLine(`[${new Date().toISOString()}] ${message}`);
}

async function start(): Promise<void> {
  if (server === undefined || server.listening) {
    return;
  }
  const preferred = resolveSocketPath(config().get<string>('socketPath'));
  try {
    const bound = await server.start(preferred);
    log(`listening on ${bound}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`failed to listen on ${preferred}: ${message}`);
    void vscode.window.showErrorMessage(`Terminal CLI: could not open control socket — ${message}`);
  }
  render();
}

async function stop(): Promise<void> {
  await server?.stop();
  log('stopped');
  render();
}

async function restart(): Promise<void> {
  await stop();
  if (config().get<boolean>('enabled', true)) {
    await start();
  }
}

function render(): void {
  if (statusItem === undefined) {
    return;
  }
  const path = server?.path;
  if (path === undefined) {
    statusItem.text = '$(debug-disconnect) term-cli';
    statusItem.tooltip = 'Terminal CLI control socket is not listening';
  } else {
    statusItem.text = '$(terminal) term-cli';
    statusItem.tooltip = new vscode.MarkdownString(
      `Terminal CLI is listening on\n\n\`${path}\`\n\nClick to copy the \`CMUX_SOCKET_PATH\` export.`
    );
  }
  statusItem.show();
}

async function showSocketPath(): Promise<void> {
  const path = server?.path;
  if (path === undefined) {
    void vscode.window.showWarningMessage(
      'Terminal CLI: the control socket is not listening. Run "Terminal CLI: Restart Control Socket Server".'
    );
    return;
  }
  const exportLine = `export CMUX_SOCKET_PATH=${quoteForShell(path)}`;
  const choice = await vscode.window.showInformationMessage(
    `Terminal CLI is listening on ${path}`,
    'Copy export line',
    'Copy path'
  );
  if (choice === 'Copy export line') {
    await vscode.env.clipboard.writeText(exportLine);
  } else if (choice === 'Copy path') {
    await vscode.env.clipboard.writeText(path);
  }
}

/** Single-quotes a path for a POSIX shell. */
export function quoteForShell(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
