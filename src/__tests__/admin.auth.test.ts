import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import {
  autorizado,
  claveValida,
  ipDe,
  registrarFallo,
  segundosBloqueado,
  limpiarFallos,
  MAX_FALLOS,
  VENTANA_MS,
  __test,
} from '../utils/admin-auth.js';
import { loadEnv } from '../config/env.js';
import type { PeticionConIp, RespuestaMinima } from '../utils/admin-auth.js';

const CLAVE = 'test-admin-key';

// Respuesta de mentira que solo apunta lo que le escribieron. Alcanza: lo que
// se prueba es el codigo con el que se responde, no como express lo serializa.
function respuesta(): RespuestaMinima & {
  codigo: number | null;
  cuerpo: unknown;
  cabeceras: Record<string, string>;
} {
  const r = {
    codigo: null as number | null,
    cuerpo: null as unknown,
    cabeceras: {} as Record<string, string>,
    setHeader(nombre: string, valor: string) {
      r.cabeceras[nombre] = valor;
      return r;
    },
    status(codigo: number) {
      r.codigo = codigo;
      return {
        json(cuerpo: unknown) {
          r.cuerpo = cuerpo;
          return r;
        },
      };
    },
  };
  return r;
}

const peticion = (clave: unknown, ip = '1.2.3.4', path = '/send'): PeticionConIp =>
  ({
    headers: { 'x-admin-key': clave, 'cf-connecting-ip': ip } as PeticionConIp['headers'],
    ip: '10.0.0.1',
    path,
  });

describe('comparacion de la clave de admin', () => {
  beforeAll(() => {
    process.env.META_APP_SECRET ??= 'test-secret';
    process.env.META_VERIFY_TOKEN ??= 'test-token';
    process.env.INSTAGRAM_PAGE_ACCESS_TOKEN ??= 'test-access-token';
    process.env.INSTAGRAM_PAGE_ID ??= '17841400000000000';
    process.env.ADMIN_API_KEY ??= CLAVE;
    process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
    loadEnv();
  });

  beforeEach(() => __test.reiniciar());

  it('acepta la clave correcta', () => {
    expect(claveValida(CLAVE)).toBe(true);
  });

  it('rechaza una clave incorrecta de la misma longitud', () => {
    expect(CLAVE.length).toBe('test-admin-KEY'.length);
    expect(claveValida('test-admin-KEY')).toBe(false);
  });

  // `timingSafeEqual` LANZA si los buffers miden distinto. Comparar los SHA-256
  // deja los dos lados en 32 bytes siempre, asi que ni lanza ni hace falta una
  // salida temprana por longitud (que reintroduciria la fuga de tiempo).
  it('rechaza una clave mas corta sin lanzar', () => {
    expect(() => claveValida('t')).not.toThrow();
    expect(claveValida('t')).toBe(false);
  });

  it('rechaza una clave mucho mas larga sin lanzar', () => {
    const larga = 'x'.repeat(5000);
    expect(() => claveValida(larga)).not.toThrow();
    expect(claveValida(larga)).toBe(false);
  });

  it('rechaza la cadena vacia, undefined y una cabecera repetida', () => {
    expect(claveValida('')).toBe(false);
    expect(claveValida(undefined)).toBe(false);
    expect(claveValida([CLAVE, CLAVE])).toBe(false);
  });

  it('rechaza un prefijo de la clave correcta', () => {
    expect(claveValida(CLAVE.slice(0, -1))).toBe(false);
  });
});

describe('limitador de intentos por IP', () => {
  beforeEach(() => __test.reiniciar());

  it('no bloquea hasta llegar al tope', () => {
    for (let i = 0; i < MAX_FALLOS - 1; i++) registrarFallo('9.9.9.9');
    expect(segundosBloqueado('9.9.9.9')).toBe(0);
  });

  it('bloquea al llegar al tope', () => {
    for (let i = 0; i < MAX_FALLOS; i++) registrarFallo('9.9.9.9');
    expect(segundosBloqueado('9.9.9.9')).toBeGreaterThan(0);
  });

  it('el bloqueo caduca al cerrarse la ventana', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < MAX_FALLOS; i++) registrarFallo('9.9.9.9', t0);
    expect(segundosBloqueado('9.9.9.9', t0 + VENTANA_MS - 1)).toBeGreaterThan(0);
    expect(segundosBloqueado('9.9.9.9', t0 + VENTANA_MS)).toBe(0);
  });

  // La ventana arranca en el primer fallo y no se estira: quien sigue golpeando
  // no puede encerrarse a si mismo (ni a nadie) indefinidamente.
  it('seguir golpeando no alarga el bloqueo', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < MAX_FALLOS; i++) registrarFallo('9.9.9.9', t0);
    for (let i = 0; i < 50; i++) registrarFallo('9.9.9.9', t0 + VENTANA_MS - 10);
    expect(segundosBloqueado('9.9.9.9', t0 + VENTANA_MS)).toBe(0);
  });

  it('el contador es por IP: una bloqueada no arrastra a las demas', () => {
    for (let i = 0; i < MAX_FALLOS + 5; i++) registrarFallo('9.9.9.9');
    expect(segundosBloqueado('9.9.9.9')).toBeGreaterThan(0);
    expect(segundosBloqueado('8.8.8.8')).toBe(0);
  });

  it('limpiar borra el contador de esa IP', () => {
    for (let i = 0; i < MAX_FALLOS; i++) registrarFallo('9.9.9.9');
    limpiarFallos('9.9.9.9');
    expect(segundosBloqueado('9.9.9.9')).toBe(0);
  });

  it('las entradas caducadas se podan solas', () => {
    const t0 = 1_000_000;
    registrarFallo('a', t0);
    registrarFallo('b', t0);
    expect(__test.tamano()).toBe(2);
    registrarFallo('c', t0 + VENTANA_MS + 1);
    expect(__test.tamano()).toBe(1);
  });
});

