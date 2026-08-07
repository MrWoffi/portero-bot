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
import { getLeadSnapshot } from '../services/instagram.service.js';
import type { MetaWebhookPayload } from '../types/meta.types.js';

export const webhookRouter = Router();

// n8n decide si entrega el recurso o pide el follow primero, pero el token de
// Meta vive aqui, no alla. En vez de abrirle un endpoint y sumarle un salto de
// red a cada mensaje, el dato viaja pegado al propio webhook.
// `username` viaja por el mismo camino y en la misma consulta: los DM de
// Instagram no lo traen, y sin el la ficha del lead queda con un IGSID que no
// sirve para abrir la conversacion a mano.
export interface InstabotEnrichment {
  sigue_cuenta: boolean | null;
  username: string | null;
}

export const __test = {
  senderOfDirectMessage: (p: MetaWebhookPayload) => senderOfDirectMessage(p),
  partirEventos: (p: MetaWebhookPayload) => partirEventos(p),
  enrich: (p: MetaWebhookPayload) => enrich(p),
};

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

// ---------------------------------------------------------------------------
// AGRUPADO DE BURBUJAS
// La gente escribe en Instagram como habla: "tengo un salon" / "de belleza" /
// "en Lima", tres burbujas en diez segundos. Cada una llegaba como un turno
// completo del embudo, asi que un lead gastaba tres de sus cinco turnos en una
// sola frase y el modelo respondia a un fragmento sin sentido.
// Se espera un silencio corto y se manda todo junto, como un solo mensaje.
// ---------------------------------------------------------------------------
const SILENCIO_MS = 6000;

interface Burbujas {
  textos: string[];
  ultimo: MetaWebhookPayload;
  temporizador: NodeJS.Timeout;
}
const enEspera = new Map<string, Burbujas>();

// Texto del primer evento de DM del payload, o null si no es un DM de texto.
function textoDeDm(p: MetaWebhookPayload): string | null {
  for (const entry of p?.entry ?? []) {
    for (const ev of entry.messaging ?? []) {
      const m = ev.message;
      if (!m || m.is_echo) continue;
      if (Array.isArray(m.attachments) && m.attachments.length) return null;
      const t = String(m.text ?? '').trim();
      if (t) return t;
    }
  }
  return null;
}

function conTexto(p: MetaWebhookPayload, texto: string): MetaWebhookPayload {
  const copia = JSON.parse(JSON.stringify(p)) as MetaWebhookPayload;
  for (const entry of copia.entry ?? []) {
    for (const ev of entry.messaging ?? []) {
      if (ev.message && !ev.message.is_echo && String(ev.message.text ?? '').trim()) {
        ev.message.text = texto;
        return copia;
      }
    }
  }
  return copia;
}

// Vacia el buffer de un remitente y devuelve el payload con todo junto.
function vaciar(clave: string): MetaWebhookPayload | null {
  const b = enEspera.get(clave);
  if (!b) return null;
  clearTimeout(b.temporizador);
  enEspera.delete(clave);
  return conTexto(b.ultimo, b.textos.join('\n'));
}

// Una cola por remitente. El valor es la promesa del ultimo evento encolado de
// ese lead; el siguiente se engancha detras. Se limpia sola cuando la cadena
// termina, asi que no crece con el tiempo.
const colas = new Map<string, Promise<unknown>>();

function encolar<T>(clave: string, tarea: () => Promise<T>): Promise<T | null> {
  const anterior = colas.get(clave) ?? Promise.resolve();
  const actual = anterior.then(tarea, tarea).catch((err) => {
    logger.error({ err, clave }, 'Error reenviando el evento a n8n');
    return null;
  });
  colas.set(clave, actual);
  void actual.finally(() => {
    if (colas.get(clave) === actual) colas.delete(clave);
  });
  return actual as Promise<T | null>;
}

// Meta exige responder en menos de 5 s, asi que el 200 sale antes de reenviar:
// si n8n no contesta, ese evento no se vuelve a recibir nunca. Meta no
// reintenta lo que ya confirmamos. Tres intentos con espera creciente cubren el
// caso real, que es un reinicio o un pico de n8n de unos segundos.
const ESPERAS_MS = [1000, 4000];

async function reenviarConReintento(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<globalThis.Response | null> {
  let ultimo: globalThis.Response | null = null;
  for (let intento = 0; intento <= ESPERAS_MS.length; intento++) {
    try {
      const r = await fetch(url, { method: 'POST', headers, body });
      // Un rechazo por credenciales no se reintenta: no va a cambiar.
      if (r.ok || r.status === 401 || r.status === 403) return r;
      ultimo = r;
    } catch (err) {
      logger.warn({ err, intento }, 'Fallo el reenvio a n8n, se reintenta');
    }
    if (intento < ESPERAS_MS.length) {
      await new Promise((s) => setTimeout(s, ESPERAS_MS[intento]));
    }
  }
  logger.error(
    { intentos: ESPERAS_MS.length + 1 },
    'n8n no acepto el evento despues de todos los reintentos. Ese mensaje del ' +
      'lead se perdio: Meta ya recibio el 200 y no lo reenvia.',
  );
  return ultimo;
}

async function enrich(
  payload: MetaWebhookPayload,
): Promise<MetaWebhookPayload & { _instabot?: InstabotEnrichment }> {
  const senderId = senderOfDirectMessage(payload);
  if (!senderId) return payload;
  const { sigue_cuenta, username } = await getLeadSnapshot(senderId);
  return { ...payload, _instabot: { sigue_cuenta, username } };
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
    // Un POST de Meta puede traer varios eventos. Cada uno sale en su propia
    // peticion y con la clave de SU remitente: el agrupado y la cola son por
    // lead, y usar la del primero encolaria al segundo detras de un lead que
    // no es el suyo, o juntaria su texto con el de otro.
    for (const evento of partirEventos(payload)) procesarEvento(evento, url, env);
    return;
  }

  // Fallback: internal keyword handling (used only when N8N_WEBHOOK_URL is unset)
  manejarInterno(payload);
});

