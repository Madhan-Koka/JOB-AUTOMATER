import 'dotenv/config';
import express from 'express';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const PYTHON_HOST = '127.0.0.1';
const PYTHON_PORT = Number(process.env.PYTHON_BACKEND_PORT) || 8000;

let pythonProcess: ChildProcess | null = null;

function startPythonBackend(): ChildProcess {
  const child = spawn('python3', ['-m', 'backend.app'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PYTHON_BACKEND_HOST: PYTHON_HOST,
      PYTHON_BACKEND_PORT: String(PYTHON_PORT),
      PYTHONUNBUFFERED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });
  child.on('exit', (code, signal) => {
    console.error(`[Python Backend] exited (code=${code}, signal=${signal})`);
  });

  return child;
}

async function waitForPythonHealth(timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://${PYTHON_HOST}:${PYTHON_PORT}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until Python server binds
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Python backend did not become ready on ${PYTHON_HOST}:${PYTHON_PORT}`);
}

function proxyToPython(req: express.Request, res: express.Response): void {
  const upstream = http.request(
    {
      hostname: PYTHON_HOST,
      port: PYTHON_PORT,
      path: req.originalUrl,
      method: req.method,
      headers: {
        ...req.headers,
        host: `${PYTHON_HOST}:${PYTHON_PORT}`,
      },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res, { end: true });
    },
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({ error: `Python backend unreachable: ${err.message}` });
    }
  });

  req.pipe(upstream, { end: true });
}

app.use('/api', proxyToPython);
app.use('/output', proxyToPython);

async function startServer() {
  pythonProcess = startPythonBackend();
  await waitForPythonHealth();

  const cleanup = () => {
    if (pythonProcess && !pythonProcess.killed) {
      pythonProcess.kill('SIGTERM');
    }
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cadence Studio (Python Backend + Vite UI) running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Cadence Studio:', err);
  process.exit(1);
});
