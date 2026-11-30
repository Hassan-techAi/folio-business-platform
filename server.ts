import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { createApiApp } from './server/app.ts';
import { processDuePaymentReminders } from './server/services/smsReminders.ts';
import { isSupabasePrimaryActive } from './server/services/supabase.ts';
import { attachVideoSignaling } from './server/services/videoSignaling.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';

async function startServer() {
  const app = createApiApp();

  if (isProduction) {
    const distPath = path.resolve(process.cwd(), 'dist');
    const indexHtmlPath = path.join(distPath, 'index.html');
    if (!fs.existsSync(indexHtmlPath)) {
      throw new Error(
        `Production frontend bundle not found at ${indexHtmlPath}. Run "npm run build" before starting the server.`
      );
    }

    app.use(
      '/assets',
      express.static(path.join(distPath, 'assets'), {
        immutable: true,
        maxAge: '1y',
      })
    );
    app.use(express.static(distPath, { index: false }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtmlPath);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // Background scheduled reminder processor (every 15 minutes; runs in Test/Demo mode unless live approved)
  const reminderInterval = setInterval(() => {
    try {
      if (!isSupabasePrimaryActive()) {
        processDuePaymentReminders();
      }
    } catch (err) {
      console.error('Scheduled reminder processor error:', err);
    }
  }, 15 * 60 * 1000);
  reminderInterval.unref();

  const httpServer = http.createServer(app);
  const wss = attachVideoSignaling(httpServer);

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down Folio server cleanly...`);
    clearInterval(reminderInterval);
    wss.close();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Folio server running on http://0.0.0.0:${PORT} (${isProduction ? 'production' : 'development'})`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start Folio server:', err);
  process.exit(1);
});
