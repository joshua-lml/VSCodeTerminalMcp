import * as vscode from 'vscode';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { TerminalManager } from './terminalManager';
import { TerminalMcpServer as McpServer } from './mcpServer';
import { ProxyServer } from './proxyServer';

let terminalManager: TerminalManager | undefined;
let mcpServer: McpServer | undefined;
let proxyServer: ProxyServer | undefined;
let statusBarItem: vscode.StatusBarItem | undefined;
let portFilePath: string | undefined;
let claudeSettingsPath: string | undefined;

function findFreePort(startPort: number, maxTries = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (port: number) => {
      if (port >= startPort + maxTries) {
        reject(new Error(`No free port found in range ${startPort}–${startPort + maxTries - 1}`));
        return;
      }
      const server = net.createServer();
      server.once('error', () => tryPort(port + 1));
      server.once('listening', () => server.close(() => resolve(port)));
      server.listen(port, '127.0.0.1');
    };
    tryPort(startPort);
  });
}

function writePortFile(port: number): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return undefined;
  const vscodeDir = path.join(folders[0].uri.fsPath, '.vscode');
  fs.mkdirSync(vscodeDir, { recursive: true });
  const filePath = path.join(vscodeDir, 'mcp-port');
  fs.writeFileSync(filePath, String(port), 'utf8');
  return filePath;
}

/**
 * In remote windows (WSL, SSH), VS Code auto-forwards ports the extension listens on
 * to the local host, which steals those ports from local VS Code windows.
 * Writing `remote.portsAttributes` with `onAutoForward: "ignore"` prevents this.
 */
function suppressRemotePortForwarding(workspacePath: string): void {
  const vscodeDir = path.join(workspacePath, '.vscode');
  fs.mkdirSync(vscodeDir, { recursive: true });
  const settingsPath = path.join(vscodeDir, 'settings.json');

  let existing: Record<string, unknown> = {};
  try { existing = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { /* new file */ }

  const attrs = (existing['remote.portsAttributes'] as Record<string, unknown>) ?? {};
  attrs['6009'] = { onAutoForward: 'ignore' };
  attrs['6010-6030'] = { onAutoForward: 'ignore' };
  existing['remote.portsAttributes'] = attrs;

  fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2), 'utf8');
}

function deletePortFile(): void {
  if (portFilePath) {
    try { fs.unlinkSync(portFilePath); } catch { /* already gone */ }
    portFilePath = undefined;
  }
}

function writeClaudeSettings(workspacePath: string, mcpUrl: string): string {
  const claudeDir = path.join(workspacePath, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, 'settings.json');

  let existing: Record<string, unknown> = {};
  try { existing = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { /* new file */ }

  const mcpServers = (existing.mcpServers as Record<string, unknown>) ?? {};
  mcpServers['vscode-terminal'] = { type: 'http', url: mcpUrl };
  existing.mcpServers = mcpServers;

  fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2), 'utf8');
  return settingsPath;
}

