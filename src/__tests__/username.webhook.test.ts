import { describe, it, expect, beforeAll, vi } from 'vitest';
import type { MetaWebhookPayload } from '../types/meta.types.js';

// Que el servicio devuelva el handle no sirve de nada si el enriquecimiento lo
// tira por el camino — que es exactamente lo que le pasaba al handle hasta hoy.
// Aqui se fija que el dato llega hasta el cuerpo que se le reenvia a n8n.
vi.mock('../services/instagram.service.js', () => ({
  getLeadSnapshot: vi.fn(),
}));

const CUENTA = '17841400000000000';
const LEAD = '1234567890123456';

const dmDelLead = {
  object: 'instagram',
  entry: [
    {
      id: CUENTA,
      time: 1785991226065,
      messaging: [
        {
          sender: { id: LEAD },
          recipient: { id: CUENTA },
          timestamp: 1785991225176,
          message: { mid: 'aWdfZ...', text: 'PORTERO' },
        },
      ],
    },
  ],
} as unknown as MetaWebhookPayload;

const acuseDeLectura = {
  object: 'instagram',
  entry: [
    {
      id: CUENTA,
      time: 1785991226065,
      messaging: [{ sender: { id: LEAD }, recipient: { id: CUENTA }, read: { mid: 'aWdfZ...' } }],
    },
  ],
} as unknown as MetaWebhookPayload;

type Enriquecido = MetaWebhookPayload & {
  _instabot?: { sigue_cuenta: boolean | null; username: string | null };
};

describe('el username llega pegado al webhook que se reenvia a n8n', () => {
  let enrich: (p: MetaWebhookPayload) => Promise<Enriquecido>;
  let ficha: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    process.env.META_APP_SECRET ??= 'test-secret';
    process.env.META_VERIFY_TOKEN ??= 'test-token';
    process.env.INSTAGRAM_PAGE_ACCESS_TOKEN ??= 'test-access-token';
    process.env.INSTAGRAM_PAGE_ID ??= CUENTA;
    process.env.ADMIN_API_KEY ??= 'test-admin-key';
    process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';

    const servicio = await import('../services/instagram.service.js');
    ficha = servicio.getLeadSnapshot as unknown as ReturnType<typeof vi.fn>;
    const router = await import('../webhooks/router.js');
    enrich = router.__test.enrich as unknown as typeof enrich;
  });

  it('el handle sale en _instabot junto al estado de follow', async () => {
    ficha.mockResolvedValue({ sigue_cuenta: true, username: 'salon.lima' });
    const salida = await enrich(dmDelLead);
    expect(salida._instabot).toEqual({ sigue_cuenta: true, username: 'salon.lima' });
  });

  it('sin handle, el evento se reenvia igual y sigue_cuenta no se pierde', async () => {
    ficha.mockResolvedValue({ sigue_cuenta: false, username: null });
    const salida = await enrich(dmDelLead);
    expect(salida._instabot).toEqual({ sigue_cuenta: false, username: null });
  });

  it('si la consulta a Meta falla, el evento se reenvia con los dos en null', async () => {
    ficha.mockResolvedValue({ sigue_cuenta: null, username: null });
    const salida = await enrich(dmDelLead);
    expect(salida._instabot).toEqual({ sigue_cuenta: null, username: null });
  });

  it('el evento original no se pierde al enriquecerlo', async () => {
    ficha.mockResolvedValue({ sigue_cuenta: true, username: 'salon.lima' });
    const salida = await enrich(dmDelLead);
    expect(salida.entry?.[0]?.messaging?.[0]?.message?.text).toBe('PORTERO');
  });

  // Un acuse de lectura no gasta consulta: el payload sale tal como llego.
  // Fijarlo aqui evita que el cambio de campos reabra ese gasto por descuido.
  it('un acuse de lectura no consulta a Meta ni agrega nada', async () => {
    ficha.mockClear();
    const salida = await enrich(acuseDeLectura);
    expect(salida._instabot).toBeUndefined();
    expect(ficha).not.toHaveBeenCalled();
  });
});
