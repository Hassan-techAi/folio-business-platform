import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import './db.ts';
import authRoutes from './routes/auth.ts';
import commerceRoutes from './routes/commerce.ts';
import financeRoutes from './routes/finance.ts';
import intelligenceRoutes from './routes/intelligence.ts';
import filesRoutes from './routes/files.ts';
import remindersRoutes from './routes/reminders.ts';
import importsRoutes from './routes/imports.ts';
import demoRoutes from './routes/demo.ts';
import mobileInventoryPosRoutes from './routes/mobileInventoryPos.ts';
import mobileOperationsRoutes from './routes/mobileOperations.ts';
import portalAndAppointmentsRoutes from './routes/portalAndAppointments.ts';
import assistantAndBackupRoutes from './routes/assistantAndBackup.ts';
import { strictCorsGuard } from './securityControls.ts';
import { getSupabaseConfigStatus, verifySupabaseConnection } from './services/supabase.ts';
import { getSmsAdapterConfig } from './services/smsReminders.ts';

export function createApiApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(strictCorsGuard);
  app.use(express.json({ limit: '8mb' }));
  app.use(cookieParser());

  // Defense-in-depth security headers (same-origin camera & microphone allowed for WebRTC consultations & barcode scanning)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    next();
  });

  app.get('/api/health', async (req, res) => {
    const supabase = getSupabaseConfigStatus();
    const sms = getSmsAdapterConfig();
    const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
    const verification = req.query.verify === 'true' ? await verifySupabaseConnection() : undefined;
    res.json({
      status: 'ok',
      product: 'Folio',
      integrations: {
        supabaseConfigured: supabase.configured,
        storageMode: supabase.storageMode,
        databaseRuntime: supabase.databaseRuntime,
        smtpConfigured,
        smsMode: sms.mode,
        geminiConfigured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
        turnConfigured: Boolean((process.env.TURN_SERVER_URL || '').trim()),
      },
      ...(verification ? { verification } : {}),
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api', portalAndAppointmentsRoutes);
  app.use('/api', commerceRoutes);
  app.use('/api', financeRoutes);
  app.use('/api', intelligenceRoutes);
  app.use('/api', filesRoutes);
  app.use('/api', remindersRoutes);
  app.use('/api', importsRoutes);
  app.use('/api', demoRoutes);
  app.use('/api', assistantAndBackupRoutes);
  app.use('/api/mobile', mobileInventoryPosRoutes);
  app.use('/api/mobile', mobileOperationsRoutes);

  // Centralized API 404 handler
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Centralized sanitized error handler (never leaks internal SQL/stack/token details)
  app.use((err: Error & { type?: string; status?: number }, req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request payload exceeds the maximum allowed size.' });
      return;
    }
    if (err.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Request body contains invalid JSON.' });
      return;
    }
    console.error(`[API Error] ${req.method} ${req.path} -> ${err.name}: ${err.message}`);
    res.status(err.status && err.status >= 400 && err.status < 600 ? err.status : 500).json({
      error: 'An internal server error occurred. Please try again.',
    });
  });

  return app;
}
