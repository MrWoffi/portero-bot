import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { MetaWebhookPayload } from '../types/meta.types.js';

// Meta puede meter varios eventos en un mismo POST. El nodo que lo lee en n8n
// toma entry[0] y dentro messaging[0] o changes[0]: todo lo que no fuera lo
// primero se perdia sin dejar rastro. Aqui se prueba el codigo REAL del router
// (partirEventos, el agrupado y la cola), no una replica: lo unico que se
// sustituye es la red, que es fetch.
//
// Las FORMAS de los payloads son las que entrega Instagram. Los identificadores
// son ficticios a proposito: un id real en un test viaja a cualquiera que clone
// el repo.
const CUENTA = '17841400000000000';
const N8N = 'https://n8n.example.test/webhook/ig-prueba';
const SILENCIO_MS = 6000;

interface Reenvio {
  body: Record<string, unknown>;
}

let partirEventos: (p: MetaWebhookPayload) => MetaWebhookPayload[];
let manejarPost: (req: unknown, res: unknown) => void;
let reenvios: Reenvio[] = [];

// El handler POST vive dentro del Router de express. Se saca de la pila para
// poder invocarlo sin levantar un servidor: asi los temporizadores del test son
// falsos y el silencio de 6 s no cuesta 6 s de reloj.
function sacarManejadorPost(router: unknown): (req: unknown, res: unknown) => void {
  const capas = (router as { stack?: Array<Record<string, never>> }).stack ?? [];
  for (const capa of capas) {
    const ruta = (capa as unknown as { route?: { methods?: Record<string, boolean>; stack?: Array<{ handle: unknown }> } }).route;
    if (!ruta?.methods?.post || !ruta.stack?.length) continue;
    const ultimo = ruta.stack[ruta.stack.length - 1];
    return ultimo.handle as (req: unknown, res: unknown) => void;
  }
  throw new Error('No se encontro el handler POST del webhook en el Router');
}

const respuestaFalsa = () => {
  const r: Record<string, unknown> = {};
  r.status = () => r;
  r.send = () => r;
  return r;
};

// Perfil que devuelve Meta por cada lead. Sirve para comprobar que el
// enriquecimiento se calcula para el remitente de CADA evento y no para el del
// primero del lote.
const PERFILES: Record<string, { is_user_follow_business: boolean; username: string }> = {};

beforeAll(async () => {
  process.env.META_APP_SECRET ??= 'test-secret';
  process.env.META_VERIFY_TOKEN ??= 'test-token';
  process.env.INSTAGRAM_PAGE_ACCESS_TOKEN ??= 'test-access-token';
  process.env.INSTAGRAM_PAGE_ID ??= CUENTA;
  process.env.ADMIN_API_KEY ??= 'test-admin-key';
  process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
  process.env.N8N_WEBHOOK_URL = N8N;

  const { loadEnv } = await import('../config/env.js');
  loadEnv();

  const mod = await import('../webhooks/router.js');
  partirEventos = mod.__test.partirEventos;
  manejarPost = sacarManejadorPost(mod.webhookRouter);
});

