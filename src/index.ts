import express from 'express';
import type { Request, Response } from 'express';
import { loadEnv } from './config/env.js';
import { logger } from './utils/logger.js';
import { loadKeywordRules } from './services/keyword.service.js';
import { initDb } from './services/db.js';
import { webhookRouter } from './webhooks/router.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  sendTextDM,
  sendPrivateReply,
  replyToComment,
  sendSenderAction,
  sendAudio,
  getFollowStatus,
} from './services/instagram.service.js';

// Load and validate env vars
const env = loadEnv();

// Load keyword rules
loadKeywordRules();

const app = express();

// Parse JSON body and preserve raw body for signature verification
app.use(
  express.json({
    verify: (req: Request, _res: Response, buf: Buffer) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  }),
);

// Health endpoint
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    version: process.env.npm_package_version ?? '1.0.0',
  });
});

// Static media (audios de bienvenida, imagenes). Meta descarga los adjuntos
// desde una URL publica, asi que el bot se sirve a si mismo los archivos.
app.use('/media', express.static(resolve(process.cwd(), 'public/media'), { maxAge: '1h' }));

// Recursos gratuitos del funnel. `extensions` deja que la URL vaya sin .html,
// que es lo que se pega en la tabla de palabras clave y lee el lead.
app.use(
  '/recursos',
  express.static(resolve(process.cwd(), 'public/recursos'), {
    maxAge: '1h',
    extensions: ['html'],
  }),
);

// Privacy policy (required to publish the Meta app)
app.get('/privacy', (_req: Request, res: Response) => {
  try {
    const html = readFileSync(resolve(process.cwd(), 'email-templates/privacy.html'), 'utf-8');
    res.type('html').send(html);
  } catch {
    res.status(404).send('Not found');
  }
});

function isAuthorized(req: Request): boolean {
  return req.headers['x-admin-key'] === env.ADMIN_API_KEY;
}

// Send endpoint — used by n8n (the brain) to reply to leads. Protected by ADMIN_API_KEY.
// Pass comment_id to open the conversation with someone who only commented;
// pass recipient_id to continue an existing DM thread.
app.post('/send', (req: Request, res: Response) => {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const body = req.body as {
    recipient_id?: string;
    comment_id?: string;
    text?: string;
    audio_url?: string;
  };
  const text = String(body?.text ?? '').trim();
  const audioUrl = String(body?.audio_url ?? '').trim();
  const commentId = String(body?.comment_id ?? '').trim();
  const recipientId = String(body?.recipient_id ?? '').trim();

  if (!text && !audioUrl) {
    res.status(400).json({ error: 'text or audio_url is required' });
    return;
  }
  if (!commentId && !recipientId) {
    res.status(400).json({ error: 'recipient_id or comment_id is required' });
    return;
  }

  const via = commentId ? 'private_reply' : 'dm';
  const target = commentId ? { comment_id: commentId } : { id: recipientId };

  // An audio always travels alone — Instagram rejects text plus attachment.
  const send = audioUrl
    ? sendAudio(target, audioUrl)
    : commentId
      ? sendPrivateReply(commentId, text)
      : sendTextDM(recipientId, text);

  send
    .then(() => res.status(200).json({ ok: true, via }))
    .catch((err) => {
      logger.error({ err, via }, 'send endpoint failed');
      res.status(500).json({ error: 'send failed', via });
    });
});

// Public reply under a comment — the "check your DMs" nudge.
app.post('/comment-reply', (req: Request, res: Response) => {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const body = req.body as { comment_id?: string; text?: string };
  const commentId = String(body?.comment_id ?? '').trim();
  const text = String(body?.text ?? '').trim();
  if (!commentId || !text) {
    res.status(400).json({ error: 'comment_id and text are required' });
    return;
  }
  replyToComment(commentId, text)
    .then(() => res.status(200).json({ ok: true }))
    .catch((err) => {
      logger.error({ err }, 'comment-reply endpoint failed');
      res.status(500).json({ error: 'comment reply failed' });
    });
});

// Follow status of a lead. The webhook already carries it, so this exists to
// check by hand whether Meta really returns the field for this account.
app.get('/profile/:id', (req: Request, res: Response) => {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const id = String(req.params.id ?? '').trim();
  if (!id) {
    res.status(400).json({ error: 'id is required' });
    return;
  }
  getFollowStatus(id)
    .then((sigue_cuenta) => res.status(200).json({ id, sigue_cuenta }))
    .catch((err) => {
      logger.error({ err }, 'profile endpoint failed');
      res.status(500).json({ error: 'profile lookup failed' });
    });
});

// Typing indicator / read receipt.
app.post('/sender-action', (req: Request, res: Response) => {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const body = req.body as { recipient_id?: string; action?: string };
  const recipientId = String(body?.recipient_id ?? '').trim();
  const action = String(body?.action ?? 'typing_on').trim();
  if (!recipientId) {
    res.status(400).json({ error: 'recipient_id is required' });
    return;
  }
  if (action !== 'typing_on' && action !== 'typing_off' && action !== 'mark_seen') {
    res.status(400).json({ error: 'action must be typing_on, typing_off or mark_seen' });
    return;
  }
  sendSenderAction(recipientId, action)
    .then(() => res.status(200).json({ ok: true }))
    .catch((err) => {
      logger.error({ err }, 'sender-action endpoint failed');
      res.status(500).json({ error: 'sender action failed' });
    });
});

// Webhook routes
app.use('/webhook', webhookRouter);

// Initialize database and start server
initDb()
  .then(() => {
    app.listen(env.PORT, '0.0.0.0', () => {
      logger.info({ port: env.PORT, env: env.NODE_ENV }, 'portero-bot iniciado');
    });
  })
  .catch((err) => {
    logger.fatal({ err }, 'Failed to initialize database');
    process.exit(1);
  });

export { app };
