import { getEnv } from '../config/env.js';
import type { InstagramSendMessageResponse, InstagramUserProfile } from '../types/instagram.types.js';
import type { MessageButton } from '../types/keyword.types.js';
import { logger } from '../utils/logger.js';
import { withRetry } from '../utils/retry.js';

const API_BASE = 'https://graph.instagram.com/v21.0';

// El estado de follow se consulta mientras el lead espera respuesta, asi que
// nunca puede costar mas de lo que tarda una burbuja en salir.
const FOLLOW_LOOKUP_TIMEOUT_MS = 2000;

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

// Devuelve null, no false, cuando el dato no se pudo obtener: la API puede no
// exponer el campo en esta version y un false inventado dejaria al lead sin su
// recurso para siempre. Quien llama trata null como "no se sabe" y entrega.
export async function getFollowStatus(userId: string): Promise<boolean | null> {
  const env = getEnv();

  try {
    const response = await fetch(
      `${API_BASE}/${userId}?fields=is_user_follow_business`,
      {
        headers: { Authorization: `Bearer ${env.INSTAGRAM_PAGE_ACCESS_TOKEN}` },
        signal: AbortSignal.timeout(FOLLOW_LOOKUP_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      const body = await response.text();
      logger.warn({ userId, status: response.status, body }, 'Follow lookup failed');
      return null;
    }
    const data = (await response.json()) as InstagramUserProfile;
    return typeof data.is_user_follow_business === 'boolean'
      ? data.is_user_follow_business
      : null;
  } catch (err) {
    logger.warn({ err, userId }, 'Follow lookup errored');
    return null;
  }
}