beforeEach(() => {
  vi.useFakeTimers();
  reenvios = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      // Consulta de perfil a Meta (la que hace el enriquecimiento).
      if (String(url).includes('graph.instagram.com')) {
        const id = String(url).split('/').pop()?.split('?')[0] ?? '';
        const perfil = PERFILES[id] ?? {};
        return new Response(JSON.stringify(perfil), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // Reenvio a n8n.
      if (String(url) === N8N) {
        reenvios.push({ body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response('ok', { status: 200 });
      }
      throw new Error('URL inesperada en el test: ' + url);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function reposar(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

const recibir = (p: MetaWebhookPayload) => manejarPost({ body: p }, respuestaFalsa());

// --- payloads -------------------------------------------------------------

const eventoDm = (leadId: string, texto: string) => ({
  sender: { id: leadId },
  recipient: { id: CUENTA },
  timestamp: 1786000000000,
  message: { mid: `mid_${leadId}_${texto.replace(/\s/g, '_')}`, text: texto },
});

const cambioComentario = (autorId: string, username: string, texto: string, commentId: string) => ({
  field: 'comments',
  value: {
    from: { id: autorId, username },
    media: { id: 'media_abc', media_product_type: 'FEED' },
    id: commentId,
    text: texto,
    timestamp: '2026-08-07T12:00:00+0000',
  },
});

const sobre = (entradas: unknown[]): MetaWebhookPayload =>
  ({ object: 'instagram', entry: entradas } as unknown as MetaWebhookPayload);

const entrada = (contenido: Record<string, unknown>) => ({
  id: CUENTA,
  time: 1786000000000,
  ...contenido,
});

// Lee el cuerpo reenviado EXACTAMENTE como lo lee el nodo `Leer webhook` de
// n8n: entry[0], y dentro messaging[0] o changes[0]. Si en un cuerpo viajara
// mas de un evento, esta funcion veria solo el primero — que es el fallo que
// se esta corrigiendo.
function comoLoLeeN8n(body: Record<string, unknown>) {
  const entry = ((body?.entry as unknown[]) ?? [])[0] as Record<string, never> | undefined;
  const msg = ((entry?.messaging as unknown[]) ?? [])[0] as
    | { sender?: { id?: string }; message?: { text?: string } }
    | undefined;
  const ch = ((entry?.changes as unknown[]) ?? [])[0] as
    | { field?: string; value?: { from?: { id?: string; username?: string }; text?: string; id?: string } }
    | undefined;
  const enr = body?._instabot as { sigue_cuenta?: boolean | null; username?: string | null } | undefined;
  if (msg) {
    return { origen: 'dm', sender_id: msg.sender?.id ?? '', text: msg.message?.text ?? '', enr };
  }
  if (ch?.field === 'comments') {
    return {
      origen: 'comentario',
      sender_id: ch.value?.from?.id ?? '',
      text: ch.value?.text ?? '',
      comment_id: ch.value?.id ?? '',
      enr,
    };
  }
  return null;
}

// ==========================================================================
describe('partir un POST con varios eventos', () => {
  it('dos comentarios distintos se abren en dos cuerpos', () => {
    const p = sobre([
      entrada({
        changes: [
          cambioComentario('leadA', 'ana', 'PORTERO', 'c_1'),
          cambioComentario('leadB', 'beto', 'PORTERO', 'c_2'),
        ],
      }),
    ]);

    const partes = partirEventos(p);
    expect(partes).toHaveLength(2);
    expect(partes.map((x) => comoLoLeeN8n(x as never)?.comment_id)).toEqual(['c_1', 'c_2']);
    expect(partes.map((x) => comoLoLeeN8n(x as never)?.sender_id)).toEqual(['leadA', 'leadB']);
  });

  it('un comentario y un DM de personas distintas se abren en dos cuerpos', () => {
    const p = sobre([
      entrada({ messaging: [eventoDm('leadDM', 'hola, me interesa')] }),
      entrada({ changes: [cambioComentario('leadCom', 'carla', 'PORTERO', 'c_9')] }),
    ]);

    const partes = partirEventos(p);
    expect(partes).toHaveLength(2);
    const leidos = partes.map((x) => comoLoLeeN8n(x as never));
    expect(leidos[0]).toMatchObject({ origen: 'dm', sender_id: 'leadDM' });
    expect(leidos[1]).toMatchObject({ origen: 'comentario', sender_id: 'leadCom' });
  });

  it('dos DM de leads distintos en el mismo POST se abren en dos cuerpos', () => {
    const p = sobre([
      entrada({ messaging: [eventoDm('leadX', 'cuanto cuesta'), eventoDm('leadY', 'me sirve?')] }),
    ]);

    const partes = partirEventos(p);
    expect(partes).toHaveLength(2);
    expect(partes.map((x) => comoLoLeeN8n(x as never)?.sender_id)).toEqual(['leadX', 'leadY']);
    expect(partes.map((x) => comoLoLeeN8n(x as never)?.text)).toEqual(['cuanto cuesta', 'me sirve?']);
  });

  // El caso del 99% de los dias. Tiene que salir el MISMO objeto, no una copia:
  // asi el camino normal no cambia en nada.
  it('un POST con un solo evento sale tal cual, sin copiarse', () => {
    const p = sobre([entrada({ messaging: [eventoDm('leadSolo', 'hola')] })]);
    const partes = partirEventos(p);
    expect(partes).toHaveLength(1);
    expect(partes[0]).toBe(p);
  });

  it('cada parte conserva el sobre: object, entry.id y entry.time', () => {
    const p = sobre([
      entrada({ messaging: [eventoDm('leadX', 'uno'), eventoDm('leadY', 'dos')] }),
    ]);
    for (const parte of partirEventos(p)) {
      expect(parte.object).toBe('instagram');
      expect(parte.entry[0].id).toBe(CUENTA);
      expect(parte.entry[0].time).toBe(1786000000000);
    }
  });

  // entry.id es lo que n8n usa para decidir si el evento es de la cuenta: si se
  // perdiera, el flujo descartaria TODO. Por eso no se reutiliza
  // parseWebhookPayload, que devuelve el evento sin sobre.
  it('un cuerpo sin eventos reconocibles sale como llego', () => {
    const raro = { object: 'instagram', entry: [{ id: CUENTA, time: 1 }] } as MetaWebhookPayload;
    expect(partirEventos(raro)).toEqual([raro]);
    const vacio = { object: 'instagram' } as MetaWebhookPayload;
    expect(partirEventos(vacio)).toEqual([vacio]);
  });
});

// ==========================================================================
describe('el router reenvia cada evento por su cuenta', () => {
  it('dos comentarios en un POST llegan a n8n como dos eventos completos', async () => {
    PERFILES.comA = { is_user_follow_business: true, username: 'ana' };
    recibir(
      sobre([
        entrada({
          changes: [
            cambioComentario('comA', 'ana', 'PORTERO', 'cc_1'),
            cambioComentario('comB', 'beto', 'PORTERO', 'cc_2'),
          ],
        }),
      ]),
    );
    await reposar();

    expect(reenvios).toHaveLength(2);
    const leidos = reenvios.map((r) => comoLoLeeN8n(r.body));
    expect(leidos.map((l) => l?.comment_id).sort()).toEqual(['cc_1', 'cc_2']);
    expect(leidos.map((l) => l?.sender_id).sort()).toEqual(['comA', 'comB']);
  });

  // Antes del parche este payload perdia el comentario: el DM mandaba, todo el
  // cuerpo se quedaba esperando el silencio y el comentario salia tarde o no
  // salia. Ahora el comentario no espera y el DM si.
  it('un comentario y un DM: el comentario sale ya, el DM espera el silencio', async () => {
    PERFILES.dm1 = { is_user_follow_business: true, username: 'lead_dm1' };
    recibir(
      sobre([
        entrada({ messaging: [eventoDm('dm1', 'hola, me interesa')] }),
        entrada({ changes: [cambioComentario('com1', 'carla', 'PORTERO', 'cc_9')] }),
      ]),
    );
    await reposar();

    expect(reenvios).toHaveLength(1);
    expect(comoLoLeeN8n(reenvios[0].body)).toMatchObject({
      origen: 'comentario',
      sender_id: 'com1',
      comment_id: 'cc_9',
    });

    await reposar(SILENCIO_MS + 100);
    expect(reenvios).toHaveLength(2);
    expect(comoLoLeeN8n(reenvios[1].body)).toMatchObject({ origen: 'dm', sender_id: 'dm1' });
  });

  // Lo que se perdia entero: el segundo lead nunca recibia respuesta. Ademas
  // cada uno viaja con SU enriquecimiento, no con el del primero.
  it('dos DM de leads distintos: dos reenvios, cada uno con su texto y su ficha', async () => {
    PERFILES.leadUno = { is_user_follow_business: true, username: 'lead_uno' };
    PERFILES.leadDos = { is_user_follow_business: false, username: 'lead_dos' };

    recibir(
      sobre([
        entrada({
          messaging: [eventoDm('leadUno', 'tengo un salon'), eventoDm('leadDos', 'yo vendo cursos')],
        }),
      ]),
    );
    await reposar(SILENCIO_MS + 100);

    expect(reenvios).toHaveLength(2);
    const porLead = Object.fromEntries(
      reenvios.map((r) => {
        const l = comoLoLeeN8n(r.body);
        return [l?.sender_id, l];
      }),
    );
    expect(porLead.leadUno).toMatchObject({ text: 'tengo un salon' });
    expect(porLead.leadDos).toMatchObject({ text: 'yo vendo cursos' });
    expect(porLead.leadUno.enr).toEqual({ sigue_cuenta: true, username: 'lead_uno' });
    expect(porLead.leadDos.enr).toEqual({ sigue_cuenta: false, username: 'lead_dos' });
  });

  it('el caso normal de un solo DM sigue agrupandose igual', async () => {
    PERFILES.normal1 = { is_user_follow_business: true, username: 'normal_uno' };

    recibir(sobre([entrada({ messaging: [eventoDm('normal1', 'hola')] })]));
    await reposar(2000);
    recibir(sobre([entrada({ messaging: [eventoDm('normal1', 'sigo ahi')] })]));
    await reposar(SILENCIO_MS + 100);

    expect(reenvios).toHaveLength(1);
    expect(comoLoLeeN8n(reenvios[0].body)).toMatchObject({
      origen: 'dm',
      sender_id: 'normal1',
      text: 'hola\nsigo ahi',
    });
  });

  // Dos burbujas del MISMO lead dentro de un POST: partirlas no puede volverlas
  // dos turnos. Cada una entra al agrupado con la misma clave y se juntan.
  it('dos burbujas del mismo lead en un POST siguen siendo un solo turno', async () => {
    PERFILES.mismo1 = { is_user_follow_business: true, username: 'mismo_uno' };

    recibir(
      sobre([
        entrada({ messaging: [eventoDm('mismo1', 'tengo un salon'), eventoDm('mismo1', 'de belleza')] }),
      ]),
    );
    await reposar(SILENCIO_MS + 100);

    expect(reenvios).toHaveLength(1);
    expect(comoLoLeeN8n(reenvios[0].body)).toMatchObject({
      sender_id: 'mismo1',
      text: 'tengo un salon\nde belleza',
    });
  });
});
