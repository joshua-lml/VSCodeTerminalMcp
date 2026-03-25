import * as vscode from 'vscode';

export interface TerminalInfo {
  id: string;
  name: string;
  hasShellIntegration: boolean;
}

export interface CommandResult {
  ok: boolean;
  output?: string;
  exitCode?: number;
  timedOut?: boolean;
  noShellIntegration?: boolean;
  error?: string;
}

interface TerminalEntry {
  id: string;
  terminal: vscode.Terminal;
  lastOutput: string;
  lastExitCode: number | undefined;
}

// Strips ANSI escape codes and VS Code shell integration OSC sequences
function cleanOutput(str: string): string {
  return str
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')          // CSI sequences (colours, cursor, etc.)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences (shell integration markers)
    .replace(/\x1b[@-Z\\-_]/g, '')                   // Other two-byte sequences
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

export class TerminalManager implements vscode.Disposable {
  private entries: Map<string, TerminalEntry> = new Map();
  private counter = 0;
  private disposables: vscode.Disposable[] = [];

  constructor() {
    vscode.window.terminals.forEach(t => this.track(t));

    this.disposables.push(
      vscode.window.onDidOpenTerminal(t => this.track(t)),

      vscode.window.onDidCloseTerminal(t => {
        for (const [id, entry] of this.entries) {
          if (entry.terminal === t) {
            this.entries.delete(id);
            break;
          }
        }
      }),

      // Keep the last exit code so get_output can report it
      vscode.window.onDidEndTerminalShellExecution(event => {
        for (const entry of this.entries.values()) {
          if (entry.terminal === event.terminal) {
            entry.lastExitCode = event.exitCode;
            break;
          }
        }
      })
    );
  }

  private track(terminal: vscode.Terminal): void {
    for (const entry of this.entries.values()) {
      if (entry.terminal === terminal) return;
    }
    const id = `t${++this.counter}`;
    this.entries.set(id, { id, terminal, lastOutput: '', lastExitCode: undefined });
  }

  private idOf(terminal: vscode.Terminal): string | undefined {
    for (const entry of this.entries.values()) {
      if (entry.terminal === terminal) return entry.id;
    }
    return undefined;
  }

  listTerminals(): TerminalInfo[] {
    return Array.from(this.entries.values()).map(e => ({
      id: e.id,
      name: e.terminal.name,
      hasShellIntegration: !!e.terminal.shellIntegration,
    }));
  }

  createTerminal(name?: string, cwd?: string, shellPath?: string): string {
    const terminal = vscode.window.createTerminal({ name, cwd, shellPath });
    terminal.show(true);
    this.track(terminal);
    return this.idOf(terminal) ?? 'unknown';
  }

  /**
   * Run a command and wait for it to complete (up to timeoutMs).
   * Uses shell integration when available for output/exit-code capture.
   * Falls back to sendText when shell integration is not active.
   */
  async runCommand(id: string, command: string, timeoutMs = 15000): Promise<CommandResult> {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: `No terminal with id '${id}'` };

    entry.terminal.show(true);
    entry.lastOutput = '';
    entry.lastExitCode = undefined;

    const si = entry.terminal.shellIntegration;
    if (!si) {
      entry.terminal.sendText(command, true);
      return {
        ok: true,
        noShellIntegration: true,
        output:
          'Command sent (shell integration not yet active on this terminal). ' +
          'Output capture requires shell integration. Try opening a new terminal ' +
          'or waiting a moment for it to initialise, then run the command again.',
      };
    }

    const execution = si.executeCommand(command);

    // Start reading output immediately — read() only captures data from the moment it's called
    let rawOutput = '';
    const readPromise = (async () => {
      for await (const chunk of execution.read()) {
        rawOutput += chunk;
      }
    })();

    // Wait for the end event (carries the exit code) or timeout
    const endPromise = new Promise<number | undefined>(resolve => {
      const d = vscode.window.onDidEndTerminalShellExecution(event => {
        if (event.execution !== execution) return;
        d.dispose();
        resolve(event.exitCode);
      });
    });

    const timeoutPromise = new Promise<'timeout'>(resolve =>
      setTimeout(() => resolve('timeout'), timeoutMs)
    );

    const raceResult = await Promise.race([endPromise, timeoutPromise]);
    const timedOut = raceResult === 'timeout';
    const exitCode = timedOut ? entry.lastExitCode : (raceResult as number | undefined);

    // Give read() up to 300 ms to flush after the end event
    await Promise.race([readPromise, new Promise(r => setTimeout(r, 300))]);

    const output = cleanOutput(rawOutput);
    entry.lastOutput = output;
    entry.lastExitCode = exitCode;

    return { ok: true, output, exitCode, timedOut };
  }

  sendText(id: string, text: string): { ok: boolean; error?: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: `No terminal with id '${id}'` };
    entry.terminal.sendText(text, false);
    return { ok: true };
  }

  getLastOutput(id: string): { ok: boolean; output?: string; exitCode?: number; error?: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: `No terminal with id '${id}'` };
    return { ok: true, output: entry.lastOutput, exitCode: entry.lastExitCode };
  }

  showTerminal(id: string): { ok: boolean; error?: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, error: `No terminal with id '${id}'` };
    entry.terminal.show(false);
    return { ok: true };
  }

  dispose(): void {
    this.disposables.forEach(d => d.dispose());
  }
}
