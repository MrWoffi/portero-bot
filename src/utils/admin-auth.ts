import { createHash, timingSafeEqual } from 'node:crypto';
import { getEnv } from '../config/env.js';
import { logger } from './logger.js';

// Tope de intentos FALLIDOS por IP y ventana en la que se cuentan. Solo cuentan
// los fallos: una peticion con la clave correcta no suma nada y ademas limpia el
// contador. Es lo que impide que el limitador toque a n8n, que golpea /send en
// cada mensaje a un lead con la clave buena.
export const MAX_FALLOS = 20;
export const VENTANA_MS = 15 * 60 * 1000;

// Techo de IPs recordadas. Sin el, una lluvia de peticiones con IP falsificada
// hace crecer el mapa hasta tumbar el proceso por memoria.
const MAX_IPS = 5000;

interface Intentos {
  fallos: number;
  expira: number;
}

const fallosPorIp = new Map<string, Intentos>();

export interface PeticionConIp {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  path?: string;
}

export interface RespuestaMinima {
  setHeader(nombre: string, valor: string): unknown;
  status(codigo: number): { json(cuerpo: unknown): unknown };
}

// El bot corre detras de Cloudflare y de Traefik, asi que `req.ip` es siempre la
// misma IP del proxy y un contador sobre ella seria un contador global. Las dos
// cabeceras son falsificables por quien llegue directo al origen; eso solo le
// deja esquivar su propio limite o quemar el de un tercero, y quemar el de un
// tercero no bloquea a nadie porque la clave correcta nunca pasa por aqui.
export function ipDe(req: PeticionConIp): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  const cadena = Array.isArray(xff) ? xff[0] : xff;
  if (typeof cadena === 'string' && cadena.trim()) return cadena.split(',')[0].trim();
  return req.ip?.trim() || 'desconocida';
}

// `timingSafeEqual` lanza si los buffers miden distinto, y devolver antes por
// longitud reintroduce la fuga que se venia a cerrar. Comparar los SHA-256 deja
// los dos lados en 32 bytes siempre: nunca lanza y no hay salida temprana.
export function claveValida(recibida: unknown): boolean {
  if (typeof recibida !== 'string' || recibida.length === 0) return false;
  const esperada = getEnv().ADMIN_API_KEY;
  const a = createHash('sha256').update(recibida, 'utf8').digest();
  const b = createHash('sha256').update(esperada, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function podar(ahora: number): void {
  for (const [ip, i] of fallosPorIp) {
    if (i.expira <= ahora) fallosPorIp.delete(ip);
  }
  if (fallosPorIp.size > MAX_IPS) fallosPorIp.clear();
}

// Segundos que le quedan de bloqueo a esa IP. 0 significa que puede intentar.
export function segundosBloqueado(ip: string, ahora: number = Date.now()): number {
  const i = fallosPorIp.get(ip);
  if (!i || i.expira <= ahora || i.fallos < MAX_FALLOS) return 0;
  return Math.max(1, Math.ceil((i.expira - ahora) / 1000));
}

// La ventana arranca en el primer fallo y NO se estira con los siguientes: asi
// un bloqueo siempre caduca dentro de VENTANA_MS y nadie queda encerrado para
// siempre por seguir golpeando.
export function registrarFallo(ip: string, ahora: number = Date.now()): number {
  podar(ahora);
  const i = fallosPorIp.get(ip);
  if (!i || i.expira <= ahora) {
    fallosPorIp.set(ip, { fallos: 1, expira: ahora + VENTANA_MS });
    return 1;
  }
  i.fallos += 1;
  return i.fallos;
}

export function limpiarFallos(ip: string): void {
  fallosPorIp.delete(ip);
}

// El orden es la parte que importa: PRIMERO se compara la clave y solo despues
// se mira el limitador. Al reves, una IP bloqueada tumbaria tambien las
// peticiones legitimas de n8n y el embudo entero se quedaria mudo hasta que
// caduque la ventana. Con este orden, una clave correcta no puede ser
// rechazada nunca por el limitador.
export function autorizado(req: PeticionConIp, res: RespuestaMinima): boolean {
  const ip = ipDe(req);
  const ruta = req.path ?? '';

  if (claveValida(req.headers['x-admin-key'])) {
    limpiarFallos(ip);
    return true;
  }

  const espera = segundosBloqueado(ip);
  if (espera > 0) {
    logger.warn({ ip, ruta, espera }, 'Clave de admin: IP bloqueada por intentos fallidos');
    res.setHeader('Retry-After', String(espera));
    res.status(429).json({ error: 'Too many attempts' });
    return false;
  }

  const fallos = registrarFallo(ip);
  logger.warn(
    { ip, ruta, fallos, tope: MAX_FALLOS },
    'Clave de admin incorrecta o ausente',
  );
  res.status(401).json({ error: 'Unauthorized' });
  return false;
}

export const __test = {
  reiniciar: (): void => fallosPorIp.clear(),
  tamano: (): number => fallosPorIp.size,
};
