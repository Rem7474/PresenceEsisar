import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { buildFilename, detectFileType, isValidEmail, isValidWeek, sanitizeName } from './attachment.js';
import { MailError, sendPresenceEmail as defaultSend } from './mailer.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxFileSize, files: 1, fields: 10, fieldSize: 1024 }
});

const isBoundedString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const sanitizeLog = (value) => String(value ?? '').replace(/[\r\n]/g, ' ');

export const createApp = ({ sendPresenceEmail = defaultSend, smtpEnabled = config.zimbra.enabled } = {}) => {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      // Le HTTPS public (et donc HSTS) est géré par le reverse proxy en amont.
      strictTransportSecurity: false,
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'self'"],
          'img-src': ["'self'", 'blob:', 'data:'],
          'style-src': ["'self'"],
          'font-src': ["'self'"],
          'object-src': ["'none'"],
          'frame-ancestors': ["'none'"]
        }
      }
    })
  );

  // Seuls les échecs sont comptés : limite le brute-force d'identifiants sans gêner l'usage normal.
  const failedAttempts = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Trop de tentatives, réessayez dans quelques minutes.' }
  });

  app.use('/api', (req, res, next) => {
    if (req.path === '/health') return next();
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      console.log(
        `[${new Date().toISOString()}] ${sanitizeLog(req.method)} ${sanitizeLog(req.originalUrl)} ${res.statusCode} ${duration}ms`
      );
    });
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  });

  // Utilisé par le frontend pour l'envoi via une application e-mail externe.
  app.get('/api/config', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ recipient: config.recipient, smtpEnabled, subject: config.mailSubject });
  });

  const requireSmtp = (_req, res, next) =>
    smtpEnabled ? next() : res.status(403).json({ error: "L'envoi direct est désactivé." });

  app.post('/api/upload', requireSmtp, failedAttempts, upload.single('file'), async (req, res, next) => {
    try {
      const { name, email, password, week: rawWeek, cc } = req.body;
      const week = Number(rawWeek);

      if (!req.file) return res.status(400).json({ error: 'Aucun fichier fourni.' });
      const cleanName = sanitizeName(name);
      if (!isBoundedString(name, 100) || !cleanName) return res.status(400).json({ error: 'Nom invalide.' });
      if (!isValidEmail(email)) return res.status(400).json({ error: 'Adresse e-mail invalide.' });
      if (!isBoundedString(password, 256)) return res.status(400).json({ error: 'Mot de passe requis.' });
      if (!isValidWeek(week)) return res.status(400).json({ error: 'Numéro de semaine invalide.' });

      const type = detectFileType(req.file.buffer);
      if (!type) return res.status(400).json({ error: 'Format non supporté (JPEG, PNG, WebP ou PDF).' });

      const filename = buildFilename(cleanName, week, type.ext);
      const subject = config.mailSubject;
      const shouldCc = cc === undefined ? true : cc === 'true' || cc === true || cc === '1';

      await sendPresenceEmail({
        name: cleanName,
        email,
        password,
        filename,
        subject,
        content: req.file.buffer,
        mimeType: type.mime,
        cc: shouldCc
      });

      res.set('Cache-Control', 'no-store').json({ success: true });
    } catch (error) {
      next(error);
    }
  });

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Route inconnue.' }));

  app.use(
    express.static(config.staticDir, {
      index: false,
      setHeaders: (res, filePath) => {
        // Les fichiers de /assets sont hachés par Vite ; le reste doit toujours être revalidé.
        const hashed = filePath.includes(`${path.sep}assets${path.sep}`);
        res.set('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      }
    })
  );
  app.get(/^\/(?!api\/).*/, (_req, res) => {
    res.set('Cache-Control', 'no-cache').sendFile(path.join(config.staticDir, 'index.html'));
  });

  // Le middleware d'erreur Express doit déclarer 4 arguments.
  app.use((error, req, res, _next) => {
    const ts = new Date().toISOString();
    if (error instanceof MailError) {
      const log = error.status >= 500 ? console.error : console.warn;
      log(
        `[${ts}] [mail] ${sanitizeLog(req.method)} ${sanitizeLog(req.originalUrl)} -> ${error.status}: ${sanitizeLog(error.message)}`
      );
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof multer.MulterError) {
      const tooBig = error.code === 'LIMIT_FILE_SIZE';
      console.warn(
        `[${ts}] [upload] ${sanitizeLog(req.method)} ${sanitizeLog(req.originalUrl)} -> ${sanitizeLog(error.code)}`
      );
      return res
        .status(tooBig ? 413 : 400)
        .json({ error: tooBig ? 'Fichier trop volumineux (10 Mo max).' : 'Requête invalide.' });
    }
    console.error(`[${ts}] Erreur inattendue:`, error);
    res.status(500).json({ error: 'Erreur interne du serveur.' });
  });

  return app;
};
