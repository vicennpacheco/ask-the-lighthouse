# Guía de despliegue — «Ask the lighthouse»

Pasos exactos para probar contra el modelo real, desplegar el Worker en el plan gratuito de Cloudflare (sin tarjeta) y conectar la interfaz en `vicennpacheco.github.io`.

## 1. Comprobaciones locales (sin cuenta ni red)

Desde `chatbot/`:

```bash
npm ci
npm test
node scripts/verify-sources.mjs
npm run eval -- --dry-run
```

Resultado esperado: 38/38 pruebas en verde en `workerd` local con Durable Object SQLite real, y 38/38 fichas verificadas contra sus fuentes.

## 2. Verificar que la cuenta está en el plan gratuito (sin tarjeta)

En el panel de Cloudflare:

1. Ir a **Workers & Pages** y comprobar que el plan activo es **Workers Free** (no añadir tarjeta ni activar Workers Paid).
2. Servicios usados (todos incluidos en Workers Free según la documentación oficial consultada el 30/12/2026):
   - Workers Free: 100.000 peticiones/día, 10 ms de CPU activa por invocación ([limits](https://developers.cloudflare.com/workers/platform/limits/)).
   - Durable Objects con almacenamiento SQLite (`new_sqlite_classes`): 100.000 peticiones/día, 13.000 GB-s/día, 5M filas leídas/día, 100.000 filas escritas/día, 5 GB ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)).
   - Workers AI: 10.000 neuronas/día gratis (reinicio a las 00:00 UTC) y 300 req/min ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [limits](https://developers.cloudflare.com/workers-ai/platform/limits/)).
3. En **Workers & Pages → Overview**, crear el subdominio `*.workers.dev` si la cuenta todavía no lo tiene.

## 3. Lanzar la evaluación real de 60 preguntas

El script `evaluacion/run-eval.mjs` comparte exactamente el mismo prompt, esquema JSON y validación que el Worker (`src/ai.js`), nunca imprime ni guarda credenciales, y respeta un tope de seguridad por ejecución (`--max-neurons`, por defecto 3.000).

En PowerShell:

```powershell
$env:CLOUDFLARE_ACCOUNT_ID = "<tu-account-id>"
$env:CLOUDFLARE_API_TOKEN  = "<tu-token-con-permiso-Workers-AI-Read>"
npm run eval
```

Consumo estimado de las 60 preguntas con `@cf/google/gemma-4-26b-a4b-it`: ~840 neuronas típicas (peor caso ~1.283 neuronas, ~12,8 % del cupo gratuito diario de 10.000). Anotar el `usage.neurons` real que imprima el script: si difiere del cálculo conservador (21,38 neuronas/pregunta), ajustar `DAILY_GLOBAL_LIMIT` en `wrangler.jsonc` antes de desplegar.

## 4. Desplegar el Worker en Cloudflare

Con un token de Wrangler con permisos de despliegue de Workers y Durable Objects (o iniciando sesión con `npx wrangler login`):

```bash
npx wrangler deploy --env=""
```

Wrangler aplica automáticamente la migración `v1` (`new_sqlite_classes: ["QuotaGuard"]`), crea el binding `AI` y devuelve la URL pública:

```text
https://ask-the-lighthouse.<tu-subdominio>.workers.dev
```

### Prueba rápida tras desplegar

```bash
# Debe devolver 200 con la ficha de disponibilidad
curl -i -X POST "https://ask-the-lighthouse.<tu-subdominio>.workers.dev/ask" \
  -H "Content-Type: application/json" \
  -H "Origin: https://vicennpacheco.github.io" \
  -d '{"question":"When is Vicente available?"}'

# Debe devolver 403 sin Access-Control-Allow-Origin
curl -i -X POST "https://ask-the-lighthouse.<tu-subdominio>.workers.dev/ask" \
  -H "Content-Type: application/json" \
  -H "Origin: https://evil.example" \
  -d '{"question":"When is Vicente available?"}'
```

## 5. Conectar la web (solo dos líneas en `sitio/`)

Cuando el Worker esté desplegado y probado, en la rama `chatbot` de `sitio/`:

1. En `sitio/chatbot.js` (línea 7), sustituir `WORKER_URL`:
   ```js
   const WORKER_URL = "https://ask-the-lighthouse.<tu-subdominio>.workers.dev/ask";
   ```
2. En `sitio/index.html` (meta `Content-Security-Policy`), cambiar `connect-src 'none'` por el origen exacto del Worker (sin barra final ni ruta):
   ```html
   connect-src https://ask-the-lighthouse.<tu-subdominio>.workers.dev;
   ```
3. Comprobar en navegador que el campo de texto libre aparece, responde en inglés y español y no genera ningún error de CSP en consola.

## 6. Apagado de emergencia (*kill switch*)

Para desactivar el asistente al instante sin borrar el Worker ni tocar el código:

- En el panel de Cloudflare: **Workers & Pages → ask-the-lighthouse → Settings → Variables and Secrets** → cambiar `ENABLED` de `"true"` a `"false"` y guardar.
- El Worker responderá `503` antes de tocar el Durable Object ni Workers AI, y la web seguirá respondiendo las 5 preguntas preparadas en local.
