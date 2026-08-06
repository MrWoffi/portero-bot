import type { MetaMessagingEvent } from '../types/meta.types.js';
import { logger } from '../utils/logger.js';
import { getLeadByIgUserId, setLeadEmail, setLeadStatus, upsertLead } from '../services/lead.service.js';
import { logDM } from '../services/dmlog.service.js';
import { sendTextDM, sendButtonDM, getUserProfile } from '../services/instagram.service.js';
import { getKeywordRules, matchKeyword } from '../services/keyword.service.js';
import { isOnCooldown, isRateLimited, recordTrigger } from '../services/cooldown.service.js';
import { renderTemplate } from '../utils/templates.js';
import { getEnv } from '../config/env.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function handleMessage(event: MetaMessagingEvent): Promise<void> {
  const senderId = event.sender.id;
  const text = event.message?.text?.trim();
  const mid = event.message?.mid;

  logger.info({ senderId, text, mid }, 'Received DM');

  // Log inbound message
  logDM({
    igUserId: senderId,
    direction: 'inbound',
    messageType: 'text',
    content: text,
  }).catch((err) => logger.error({ err }, 'Failed to log inbound DM'));

  if (!text) return;

  try {
    const lead = await getLeadByIgUserId(senderId);

    // 1. Email collection flow — but if text matches a keyword, handle as keyword instead
    if (lead && (lead.status === 'email_pending' || lead.status === 'email_confirming' || lead.status === 'email_reminded')) {
      const keywordMatch = matchKeyword(text);
      if (keywordMatch) {
        await handleKeywordDM(senderId, keywordMatch, lead);
        return;
      }
      await handleEmailCollection(senderId, text, lead);
      return;
    }

    // 2. Keyword matching (ice breakers, manual keyword DMs)
    const rule = matchKeyword(text);
    if (rule) {
      await handleKeywordDM(senderId, rule, lead);
      return;
    }

    // 3. No keyword match — do nothing. This is a normal conversation with the human.
    logger.debug({ senderId, text }, 'No keyword match, ignoring message');
  } catch (err) {
    logger.error({ err, senderId }, 'Error handling message');
  }
}

async function handleEmailCollection(
  senderId: string,
  text: string,
  lead: NonNullable<Awaited<ReturnType<typeof getLeadByIgUserId>>>,
): Promise<void> {
  if (EMAIL_REGEX.test(text)) {
    // Valid email — save it
    await setLeadEmail(senderId, text);

    // Send the followUp resource for their keyword
    const rule = getKeywordRules().find((r) => r.id === lead.keyword_id);

    if (rule?.followUp) {
      if (rule.followUp.type === 'button' && rule.followUp.buttons?.length) {
        await sendButtonDM(senderId, rule.followUp.text, rule.followUp.buttons);
      } else {
        await sendTextDM(senderId, rule.followUp.text);
      }

      logDM({
        igUserId: senderId,
        direction: 'outbound',
        messageType: 'followup',
        keywordId: rule.id,
        content: rule.followUp.text,
      }).catch(() => {});
    } else {
      await sendTextDM(senderId, 'Genial, ya quedo guardado tu email! Te vamos a enviar info pronto.');
    }

    // El correo se guarda, no se envia. Portero entrega por mensaje directo:
    // montar un remitente verificado es una pieza mas que puede fallar y no
    // aporta nada a la entrega.
    await setLeadStatus(senderId, 'email_collected');

    logger.info({ senderId, email: text, keywordId: lead.keyword_id }, 'Email collected, followUp sent');
  } else {
    // Not a valid email — ask again
    await sendTextDM(senderId, 'Hmm, no parece un email valido. Podes enviarmelo de nuevo?');
  }
}

async function handleKeywordDM(
  senderId: string,
  rule: NonNullable<ReturnType<typeof matchKeyword>>,
  existingLead: Awaited<ReturnType<typeof getLeadByIgUserId>>,
): Promise<void> {
  // Rate limit & cooldown checks
  if (isRateLimited(senderId)) {
    logger.warn({ senderId }, 'User rate limited (max DMs/hour)');
    return;
  }
  if (isOnCooldown(senderId, rule.id, rule.cooldownMinutes)) {
    logger.info({ senderId, ruleId: rule.id }, 'Skipped — user on cooldown');
    return;
  }

  // Get username
  let username = existingLead?.ig_username;
  if (!username) {
    try {
      const profile = await getUserProfile(senderId);
      username = profile.username;
    } catch {
      username = 'amigo';
    }
  }

  // Upsert lead
  try {
    await upsertLead({
      igUserId: senderId,
      igUsername: username,
      source: 'dm',
      keywordId: rule.id,
    });
  } catch (err) {
    logger.error({ err, senderId }, 'Failed to upsert lead (continuing with DM)');
  }

  // Send keyword response
  const renderedText = renderTemplate(rule.response.text, { username });
  if (rule.response.type === 'button' && rule.response.buttons?.length) {
    await sendButtonDM(senderId, renderedText, rule.response.buttons);
  } else {
    await sendTextDM(senderId, renderedText);
  }

  // Record trigger & log
  recordTrigger(senderId, rule.id);
  logDM({
    igUserId: senderId,
    direction: 'outbound',
    messageType: rule.response.type,
    keywordId: rule.id,
    content: renderedText,
  }).catch((err) => logger.error({ err }, 'Failed to log DM'));

  // If askEmail, the response already has a postback button.
  // The postback handler will take over when the user clicks it.

  logger.info({ senderId, ruleId: rule.id }, 'Keyword DM sent successfully');
}
