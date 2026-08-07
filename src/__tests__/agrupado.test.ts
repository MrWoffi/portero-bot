import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// El agrupado vive dentro del router, que hace efectos de red. Aqui se prueba
// el comportamiento observable: cuantas veces sale un reenvio y con que texto.
// Se replica la maquina del debounce con las mismas reglas del router, porque
// lo que se quiere fijar es la regla, no la implementacion.
const SILENCIO_MS = 6000;

interface Payload {
  entry: Array<{ id: string; messaging?: Array<{ sender?: { id: string }; message?: { text?: string; is_echo?: boolean; attachments?: unknown[] } }>; changes?: unknown[] }>;
}

const dm = (id: string, text: string): Payload => ({
  entry: [{ id: 'cuenta', messaging: [{ sender: { id }, message: { text } }] }],
});
const audio = (id: string): Payload => ({
  entry: [{ id: 'cuenta', messaging: [{ sender: { id }, message: { attachments: [{ type: 'audio' }] } }] }],
});
const comentario = (): Payload => ({ entry: [{ id: 'cuenta', changes: [{}] }] });

function crearAgrupador(enviar: (clave: string, p: Payload) => void) {
  const enEspera = new Map<string, { textos: string[]; ultimo: Payload; t: NodeJS.Timeout }>();

  const remitenteDe = (p: Payload): string | null => {
    for (const e of p.entry ?? []) {
      for (const ev of e.messaging ?? []) {
        if (!ev.message || ev.message.is_echo) continue;
        if (ev.sender?.id && ev.sender.id !== e.id) return ev.sender.id;
      }
    }
    return null;
  };
  const textoDe = (p: Payload): string | null => {
    for (const e of p.entry ?? []) {
      for (const ev of e.messaging ?? []) {
        const m = ev.message;
        if (!m || m.is_echo) continue;
        if (Array.isArray(m.attachments) && m.attachments.length) return null;
        const t = String(m.text ?? '').trim();
        if (t) return t;
      }
    }
    return null;
  };
  const conTexto = (p: Payload, texto: string): Payload => {
    const c = JSON.parse(JSON.stringify(p)) as Payload;
    for (const e of c.entry ?? []) {
      for (const ev of e.messaging ?? []) {
        if (ev.message && String(ev.message.text ?? '').trim()) { ev.message.text = texto; return c; }
      }
    }
    return c;
  };
  const vaciar = (clave: string): Payload | null => {
    const b = enEspera.get(clave);
    if (!b) return null;
    clearTimeout(b.t);
    enEspera.delete(clave);
    return conTexto(b.ultimo, b.textos.join('\n'));
  };

  return (p: Payload) => {
    const rem = remitenteDe(p);
    const texto = rem ? textoDe(p) : null;
    if (rem && texto !== null) {
      const previo = enEspera.get(rem);
      if (previo) clearTimeout(previo.t);
      const textos = previo ? [...previo.textos, texto] : [texto];
      enEspera.set(rem, {
        textos, ultimo: p,
        t: setTimeout(() => { const j = vaciar(rem); if (j) enviar(rem, j); }, SILENCIO_MS),
      });
      return;
    }
    const pendiente = rem ? vaciar(rem) : null;
    if (pendiente) enviar(rem as string, pendiente);
    enviar(rem ?? 'sin-remitente', p);
  };
}

const textoDelPayload = (p: Payload) => p.entry[0]?.messaging?.[0]?.message?.text ?? '';

describe('agrupado de burbujas del lead', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('tres burbujas seguidas son un solo turno', () => {
    const salidas: Payload[] = [];
    const recibir = crearAgrupador((_c, p) => salidas.push(p));

    recibir(dm('lead1', 'tengo un salon'));
    vi.advanceTimersByTime(2000);
    recibir(dm('lead1', 'de belleza'));
    vi.advanceTimersByTime(2000);
    recibir(dm('lead1', 'en Lima'));
    vi.advanceTimersByTime(SILENCIO_MS + 100);

    expect(salidas).toHaveLength(1);
    expect(textoDelPayload(salidas[0])).toBe('tengo un salon\nde belleza\nen Lima');
  });

  it('dos mensajes separados por mas del silencio son dos turnos', () => {
    const salidas: Payload[] = [];
    const recibir = crearAgrupador((_c, p) => salidas.push(p));

    recibir(dm('lead2', 'hola'));
    vi.advanceTimersByTime(SILENCIO_MS + 100);
    recibir(dm('lead2', 'sigo interesado'));
    vi.advanceTimersByTime(SILENCIO_MS + 100);

    expect(salidas).toHaveLength(2);
    expect(textoDelPayload(salidas[0])).toBe('hola');
    expect(textoDelPayload(salidas[1])).toBe('sigo interesado');
  });

  it('dos leads distintos no se mezclan', () => {
    const porClave: Record<string, string[]> = {};
    const recibir = crearAgrupador((c, p) => { (porClave[c] ||= []).push(textoDelPayload(p)); });

    recibir(dm('leadA', 'tengo una tienda'));
    recibir(dm('leadB', 'yo vendo cursos'));
    vi.advanceTimersByTime(SILENCIO_MS + 100);

    expect(porClave.leadA).toEqual(['tengo una tienda']);
    expect(porClave.leadB).toEqual(['yo vendo cursos']);
  });

  it('un comentario no espera: sale de inmediato', () => {
    const salidas: Payload[] = [];
    const recibir = crearAgrupador((_c, p) => salidas.push(p));
    recibir(comentario());
    expect(salidas).toHaveLength(1);
  });

  it('una nota de voz vacia lo pendiente y sale detras, en orden', () => {
    const salidas: string[] = [];
    const recibir = crearAgrupador((_c, p) => {
      const t = textoDelPayload(p);
      salidas.push(t || '(adjunto)');
    });

    recibir(dm('lead3', 'te mando un audio'));
    vi.advanceTimersByTime(1000);
    recibir(audio('lead3'));

    expect(salidas).toEqual(['te mando un audio', '(adjunto)']);
  });
});
