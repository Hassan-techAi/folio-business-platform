import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { createApiApp } from './server/app.ts';
import { processDuePaymentReminders } from './server/services/smsReminders.ts';
import { isSupabasePrimaryActive } from './server/services/supabase.ts';
import { attachVideoSignaling } from './server/services/videoSignaling.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = createApiApp();

  if (isProduction) {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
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
  attachVideoSignaling(httpServer);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Folio server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Folio server:', err);
  process.exit(1);
});
