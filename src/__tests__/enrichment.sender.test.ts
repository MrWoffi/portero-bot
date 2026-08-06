import { describe, it, expect, beforeAll } from 'vitest';
import type { MetaWebhookPayload } from '../types/meta.types.js';

// Las FORMAS de abajo no estan inventadas: se copiaron de payloads reales que
// Instagram entrego. Un payload que uno mismo construye valida el parser contra
// sus propias suposiciones. Los identificadores si son ficticios a proposito:
// un id real en un test es un dato que viaja a cualquiera que clone el repo.
const CUENTA = '17841400000000000';
const LEAD = '1234567890123456';

function payload(evento: Record<string, unknown>): MetaWebhookPayload {
  return { object: 'instagram', entry: [{ id: CUENTA, time: 1785991226065, messaging: [evento as never] }] };
}

const dmDelLead = payload({
  sender: { id: LEAD },
  recipient: { id: CUENTA },
  timestamp: 1785991225176,
  message: { mid: 'aWdfZ...', text: 'Las citas' },
});

const ecoNuestro = payload({
  sender: { id: CUENTA },
  recipient: { id: LEAD },
  timestamp: 1785991225176,
  message: { mid: 'aWdfZ...', text: 'entiendo. y ese salon?', is_echo: true },
});

const acuseDeLectura = payload({
  sender: { id: LEAD },
  recipient: { id: CUENTA },
  timestamp: 1785991225176,
  read: { mid: 'aWdfZ...' },
});

const edicionDeMensaje = payload({
  sender: { id: LEAD },
  recipient: { id: CUENTA },
  timestamp: 1785991225176,
  message_edit: { mid: 'aWdfZ...' },
});

let senderOfDirectMessage: (p: MetaWebhookPayload) => string | null;

describe('a quien se le consulta el estado de follow', () => {
  beforeAll(async () => {
    process.env.META_APP_SECRET ??= 'test-secret';
    process.env.META_VERIFY_TOKEN ??= 'test-token';
    process.env.INSTAGRAM_PAGE_ACCESS_TOKEN ??= 'test-access-token';
    process.env.INSTAGRAM_PAGE_ID ??= CUENTA;
    process.env.ADMIN_API_KEY ??= 'test-admin-key';
    process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
    const mod = await import('../webhooks/router.js');
    senderOfDirectMessage = mod.__test.senderOfDirectMessage;
  });

  it('un DM del lead si se consulta', () => {
    expect(senderOfDirectMessage(dmDelLead)).toBe(LEAD);
  });

  it('el eco de nuestro propio mensaje no se consulta', () => {
    expect(senderOfDirectMessage(ecoNuestro)).toBeNull();
  });

  // Los acuses llegan cada vez que el lead abre el chat. Consultar a Meta por
  // cada uno gasta cuota y retrasa el reenvio a n8n sin que nadie use el dato.
  it('un acuse de lectura no gasta una consulta', () => {
    expect(senderOfDirectMessage(acuseDeLectura)).toBeNull();
  });

  it('una edicion de mensaje tampoco', () => {
    expect(senderOfDirectMessage(edicionDeMensaje)).toBeNull();
  });

  it('un webhook sin eventos no rompe', () => {
    expect(senderOfDirectMessage({ object: 'instagram', entry: [] })).toBeNull();
  });
});
