import { z } from 'zod';
import 'dotenv/config';

const envSchema = z.object({
  META_APP_SECRET: z.string().min(1),
  META_VERIFY_TOKEN: z.string().min(1),
  INSTAGRAM_PAGE_ACCESS_TOKEN: z.string().min(1),
  INSTAGRAM_PAGE_ID: z.string().min(1),
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  ADMIN_API_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().default('InstaBot <noreply@example.com>'),
  WELCOME_EMAIL_TEMPLATE: z.string().default('bienvenido.html'),
  N8N_WEBHOOK_URL: z.string().url().optional(),
  // Secreto compartido con el webhook de n8n. La ruta del webhook es larga y
  // aleatoria, pero viaja en cada peticion y no es una credencial: quien la
  // consiga puede disparar el embudo con un cuerpo falsificado y hacer que el
  // bot le escriba a quien quiera. Con este secreto, n8n rechaza cualquier
  // cuerpo que no venga de este bot.
  // Es opcional a proposito: primero se despliega el bot mandando la cabecera
  // (n8n la ignora mientras no tenga la autenticacion puesta) y DESPUES se
  // activa en n8n. Al reves deja el embudo mudo.
  N8N_WEBHOOK_SECRET: z.string().min(16).optional(),
});

export type Env = z.infer<typeof envSchema>;

let _env: Env | undefined;

export function loadEnv(): Env {
  if (_env) return _env;
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:', result.error.flatten().fieldErrors);
    process.exit(1);
  }
  _env = result.data;
  return _env;
}

export function getEnv(): Env {
  if (!_env) throw new Error('Environment not loaded. Call loadEnv() first.');
  return _env;
}
