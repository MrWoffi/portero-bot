import { getEnv } from '../config/env.js';
import type { InstagramSendMessageResponse, InstagramUserProfile } from '../types/instagram.types.js';
import type { MessageButton } from '../types/keyword.types.js';
import { logger } from '../utils/logger.js';
import { withRetry } from '../utils/retry.js';

const API_BASE = 'https://graph.instagram.com/v21.0';

// La ficha del lead se consulta mientras el lead espera respuesta, asi que
// nunca puede costar mas de lo que tarda una burbuja en salir.
const LEAD_LOOKUP_TIMEOUT_MS = 2000;

export async function sendTextDM(
  recipientId: string,
  text: string,
): Promise<InstagramSendMessageResponse> {
  const env = getEnv();

  logger.debug({ recipientId }, 'Sending text DM');

  return withRetry<InstagramSendMessageResponse>(() =>
    fetch(`${API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text },
      }),
    }),
  );
}

// Private reply: the only way to open a DM with someone who commented but has
// never messaged us. Meta allows exactly one per comment, within 7 days.
export async function sendPrivateReply(
  commentId: string,
  text: string,
): Promise<InstagramSendMessageResponse> {
  const env = getEnv();

  logger.debug({ commentId }, 'Sending private reply to comment');

  return withRetry<InstagramSendMessageResponse>(() =>
    fetch(`${API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        recipient: { comment_id: commentId },
        message: { text },
      }),
    }),
  );
}

type SendTarget = { id: string } | { comment_id: string };

// Instagram rejects text and an attachment in the same message, so an audio is
// always a message of its own. Works as a private reply too: pass comment_id.
export async function sendAudio(
  target: SendTarget,
  audioUrl: string,
): Promise<InstagramSendMessageResponse> {
  const env = getEnv();

  logger.debug({ target, audioUrl }, 'Sending audio attachment');

  return withRetry<InstagramSendMessageResponse>(() =>
    fetch(`${API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        recipient: target,
        message: { attachment: { type: 'audio', payload: { url: audioUrl } } },
      }),
    }),
  );
}

// Public reply under the comment thread. Different endpoint from private replies.
export async function replyToComment(
  commentId: string,
  text: string,
): Promise<InstagramSendMessageResponse> {
  const env = getEnv();

  logger.debug({ commentId }, 'Replying publicly to comment');

  return withRetry<InstagramSendMessageResponse>(() =>
    fetch(`${API_BASE}/${commentId}/replies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({ message: text }),
    }),
  );
}

// Typing indicator / read receipt. Meta requires this request to carry the
// sender_action and recipient only — no other Send API fields.
export async function sendSenderAction(
  recipientId: string,
  action: 'typing_on' | 'typing_off' | 'mark_seen',
): Promise<InstagramSendMessageResponse> {
  const env = getEnv();

  logger.debug({ recipientId, action }, 'Sending sender action');

  return withRetry<InstagramSendMessageResponse>(() =>
    fetch(`${API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        sender_action: action,
      }),
    }),
  );
}

export async function sendButtonDM(
  recipientId: string,
  text: string,
  buttons: MessageButton[],
): Promise<InstagramSendMessageResponse> {
  const env = getEnv();

  logger.debug({ recipientId, buttonCount: buttons.length }, 'Sending button DM');

  return withRetry<InstagramSendMessageResponse>(() =>
    fetch(`${API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'generic',
              elements: [
                {
                  title: text,
                  buttons: buttons.map((b) => ({
                    type: b.type,
                    title: b.title,
                    url: b.url,
                    payload: b.payload,
                  })),
                },
              ],
            },
          },
        },
      }),
    }),
  );
}

export async function getMediaOwner(mediaId: string): Promise<{ id: string; username: string } | null> {
  const env = getEnv();

  try {
    const response = await fetch(
      `${API_BASE}/${mediaId}?fields=owner{id,username}`,
      {
        headers: {
          Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
        },
      },
    );
    if (!response.ok) {
      logger.warn({ mediaId, status: response.status }, 'Failed to get media owner');
      return null;
    }
    const data = (await response.json()) as { owner?: { id: string; username: string } };
    return data.owner ?? null;
  } catch {
    return null;
  }
}

export async function getUserProfile(userId: string): Promise<InstagramUserProfile> {
  const env = getEnv();

  return withRetry<InstagramUserProfile>(() =>
    fetch(`${API_BASE}/${userId}?fields=id,username,name`, {
      headers: {
        Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}`,
      },
    }),
  );
}

// Lo que se sabe del lead por boca de Meta. Los DM de Instagram NO traen el
// handle — solo llega en el webhook del comentario — asi que todo lead que
// escriba directo al DM se quedaba sin el, y los avisos salian con el numero de
// IGSID pidiendo "abre el DM en Instagram", que es justo lo que ese numero no
// permite hacer. Se pide en la MISMA consulta que ya se hacia por el follow: un
// campo mas en la lista no cuesta ninguna peticion extra.
export interface LeadSnapshot {
  sigue_cuenta: boolean | null;
  username: string | null;
}

// Si esta version de la API no expone `username` para esta cuenta, Meta rechaza
// la peticion ENTERA y con ella se iria tambien el estado de follow, que hoy si
// funciona. Al primer rechazo de ese campo se deja de pedir por lo que queda de
// proceso: se pierde el handle, nunca el gate. Se vuelve a intentar al reiniciar.
let pedirUsername = true;

function rechazoDelCampoUsername(body: string): boolean {
  return /username/i.test(body) && /nonexisting field|\(#100\)|invalid field/i.test(body);
}

export const __test = {
  reiniciarCamposPedidos: (): void => {
    pedirUsername = true;
  },
  pideUsername: (): boolean => pedirUsername,
};

// Devuelve null, no false ni '', cuando el dato no se pudo obtener: la API puede
// no exponer el campo en esta version y un false inventado dejaria al lead sin su
// recurso para siempre. Quien llama trata null como "no se sabe" y entrega.
export async function getLeadSnapshot(userId: string): Promise<LeadSnapshot> {
  const env = getEnv();
  const sinDatos: LeadSnapshot = { sigue_cuenta: null, username: null };

  try {
    const campos = pedirUsername ? 'is_user_follow_business,username' : 'is_user_follow_business';
    const response = await fetch(
      `${API_BASE}/${userId}?fields=${campos}`,
      {
        headers: { Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}` },
        signal: AbortSignal.timeout(LEAD_LOOKUP_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      const body = await response.text();
      if (pedirUsername && rechazoDelCampoUsername(body)) {
        pedirUsername = false;
        logger.error(
          { userId, body },
          'Meta rechazo el campo username. Se deja de pedir: los avisos vuelven a ' +
            'salir con el IGSID pelado, pero el gate de follow sigue funcionando.',
        );
      }
      logger.warn({ userId, status: response.status, body }, 'Lead lookup failed');
      return sinDatos;
    }
    const data = (await response.json()) as InstagramUserProfile;
    const username = typeof data.username === 'string' ? data.username.trim() : '';
    return {
      sigue_cuenta:
        typeof data.is_user_follow_business === 'boolean' ? data.is_user_follow_business : null,
      username: username || null,
    };
  } catch (err) {
    logger.warn({ err, userId }, 'Lead lookup errored');
    return sinDatos;
  }
}

export async function getFollowStatus(userId: string): Promise<boolean | null> {
  return (await getLeadSnapshot(userId)).sigue_cuenta;
}
