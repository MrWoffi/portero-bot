# portero-bot

El puente entre Instagram y tu automatización.

Recibe los eventos de Instagram — mensajes, comentarios, notas de voz, reacciones — y los reenvía a donde tú decidas. Expone un endpoint para que ese sistema conteste: texto, audio o botones, tanto en un mensaje directo como en respuesta privada a un comentario.

Está pensado para trabajar con [Portero](https://github.com/MrWoffi/portero), que es donde vive la inteligencia del embudo. Aquí solo está la plomería.

**Adiciones desarrolladas por [Altrion Partners](https://altrionpartners.com)** sobre [instabot](https://github.com/juancadile) de Juan Cadile / Golem Lab. Licencia MIT.

---

## Qué agrega sobre el original

| | |
|---|---|
| `POST /send` | Para que tu automatización responda. Protegido con clave de administrador |
| Respuestas privadas a comentarios | El mensaje directo que se dispara desde un comentario público |
| Respuesta pública bajo el comentario | El "te escribí por interno" que ve todo el que lo lee |
| Indicador de escribiendo | Para que la respuesta no aparezca de golpe |
| Envío de audio | Notas de voz como adjunto |
| `/media` y `/recursos` | Sirve tus archivos y tus documentos con vista previa al compartir |
| `/profile/:id` | Te dice si esa persona sigue tu cuenta, para decidir si le entregas |

Lo que ya traía el original sigue ahí: palabras clave con cooldown, captura de correo, entrega de recursos, respuestas a menciones en historias y registro en base de datos.

**Lo que se quitó:** el envío de correos. El original mandaba un correo de bienvenida con una plantilla de marca ajena, y montar un remitente verificado es una pieza más que puede fallar sin aportar nada — Portero entrega por mensaje directo. El correo se sigue capturando y guardando; simplemente no se envía nada. Si lo quieres, conecta tu propio proveedor.

---

## Puesta en marcha

```bash
pnpm install
cp .env.example .env      # rellena tus valores
pnpm build
pnpm start
```

En producción va en un contenedor. El `Dockerfile` está listo y funciona tal cual en EasyPanel, Coolify o Railway.

### Variables de entorno

Las de `.env.example`. Seis son obligatorias:

| Variable | Qué es |
|---|---|
| `META_APP_SECRET` | El secreto de tu app de Meta |
| `META_VERIFY_TOKEN` | Una cadena que eliges tú; Meta la usa para verificar el webhook |
| `INSTAGRAM_PAGE_ACCESS_TOKEN` | Tu token de acceso. **Caduca a los 60 días** |
| `INSTAGRAM_PAGE_ID` | El identificador de tu cuenta |
| `ADMIN_API_KEY` | La eliges tú. Sin ella, cualquiera que descubra tu dominio puede hacer que tu cuenta escriba |
| `DATABASE_URL` | Una base PostgreSQL. **Sin ella el bot no arranca** — se apaga al iniciar |

Y una séptima que es opcional para el código pero decide si tienes un sistema o no:

| Variable | Qué es |
|---|---|
| `N8N_WEBHOOK_URL` | La ruta de tu flujo. **Sin ella el bot funciona solo**, con las palabras clave de `keywords.json`, y tu flujo de n8n no recibe nada. No da error: simplemente nunca llega nadie |

Ninguna va en un archivo del repositorio. Se cargan en el panel de tu servidor.

La base de datos la levanta el mismo panel en un clic — PostgreSQL es una plantilla en EasyPanel, Coolify y Railway. No necesitas administrarla.

**Ponte un recordatorio para renovar el token una semana antes de que caduque.** Cuando vence, el bot deja de responder y no avisa por sí solo.

---

## Tus archivos

```
public/media/       tu audio de bienvenida
public/recursos/    tus documentos descargables
```

Las dos carpetas llegan vacías: lo que va ahí es tuyo, no del repositorio.

Cada documento debería llevar una imagen de 1200×630 referenciada en sus etiquetas de vista previa. Es la diferencia entre que tu enlace se vea como una tarjeta o como una línea de texto suelta, y en clics se nota.

---

## Política de privacidad

`email-templates/privacy.html` es la plantilla de la política que Meta te va a exigir para aprobarte los permisos. Rellena los marcadores y publícala en una URL accesible.

No es un trámite decorativo: la revisión se cae si la política no describe de verdad qué haces con los mensajes.

---

## Licencia

MIT. Ver [LICENSE](LICENSE).

Derivado de instabot, cuyo aviso de copyright se conserva. Las adiciones de Altrion Partners se distribuyen bajo los mismos términos, para que este puente siga siendo reutilizable por cualquiera.
