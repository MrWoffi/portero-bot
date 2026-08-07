import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { getLeadSnapshot, getFollowStatus, __test } from '../services/instagram.service.js';
import { loadEnv } from '../config/env.js';

// Los DM de Instagram no traen el handle del lead: solo llega en el webhook del
// comentario. Sin el, la ficha guarda un IGSID y los avisos piden "abre el DM en
// Instagram", que es justo lo que ese numero no permite hacer. Se pide en la
// MISMA consulta que ya se hacia por el follow, asi que lo primero que hay que
// fijar aqui es que sigue siendo UNA sola llamada.

function responder(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const espia = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  vi.stubGlobal('fetch', espia);
  return espia;
}

const urlDe = (espia: ReturnType<typeof vi.fn>, llamada = 0): string =>
  String(espia.mock.calls[llamada][0]);

describe('ficha del lead (follow + username en una sola consulta)', () => {
  beforeAll(() => {
    process.env.META_APP_SECRET ??= 'test-secret';
    process.env.META_VERIFY_TOKEN ??= 'test-token';
    process.env.INSTAGRAM_PAGE_ACCESS_TOKEN ??= 'test-access-token';
    process.env.INSTAGRAM_PAGE_ID ??= '17841400000000000';
    process.env.ADMIN_API_KEY ??= 'test-admin-key';
    process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
    loadEnv();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __test.reiniciarCamposPedidos();
  });

  it('pide los dos campos en UNA sola llamada a Meta', async () => {
    const espia = responder(200, { id: '123', is_user_follow_business: true, username: 'el dueno de la cuenta' });
    await getLeadSnapshot('123');

    expect(espia).toHaveBeenCalledTimes(1);
    expect(urlDe(espia)).toContain('fields=is_user_follow_business,username');
  });

  it('el username viaja cuando Meta lo devuelve', async () => {
    responder(200, { id: '123', is_user_follow_business: true, username: 'salon.lima' });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: true, username: 'salon.lima' });
  });

  // Lo importante no es que devuelva null: es que el follow siga llegando bien
  // aunque el handle no venga. Si un campo ausente contaminara al otro, el gate
  // de follow dejaria de aplicarse sin que nada lo delate.
  it('sin username, el estado de follow sigue llegando intacto', async () => {
    responder(200, { id: '123', is_user_follow_business: false });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: false, username: null });
  });

  it('un username en blanco cuenta como que no hay', async () => {
    responder(200, { id: '123', is_user_follow_business: true, username: '   ' });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: true, username: null });
  });

  it('sin ninguno de los dos campos, los dos quedan en "no se sabe"', async () => {
    responder(200, { id: '123' });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: null, username: null });
  });

  it('un error de la API no rompe: devuelve la ficha vacia', async () => {
    responder(400, { error: { message: 'nope' } });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: null, username: null });
  });

  it('si la peticion misma falla, tampoco lanza', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: null, username: null });
  });

  // El riesgo real de sumar un campo: Meta rechaza la peticion ENTERA y se
  // llevaria por delante el estado de follow, que hoy si funciona. Ante ese
  // rechazo concreto se deja de pedir el handle y el gate se conserva.
  it('si Meta rechaza el campo username, deja de pedirlo y conserva el follow', async () => {
    const rechazo = responder(400, {
      error: {
        message: 'Tried accessing nonexisting field (username) on node type (IGUser)',
        code: 100,
      },
    });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: null, username: null });
    expect(urlDe(rechazo)).toContain(',username');
    expect(__test.pideUsername()).toBe(false);

    const siguiente = responder(200, { id: '123', is_user_follow_business: true });
    expect(await getLeadSnapshot('123')).toEqual({ sigue_cuenta: true, username: null });
    expect(urlDe(siguiente)).toContain('fields=is_user_follow_business');
    expect(urlDe(siguiente)).not.toContain('username');
  });

  it('un error cualquiera NO desactiva el username', async () => {
    responder(500, { error: { message: 'internal' } });
    await getLeadSnapshot('123');
    expect(__test.pideUsername()).toBe(true);
  });

  it('getFollowStatus sigue devolviendo lo mismo que antes', async () => {
    responder(200, { id: '123', is_user_follow_business: true, username: 'x' });
    expect(await getFollowStatus('123')).toBe(true);

    responder(200, { id: '123' });
    expect(await getFollowStatus('123')).toBeNull();
  });
});