// ---------------------------------------------------------------------------
// UN POST DE META, VARIOS EVENTOS
// Meta agrupa: dos comentarios de la misma publicacion, o un comentario y un DM
// de personas distintas, pueden llegar en el mismo cuerpo. El nodo que lo lee en
// n8n toma entry[0] y dentro messaging[0] o changes[0], asi que todo lo que no
// fuera lo primero se perdia sin dejar rastro: sin error, la ejecucion en verde
// y un lead que nunca recibe respuesta.
// Se abre aqui y no en n8n porque alla el flujo entero direcciona al lead con
// $('...').first(): un segundo item no se perderia, se confundiria, y la
// respuesta del segundo lead saldria hacia el primero.
// No se reutiliza parseWebhookPayload: ese devuelve el evento pelado, sin el
// sobre. n8n necesita entry.id para saber si el evento es de esta cuenta (sin
// el descarta TODO) y necesita los tipos que ese parser tira, como los echo con
// los que se detecta que el dueno de la cuenta esta escribiendo a mano.
// ---------------------------------------------------------------------------
function partirEventos(payload: MetaWebhookPayload): MetaWebhookPayload[] {
  if (!Array.isArray(payload?.entry)) return [payload];

  const sueltos: MetaWebhookPayload[] = [];
  for (const entry of payload.entry) {
    if (!entry) continue;
    const { messaging, changes, ...sobre } = entry;
    for (const ev of Array.isArray(messaging) ? messaging : []) {
      sueltos.push({ ...payload, entry: [{ ...sobre, messaging: [ev] }] });
    }
    for (const ch of Array.isArray(changes) ? changes : []) {
      sueltos.push({ ...payload, entry: [{ ...sobre, changes: [ch] }] });
    }
  }

  // Un solo evento es el caso de siempre: sale el cuerpo original tal cual, sin
  // copiar, para que el camino normal no cambie en nada. Si no se reconocio
  // ninguno (un acuse suelto, un campo que todavia no leemos) tambien sale como
  // llego: partir nunca puede entregar menos de lo que entro.
  return sueltos.length > 1 ? sueltos : [payload];
}

// Un evento: su agrupado y su cola, con la clave de SU remitente.
function procesarEvento(
  payload: MetaWebhookPayload,
  url: string,
  env: ReturnType<typeof getEnv>,
): void {
  // Se encola por remitente. Antes cada evento salia por su cuenta con
  // setImmediate, asi que dos mensajes seguidos del mismo lead ("hola" y
  // "PORTERO" un segundo despues) corrian a la vez y podian llegarle a n8n
  // invertidos: el flujo leia la ficha antes de que existiera y trataba al
  // mismo lead como primer contacto dos veces. Encolar solo por remitente
  // deja que leads distintos sigan avanzando en paralelo.
  const remitente = senderOfDirectMessage(payload);
  const texto = remitente ? textoDeDm(payload) : null;

  // Un comentario no se agrupa nunca: cada uno tiene su propia respuesta
  // privada, que Instagram permite UNA sola vez. Un adjunto tampoco se puede
  // concatenar, asi que vacia lo que hubiera y sale detras.
  if (remitente && texto !== null) {
    const previo = enEspera.get(remitente);
    if (previo) clearTimeout(previo.temporizador);
    const textos = previo ? [...previo.textos, texto] : [texto];
    enEspera.set(remitente, {
      textos,
      ultimo: payload,
      temporizador: setTimeout(() => {
        const junto = vaciar(remitente);
        if (junto) reenviar(remitente, junto, url, env);
      }, SILENCIO_MS),
    });
    return;
  }
  const pendiente = remitente ? vaciar(remitente) : null;
  if (pendiente) reenviar(remitente as string, pendiente, url, env);
  reenviar(remitente ?? 'sin-remitente', payload, url, env);
}

function reenviar(clave: string, payload: MetaWebhookPayload, url: string, env: ReturnType<typeof getEnv>): void {
  void encolar(clave, async () => {
      const body = await enrich(payload).catch(() => payload);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      // La ruta del webhook viaja en cada peticion y no es una credencial.
      // Con el secreto puesto, n8n puede rechazar cualquier cuerpo que no
      // venga de aqui.
      if (env.N8N_WEBHOOK_SECRET) headers['x-portero-secret'] = env.N8N_WEBHOOK_SECRET;
      return reenviarConReintento(url, headers, JSON.stringify(body));
    }).then((r) => {
      if (!r) return;
      // Un 401 o 403 significa que el secreto de los dos lados no coincide: el
      // embudo esta recibiendo cero eventos y nada mas lo delata.
      if (r.status === 401 || r.status === 403) {
        logger.error(
          { status: r.status },
          'n8n RECHAZO el evento. El secreto del bot y el del webhook de n8n no ' +
            'coinciden: el embudo no esta recibiendo nada.',
        );
      } else if (!r.ok) {
        logger.warn({ status: r.status }, 'n8n forward returned non-OK');
      }
    });
}

// Solo se usa cuando N8N_WEBHOOK_URL no esta puesta: el bot atiende con sus
// propias respuestas de keywords.json y el embudo no participa.
function manejarInterno(payload: MetaWebhookPayload): void {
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
}
