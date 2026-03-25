import * as http from 'http';
import { randomUUID } from 'crypto';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { McpServer as SdkMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { TerminalManager } from './terminalManager';

function isInitializeRequest(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as Record<string, unknown>).method === 'initialize'
  );
}

export interface WorkspaceInfo {
  name: string;
  path: string;
}

export class TerminalMcpServer {
  private httpServer: http.Server;
  private sessions = new Map<string, StreamableHTTPServerTransport>();

  constructor(
    private readonly terminalManager: TerminalManager,
    private readonly port: number = 6010,
    private readonly workspace?: WorkspaceInfo
  ) {
    const app = createMcpExpressApp({ host: '127.0.0.1' });

    app.all('/mcp', async (req, res) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      if (sessionId && this.sessions.has(sessionId)) {
        await this.sessions.get(sessionId)!.handleRequest(req, res, req.body);
        return;
      }

      if (!sessionId && isInitializeRequest(req.body)) {
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id: string) => { this.sessions.set(id, transport); },
        });

        transport.onclose = () => {
          if (transport.sessionId) this.sessions.delete(transport.sessionId);
        };

        const server = this.buildMcpServer();
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(400).json({ error: 'Bad request: missing or invalid session' });
    });

    app.get('/health', (_req, res) => {
      res.json({
        status: 'ok',
        sessions: this.sessions.size,
        workspaceName: this.workspace?.name,
        workspacePath: this.workspace?.path,
      });
    });

    this.httpServer = http.createServer(app);
  }

  private buildMcpServer(): SdkMcpServer {
    const server = new SdkMcpServer({ name: 'vscode-terminal-mcp', version: '0.1.0' });
    const tm = this.terminalManager;
    const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });

    server.registerTool('list_terminals', {
      description: "List all open VS Code terminals with their id, name, and shell integration status.",
    }, async () => {
      const terminals = tm.listTerminals();
      if (terminals.length === 0) return text('No terminals open.');
      return text(
        terminals
          .map(t => `id: ${t.id}  name: "${t.name}"  shell_integration: ${t.hasShellIntegration}`)
          .join('\n')
      );
    });

    server.registerTool('create_terminal', {
      description: 'Create a new VS Code terminal and return its id.',
      inputSchema: {
        name: z.string().optional().describe('Display name for the terminal'),
        cwd: z.string().optional().describe('Working directory path'),
        shell_path: z.string().optional().describe('Path to shell executable (e.g. C:\\Program Files\\Git\\bin\\bash.exe)'),
      },
    }, async (args) => {
      const id = tm.createTerminal(args.name, args.cwd, args.shell_path);
      return text(
        `Created terminal. id: ${id}\n` +
        'Shell integration activates after a moment — call list_terminals to confirm before running commands.'
      );
    });

    server.registerTool('run_command', {
      description:
        'Run a shell command in a terminal and wait for it to complete, returning output and exit code. ' +
        'Requires shell integration to be active on the terminal (visible in list_terminals). ' +
        'If shell integration is not active, the command is still sent but output cannot be captured.',
      inputSchema: {
        terminal_id: z.string().describe('Terminal id from list_terminals'),
        command: z.string().describe('Shell command to execute'),
        timeout_ms: z.number().optional().describe('Max ms to wait for completion (default: 15000)'),
      },
    }, async (args) => {
      const result = await tm.runCommand(args.terminal_id, args.command, args.timeout_ms ?? 15000);
      if (!result.ok) return text(`Error: ${result.error}`);
      if (result.noShellIntegration) return text(result.output ?? '');
      const parts: string[] = [];
      if (result.timedOut) parts.push('[timed out — partial output below]');
      if (result.exitCode !== undefined) parts.push(`exit code: ${result.exitCode}`);
      parts.push(result.output || '(no output)');
      return text(parts.join('\n'));
    });

    server.registerTool('send_text', {
      description: 'Send raw text to a terminal without pressing Enter (useful for interactive prompts).',
      inputSchema: {
        terminal_id: z.string(),
        text: z.string(),
      },
    }, async (args) => {
      const result = tm.sendText(args.terminal_id, args.text);
      return result.ok ? text('Text sent.') : text(`Error: ${result.error}`);
    });

    server.registerTool('get_output', {
      description: 'Get the output and exit code from the last command run in a terminal.',
      inputSchema: {
        terminal_id: z.string(),
      },
    }, async (args) => {
      const result = tm.getLastOutput(args.terminal_id);
      if (!result.ok) return text(`Error: ${result.error}`);
      const exitInfo = result.exitCode !== undefined ? `exit code: ${result.exitCode}\n` : '';
      return text(exitInfo + (result.output?.trim() || '(no output)'));
    });

    server.registerTool('show_terminal', {
      description: 'Bring a terminal panel into focus in the VS Code UI.',
      inputSchema: {
        terminal_id: z.string(),
      },
    }, async (args) => {
      const result = tm.showTerminal(args.terminal_id);
      return result.ok ? text('Terminal focused.') : text(`Error: ${result.error}`);
    });

    return server;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer.listen(this.port, '127.0.0.1', () => resolve());
      this.httpServer.on('error', reject);
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer.close(err => (err ? reject(err) : resolve()));
    });
  }

  get url(): string {
    return `http://localhost:${this.port}`;
  }
}
