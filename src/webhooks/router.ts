import { Router } from 'express';
import type { Request, Response } from 'express';
import { getEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { verifySignature } from './verify.js';
import { parseWebhookPayload } from './parser.js';
import { handleComment } from '../handlers/comment.handler.js';
import { handleMessage } from '../handlers/message.handler.js';
import { handlePostback } from '../handlers/postback.handler.js';
import { handleMention } from '../handlers/mention.handler.js';
import { getFollowStatus } from '../services/instagram.service.js';
import type { MetaWebhookPayload } from '../types/meta.types.js';

export const webhookRouter = Router();

// n8n decide si entrega el recurso o pide el follow primero, pero el token de
// Meta vive aqui, no alla. En vez de abrirle un endpoint y sumarle un salto de
// red a cada mensaje, el dato viaja pegado al propio webhook.
export interface InstabotEnrichment {
  sigue_cuenta: boolean | null;
}

export const __test = { senderOfDirectMessage: (p: MetaWebhookPayload) => senderOfDirectMessage(p) };

function senderOfDirectMessage(payload: MetaWebhookPayload): string | null {
  for (const entry of payload?.entry ?? []) {
    for (const event of entry.messaging ?? []) {
      // Los acuses de lectura, las reacciones y las ediciones llegan sin
      // `message` y llegan a cada rato: preguntarle a Meta por cada uno gasta
      // cuota y retrasa el reenvio sin que n8n vaya a usar la respuesta.
      if (!event.message || event.message.is_echo) continue;
      const senderId = event.sender?.id;
      // Un evento de la propia cuenta no es un lead escribiendo.
      if (senderId && senderId !== entry.id) return senderId;
    }
  }
  return null;
}

async function enrich(
  payload: MetaWebhookPayload,
): Promise<MetaWebhookPayload & { _instabot?: InstabotEnrichment }> {
  const senderId = senderOfDirectMessage(payload);
  if (!senderId) return payload;
  const sigue_cuenta = await getFollowStatus(senderId);
  return { ...payload, _instabot: { sigue_cuenta } };
}

// GET /webhook — Meta verification challenge
webhookRouter.get('/', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'] as string;
  const token = req.query['hub.verify_token'] as string;
  const challenge = req.query['hub.challenge'] as string;

  if (mode === 'subscribe' && token === getEnv().META_VERIFY_TOKEN) {
    logger.info('Webhook verification successful');
    res.status(200).send(challenge);
    return;
  }

  logger.warn({ mode, token }, 'Webhook verification failed');
  res.status(403).send('Forbidden');
});

// POST /webhook — Receive events
webhookRouter.post('/', verifySignature, (req: Request, res: Response) => {
  // Respond 200 immediately to stay within Meta's 5-second window
  res.status(200).send('EVENT_RECEIVED');

  const payload = req.body as MetaWebhookPayload;
  const env = getEnv();

  // Bridge mode: if n8n is configured, forward the raw payload and let n8n own
  // the keyword matching, qualification and responses. Skip internal handlers.
  if (env.N8N_WEBHOOK_URL) {
    const url = env.N8N_WEBHOOK_URL;
    setImmediate(() => {
      enrich(payload)
        .catch(() => payload)
        .then((body) =>
          fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
        )
        .then((r) => {
          if (!r.ok) logger.warn({ status: r.status }, 'n8n forward returned non-OK');
        })
        .catch((err) => logger.error({ err }, 'Error forwarding webhook to n8n'));
    });
    return;
  }

  // Fallback: internal keyword handling (used only when N8N_WEBHOOK_URL is unset)
  setImmediate(() => {
    try {
      const events = parseWebhookPayload(payload);
      logger.info({ eventCount: events.length }, 'Processing webhook events');

      for (const event of events) {
        switch (event.type) {
          case 'comment':
            handleComment(event.data).catch((err) =>
              logger.error({ err, event: event.data }, 'Error handling comment'),
            );
            break;
          case 'message':
            handleMessage(event.data).catch((err) =>
              logger.error({ err }, 'Error handling message'),
            );
            break;
          case 'postback':
            handlePostback(event.data).catch((err) =>
              logger.error({ err }, 'Error handling postback'),
            );
            break;
          case 'mention':
            handleMention(event.data).catch((err) =>
              logger.error({ err }, 'Error handling mention'),
            );
            break;
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error parsing webhook payload');
    }
  });
});