function deleteClaudeSettings(): void {
  if (!claudeSettingsPath) return;
  try {
    const content = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    delete content.mcpServers?.['vscode-terminal'];
    if (Object.keys(content.mcpServers ?? {}).length === 0) delete content.mcpServers;
    if (Object.keys(content).length === 0) {
      fs.unlinkSync(claudeSettingsPath);
    } else {
      fs.writeFileSync(claudeSettingsPath, JSON.stringify(content, null, 2), 'utf8');
    }
  } catch { /* ignore */ }
  claudeSettingsPath = undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const basePort = vscode.workspace.getConfiguration('terminalMcp').get<number>('port', 6010);
  const folders = vscode.workspace.workspaceFolders;
  const workspaceFolder = folders?.[0];
  const workspacePath = workspaceFolder?.uri.fsPath;
  const projectName = workspacePath ? path.basename(workspacePath) : undefined;
  const workspace = workspacePath && projectName
    ? { name: projectName, path: workspacePath }
    : undefined;

  // Remote sessions (WSL, SSH, etc.) run in a different network namespace —
  // the proxy won't be reachable from the host, so skip it entirely.
  const isRemote = !!vscode.env.remoteName;

  // Start proxy only for local windows (first one wins; others skip silently)
  let proxyStarted = false;
  if (!isRemote) {
    proxyServer = new ProxyServer();
    proxyStarted = await proxyServer.tryStart();
  }

  // Find a free MCP port
  let port: number;
  try {
    port = await findFreePort(basePort);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Terminal MCP: ${msg}`);
    return;
  }

  terminalManager = new TerminalManager();
  mcpServer = new McpServer(terminalManager, port, workspace);

  try {
    await mcpServer.start();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Terminal MCP: Failed to start server — ${msg}`);
    return;
  }

  portFilePath = writePortFile(port);

  // In remote sessions, suppress VS Code's auto-forwarding of MCP ports so they
  // don't bleed through to the local host and conflict with local windows.
  if (isRemote && workspacePath) {
    try { suppressRemotePortForwarding(workspacePath); } catch { /* non-fatal */ }
  }

  // Determine the URL Claude should use for this window.
  // Remote windows expose their port directly; local windows go through the proxy.
  const effectiveMcpUrl = (!isRemote && projectName)
    ? `http://localhost:${ProxyServer.port}/${encodeURIComponent(projectName)}/mcp`
    : `http://localhost:${port}/mcp`;

  // Auto-write .claude/settings.json for this project
  if (workspacePath) {
    try {
      claudeSettingsPath = writeClaudeSettings(workspacePath, effectiveMcpUrl);
    } catch (err) {
      console.error('Terminal MCP: failed to write .claude/settings.json', err);
    }
  }

  // Status bar
  const proxyInfo = isRemote
    ? ` | remote`
    : proxyStarted ? ` | proxy :${ProxyServer.port}` : ` | ⇒ :${ProxyServer.port}`;
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.text = `$(terminal) MCP :${port}${proxyInfo}`;
  statusBarItem.tooltip = `Terminal MCP server running at ${effectiveMcpUrl}\nClick to copy config`;
  statusBarItem.command = 'terminalMcp.showUrl';
  statusBarItem.show();

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand('terminalMcp.showUrl', async () => {
      const choice = await vscode.window.showInformationMessage(
        `Terminal MCP server: ${effectiveMcpUrl}`,
        'Copy URL',
        'Copy Claude Config'
      );
      if (choice === 'Copy URL') {
        await vscode.env.clipboard.writeText(effectiveMcpUrl);
        vscode.window.showInformationMessage('URL copied to clipboard.');
      } else if (choice === 'Copy Claude Config') {
        const config = JSON.stringify(
          { mcpServers: { 'vscode-terminal': { type: 'http', url: effectiveMcpUrl } } },
          null,
          2
        );
        await vscode.env.clipboard.writeText(config);
        vscode.window.showInformationMessage('Claude config snippet copied to clipboard.');
      }
    }),

    vscode.commands.registerCommand('terminalMcp.restart', async () => {
      await restartServer(basePort, workspace, isRemote);
    })
  );

  context.subscriptions.push(
    statusBarItem,
    { dispose: () => stopServer() }
  );
}

async function restartServer(
  basePort: number,
  workspace: { name: string; path: string } | undefined,
  isRemote: boolean
): Promise<void> {
  await stopServer();

  let port: number;
  try {
    port = await findFreePort(basePort);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Terminal MCP: ${msg}`);
    return;
  }

  terminalManager = new TerminalManager();
  mcpServer = new McpServer(terminalManager, port, workspace);
  try {
    await mcpServer.start();
    portFilePath = writePortFile(port);
    if (workspace) {
      const effectiveMcpUrl = (!isRemote)
        ? `http://localhost:${ProxyServer.port}/${encodeURIComponent(workspace.name)}/mcp`
        : `http://localhost:${port}/mcp`;
      try { claudeSettingsPath = writeClaudeSettings(workspace.path, effectiveMcpUrl); } catch { /* ignore */ }
    }
    if (statusBarItem) {
      statusBarItem.text = `$(terminal) MCP :${port}`;
      statusBarItem.tooltip = `Terminal MCP server running at ${mcpServer.url}/mcp`;
    }
    vscode.window.showInformationMessage(`Terminal MCP restarted on port ${port}.`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Terminal MCP: Restart failed — ${msg}`);
  }
}

async function stopServer(): Promise<void> {
  deletePortFile();
  deleteClaudeSettings();
  terminalManager?.dispose();
  terminalManager = undefined;
  try { await mcpServer?.stop(); } catch { /* ignore */ }
  mcpServer = undefined;
  try { await proxyServer?.stop(); } catch { /* ignore */ }
  proxyServer = undefined;
}

export async function deactivate(): Promise<void> {
  await stopServer();
}
