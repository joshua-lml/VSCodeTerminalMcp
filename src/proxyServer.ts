import * as http from 'http';

const PROXY_PORT = 6009;
const SCAN_START = 6010;
const SCAN_END = 6030;

interface WindowInfo {
  port: number;
  workspaceName: string;
  workspacePath: string;
}

// Cache: projectName -> { port, expiresAt }
const routeCache = new Map<string, { port: number; expiresAt: number }>();
const CACHE_TTL = 10_000;

function getHealth(port: number): Promise<WindowInfo | null> {
  return new Promise(resolve => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/health', timeout: 500 },
      res => {
        let data = '';
        res.on('data', chunk => (data += chunk));
        res.on('end', () => {
          try {
            const body = JSON.parse(data);
            if (body.workspaceName) {
              resolve({ port, workspaceName: body.workspaceName, workspacePath: body.workspacePath ?? '' });
            } else {
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function resolvePort(projectName: string): Promise<number | null> {
  const cached = routeCache.get(projectName);
  if (cached && cached.expiresAt > Date.now()) return cached.port;

  // Scan all potential window ports in parallel
  const results = await Promise.all(
    Array.from({ length: SCAN_END - SCAN_START }, (_, i) => getHealth(SCAN_START + i))
  );

  const now = Date.now();
  for (const w of results) {
    if (!w) continue;
    routeCache.set(w.workspaceName, { port: w.port, expiresAt: now + CACHE_TTL });
    // Also cache by last path segment of workspacePath as an alias
    const alias = w.workspacePath.replace(/\\/g, '/').split('/').pop();
    if (alias && alias !== w.workspaceName) {
      routeCache.set(alias, { port: w.port, expiresAt: now + CACHE_TTL });
    }
  }

  return routeCache.get(projectName)?.port ?? null;
}

function proxyRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  targetPort: number,
  targetPath: string
): void {
  const options: http.RequestOptions = {
    hostname: '127.0.0.1',
    port: targetPort,
    path: targetPath,
    method: req.method,
    headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
  };

  const proxyReq = http.request(options, proxyRes => {
    res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
    proxyRes.pipe(res);
    // If client disconnects, abort upstream
    req.on('close', () => proxyReq.destroy());
  });

  proxyReq.on('error', err => {
    if (!res.headersSent) res.writeHead(502);
    res.end(`Proxy error: ${err.message}`);
  });

  req.pipe(proxyReq);
}

export class ProxyServer {
  private server: http.Server;
  private running = false;

  constructor() {
    this.server = http.createServer(async (req, res) => {
      // Invalidate cache entry on error so next request re-discovers
      const match = req.url?.match(/^\/([^/]+)(\/.*)?$/);
      if (!match) {
        res.writeHead(404).end('Not found');
        return;
      }

      const projectName = decodeURIComponent(match[1]);
      const rest = match[2] || '/';

      const port = await resolvePort(projectName);
      if (!port) {
        // Clear stale cache and try once more
        routeCache.delete(projectName);
        res.writeHead(404).end(
          JSON.stringify({ error: `No VS Code window found for project "${projectName}"` })
        );
        return;
      }

      proxyRequest(req, res, port, rest);
    });
  }

  /** Try to bind the proxy port. Returns true if this instance is now listening. */
  tryStart(): Promise<boolean> {
    return new Promise(resolve => {
      this.server.once('error', () => resolve(false));
      this.server.listen(PROXY_PORT, '127.0.0.1', () => {
        this.running = true;
        resolve(true);
      });
    });
  }

  stop(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.server.close(err => (err ? reject(err) : resolve()));
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  static get port(): number {
    return PROXY_PORT;
  }
}