describe('autorizado: el orden que impide cortar el embudo', () => {
  beforeEach(() => __test.reiniciar());

  it('deja pasar la clave correcta', () => {
    const res = respuesta();
    expect(autorizado(peticion(CLAVE), res)).toBe(true);
    expect(res.codigo).toBeNull();
  });

  it('responde 401 a la clave incorrecta', () => {
    const res = respuesta();
    expect(autorizado(peticion('mala'), res)).toBe(false);
    expect(res.codigo).toBe(401);
    expect(res.cuerpo).toEqual({ error: 'Unauthorized' });
  });

  it('responde 401 cuando no viene la cabecera', () => {
    const res = respuesta();
    expect(autorizado(peticion(undefined), res)).toBe(false);
    expect(res.codigo).toBe(401);
  });

  it('una clave de longitud distinta responde 401, no revienta el proceso', () => {
    const res = respuesta();
    expect(() => autorizado(peticion('x'), res)).not.toThrow();
    expect(res.codigo).toBe(401);
  });

  it('corta con 429 y Retry-After pasado el tope de intentos', () => {
    for (let i = 0; i < MAX_FALLOS; i++) autorizado(peticion('mala'), respuesta());
    const res = respuesta();
    expect(autorizado(peticion('mala'), res)).toBe(false);
    expect(res.codigo).toBe(429);
    expect(Number(res.cabeceras['Retry-After'])).toBeGreaterThan(0);
  });

  // ESTE es el test que protege el embudo. /send lo golpea n8n en cada mensaje
  // a un lead: si el limitador se aplicara antes de comparar la clave, una IP
  // castigada dejaria mudo el embudo entero hasta que caduque la ventana.
  // Comparando primero, una clave correcta no puede ser bloqueada nunca.
  it('la clave correcta pasa aunque esa IP este bloqueada', () => {
    for (let i = 0; i < MAX_FALLOS + 40; i++) autorizado(peticion('mala'), respuesta());
    expect(segundosBloqueado('1.2.3.4')).toBeGreaterThan(0);

    const res = respuesta();
    expect(autorizado(peticion(CLAVE), res)).toBe(true);
    expect(res.codigo).toBeNull();
  });

  it('una peticion buena limpia el castigo acumulado de esa IP', () => {
    for (let i = 0; i < MAX_FALLOS + 1; i++) autorizado(peticion('mala'), respuesta());
    autorizado(peticion(CLAVE), respuesta());
    expect(segundosBloqueado('1.2.3.4')).toBe(0);

    const res = respuesta();
    expect(autorizado(peticion('mala'), res)).toBe(false);
    expect(res.codigo).toBe(401);
  });

  it('bloquear una IP no bloquea a las demas', () => {
    for (let i = 0; i < MAX_FALLOS + 1; i++) autorizado(peticion('mala', '5.5.5.5'), respuesta());
    const res = respuesta();
    expect(autorizado(peticion('mala', '6.6.6.6'), res)).toBe(false);
    expect(res.codigo).toBe(401);
  });
});

describe('de donde sale la IP', () => {
  it('prefiere cf-connecting-ip', () => {
    expect(ipDe({ headers: { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1' }, ip: '10.0.0.1' })).toBe('203.0.113.9');
  });

  it('si no hay, toma el primero de x-forwarded-for', () => {
    expect(ipDe({ headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' }, ip: '10.0.0.1' })).toBe('198.51.100.1');
  });

  it('sin cabeceras cae a req.ip', () => {
    expect(ipDe({ headers: {}, ip: '10.0.0.1' })).toBe('10.0.0.1');
  });

  it('sin nada devuelve un valor fijo en vez de undefined', () => {
    expect(ipDe({ headers: {} })).toBe('desconocida');
  });
});

describe('el 401 deja rastro', () => {
  beforeEach(() => __test.reiniciar());

  it('cada fallo se registra con IP y ruta', async () => {
    const { logger } = await import('../utils/logger.js');
    const espia = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    autorizado(peticion('mala', '203.0.113.7', '/profile/123'), respuesta());

    expect(espia).toHaveBeenCalledTimes(1);
    const datos = espia.mock.calls[0][0] as Record<string, unknown>;
    expect(datos.ip).toBe('203.0.113.7');
    expect(datos.ruta).toBe('/profile/123');
    expect(datos.fallos).toBe(1);
    espia.mockRestore();
  });
});
