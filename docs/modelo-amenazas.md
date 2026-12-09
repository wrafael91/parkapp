# Modelo de amenazas

| Campo | Valor |
|---|---|
| Proyecto | RoloPark — Sistema de Gestión de Parqueaderos |
| Tarea | S2-13 (#8); actualizado en S2-10 (#40), S2-11 (#41), S2-12 (#42), S2-25 (#48), S2-18 (#47), S3-03 (#6), S3-04 (#14), S3-06 (#101), S3-07 (#105), S3-08 (#106), S3-09 (#110), S3-10 (#116), S3-11 (#121), S3-12 (#126), S3-14 (#128), S3-15 (#131), S3-16 (#134), S3-17 (#135), S3-18 (#140), S3-19 (#143), S3-20 (#147), #50, S3-21 (#154), S3-22 (#157), S3-23 (#162), S3-24 (#163) y S3-25 (#166) |
| Versión | 1.25 — 8 de diciembre de 2026 |

RoloPark es el nombre visible del producto desde el 3 de noviembre de 2026 (S2-23,
#71). Los identificadores internos (repositorio, recursos de AWS, roles de la base
de datos y servicios) siguen como `parkapp`.

## 1. Propósito y alcance

Este documento identifica las amenazas al sistema con el método STRIDE por
elemento y relaciona cada una con su control, con el requisito, ADR o regla de
negocio que lo exige y con su estado. Los requisitos de seguridad ya existen
(NFR-01 a NFR-12, `docs/requisitos.md`, sección 3.1): el modelo no crea
requisitos nuevos, sino que muestra qué amenaza cubre cada uno y qué queda
pendiente.

**Dentro del alcance:** el navegador del usuario, Nginx, la API, la base de datos
en RDS, el despliegue desde GitHub Actions, la cuenta de AWS con sus servicios y
respaldos, y los proveedores externos de los que depende el sistema (Cloudflare,
Let's Encrypt y, desde S3-14, el monitor externo UptimeRobot).

**Fuera del alcance:** la seguridad física del parqueadero, un equipo del
operador ya comprometido (por ejemplo, con un programa que captura el teclado),
los procedimientos que las reglas dejan fuera del sistema (verificar los
documentos del propietario, BR-13, y resolver una diferencia de cobro, BR-17) y la
infraestructura interna de AWS, GitHub y Cloudflare.

**Categorías de STRIDE:**

| Letra | Categoría | Propiedad que se viola |
|---|---|---|
| S | Suplantación | Autenticidad |
| T | Manipulación | Integridad |
| R | Repudio | No repudio (trazabilidad) |
| I | Divulgación de información | Confidencialidad |
| D | Denegación de servicio | Disponibilidad |
| E | Elevación de privilegios | Autorización |

**Estados de un control:**

- **Implementado:** está en `main` o en AWS y se verificó; se indica la tarea.
- **Planeado:** tiene historia y sprint asignados; se indica cuál.
- **Residual:** el riesgo se acepta por ahora, con su razón y su fecha de
  revisión en la sección 8.

## 2. Elementos

| ID | Elemento | Tipo | Dónde está |
|---|---|---|---|
| E1 | Operador o administrador | Entidad externa | Navegador web en el parqueadero |
| E2 | Aplicación web (React) | Proceso | Corre en el navegador; la sirve Nginx |
| E3 | Nginx | Proceso | Instancia EC2, subred pública. Termina TLS, sirve la web y reenvía `/api` |
| E4 | API (Node.js con Express y Prisma) | Proceso | Instancia EC2, usuario del sistema `parkapp`, escucha solo en la interfaz local |
| E5 | Base de datos PostgreSQL 16 | Almacén de datos | RDS, subredes privadas. Incluye la bitácora de auditoría |
| E6 | Respaldos | Almacén de datos | AWS Backup (bóveda `parkapp-respaldos`) y respaldos automáticos de RDS |
| E7 | Secretos | Almacén de datos | Parameter Store (`/parkapp/prod/` y `/parkapp/admin/`) |
| E8 | Artefactos de despliegue | Almacén de datos | Bucket S3 privado |
| E9 | Repositorio y GitHub Actions | Entidad externa | GitHub |
| E10 | Systems Manager | Proceso | Run Command (`ParkApp-Deploy`) y Session Manager |
| E11 | Cuenta de AWS | Proceso | IAM, AWS Budgets, CloudTrail, EventBridge y SNS |
| E12 | Cloudflare | Entidad externa | Registrador del dominio y DNS de `rolopark.com` |
| E13 | Let's Encrypt | Entidad externa | Autoridad que emite el certificado TLS |
| E14 | Mantenedor de la plataforma | Entidad externa | Administra GitHub, AWS y Cloudflare |
| E15 | Monitor externo (UptimeRobot) | Entidad externa | Servicio en internet, plan gratuito. Consulta `/api/salud` cada 5 minutos y avisa al mantenedor por correo |

## 3. Flujos de datos

| ID | Origen → destino | Datos | Canal | Límite que cruza |
|---|---|---|---|---|
| F1 | Navegador → Nginx | Páginas, credenciales, cookie de sesión y datos de estadías | HTTPS, puerto 443 | LC1 |
| F2 | Navegador → Nginx | Primera visita por HTTP | HTTP, puerto 80; solo redirección 301 | LC1 |
| F3 | Navegador → Cloudflare | Resolución de `rolopark.com` | DNS con DNSSEC | LC6 |
| F4 | Nginx → API | Peticiones a `/api` con `X-Forwarded-For` y `X-Forwarded-Proto` | HTTP en la interfaz local de la instancia | LC2 |
| F5 | API → base de datos | Consultas con el usuario `parkapp_app` | SQL con TLS, puerto 5432 | LC3 |
| F6 | API → Parameter Store | URL de conexión de `parkapp_app`, al arrancar | HTTPS, rol de la instancia | LC5 |
| F7 | GitHub Actions → S3 | Artefacto `.tar.gz` | HTTPS, credenciales temporales por OIDC | LC4 |
| F8 | GitHub Actions → Run Command → servidor | Orden de despliegue con `Commit` y `Sha256` | API de AWS, OIDC | LC4 y LC5 |
| F9 | Servidor → S3 | Descarga del artefacto | HTTPS, rol de la instancia | LC5 |
| F10 | `ParkApp-Deploy` → base de datos | Migraciones con `parkapp_migrator` | SQL con TLS | LC3 |
| F11 | AWS Backup → base de datos → bóveda | Instantánea diaria | Plano de control de AWS | LC5 |
| F12 | AWS Budgets → Automation → EC2 y RDS | Orden de detener | Plano de control de AWS | LC5 |
| F13 | Mantenedor → consola de AWS y Session Manager | Administración | HTTPS con MFA | LC5 |
| F14 | certbot (servidor) ↔ Let's Encrypt | Desafío ACME y certificado | HTTPS de salida y HTTP en la ruta de validación | LC6 |
| F15 | Mantenedor → GitHub | Cambios por pull request | HTTPS | LC4 (indirecto, por F7 y F8) |
| F16 | Mantenedor → Session Manager → scripts de arranque → base de datos | Cuenta del primer administrador, tarifas y periodo de gracia, y el restablecimiento de la contraseña de un administrador, con el usuario `parkapp_app`; la URL se lee de Parameter Store y la contraseña llega por la entrada estándar | Session Manager con MFA; SQL con TLS | LC5 y LC3 |
| F17 | Monitor externo → Nginx → API → base de datos | Consulta de `/api/salud`, sin sesión ni datos de la aplicación; la respuesta solo dice si el sistema está disponible. Si falla, aviso por correo al mantenedor | HTTPS, puerto 443 | LC1 |
| F18 | AWS Backup → EventBridge → SNS → mantenedor | Estado de un trabajo de respaldo que terminó en `FAILED`, `ABORTED` o `EXPIRED` | Plano de control de AWS y correo | LC5 |

## 4. Límites de confianza

| ID | Límite | Qué lo protege |
|---|---|---|
| LC1 | Internet → servidor | Solo los puertos 443 y 80 están abiertos; el 80 solo redirige. Nginx rechaza IP y nombres desconocidos. TLS 1.2 y 1.3 |
| LC2 | Nginx → API, dentro de la instancia | La API escucha solo en la interfaz local y corre con otro usuario (`parkapp`). Nginx reemplaza los encabezados de reenvío, y la API confía solo en el proxy local |
| LC3 | Subred pública → subredes privadas | RDS sin acceso público ni ruta a internet. El grupo `parkapp-db` solo acepta el 5432 desde `parkapp-web`. TLS obligatorio |
| LC4 | GitHub → AWS | OIDC con el `sub` del repositorio y la rama `main`, sin llaves guardadas. Solo se puede subir el artefacto y ejecutar `ParkApp-Deploy` |
| LC5 | Plano de control de la cuenta de AWS | Roles de IAM con permisos mínimos para el servidor, Budgets y AWS Backup. Personas con MFA. CloudTrail |
| LC6 | Proveedores externos | Cuenta de Cloudflare con verificación en dos pasos, DNSSEC y CAA. Let's Encrypt validado por HTTP |

## 5. Diagrama

Cada recuadro es una zona de confianza; un flujo que pasa de un recuadro a otro
cruza un límite de la sección 4. Las líneas punteadas son del plano de control de
AWS.

```mermaid
flowchart TB
    subgraph internet["Internet (no confiable)"]
        direction TB
        mant["<b>E14 Mantenedor</b>"]
        usuario["<b>E1 Operador o administrador</b><br/>E2 Aplicación web en el navegador"]
    end

    subgraph externos["Proveedores externos"]
        direction TB
        cf["<b>E12 Cloudflare</b><br/>Dominio y DNS con DNSSEC"]
        le["<b>E13 Let's Encrypt</b>"]
        gh["<b>E9 GitHub</b><br/>Repositorio y Actions"]
        mon["<b>E15 UptimeRobot</b><br/>Monitor externo"]
    end

    subgraph aws["Cuenta de AWS"]
        direction LR
        subgraph pub["Subred pública: instancia EC2"]
            direction TB
            nginx["<b>E3 Nginx</b><br/>TLS, web y encabezados"]
            api["<b>E4 API</b><br/>Usuario parkapp, interfaz local"]
        end
        subgraph priv["Subredes privadas"]
            db[("<b>E5 PostgreSQL en RDS</b><br/>Incluye la bitácora")]
        end
        subgraph control["Servicios de la cuenta y regionales"]
            direction TB
            ssm["<b>E10 Systems Manager</b><br/>Run Command y Session Manager"]
            ps["<b>E7 Parameter Store</b>"]
            s3["<b>E8 S3</b><br/>Artefactos"]
            bk[("<b>E6 AWS Backup</b>")]
            iam["<b>E11 IAM, Budgets, CloudTrail,<br/>EventBridge y SNS</b>"]
        end
    end

    usuario -- "F1 HTTPS 443 · F2 HTTP 80" --> nginx
    usuario -- "F3 DNS" --> cf
    nginx -- "F4 HTTP local" --> api
    api -- "F5 SQL con TLS" --> db
    api -. "F6 lee secretos" .-> ps
    gh -- "F7 OIDC: sube el artefacto" --> s3
    gh -- "F8 OIDC: ordena el despliegue" --> ssm
    ssm -. "F8 ParkApp-Deploy" .-> api
    pub -. "F9 descarga" .-> s3
    ssm -. "F10 migraciones · F16 scripts" .-> db
    db -. "F11 instantánea diaria" .-> bk
    iam -. "F12 detiene EC2 y RDS" .-> pub
    mant -- "F13 MFA" --> iam
    mant -- "F15 pull request" --> gh
    nginx -- "F14 ACME (certbot)" --> le
    mon -- "F17 HTTPS: /api/salud" --> nginx
    mon -- "F17 aviso por correo" --> mant
    bk -. "F18 trabajo fallido" .-> iam
    iam -. "F18 aviso por correo" .-> mant

    classDef ext fill:#999999,stroke:#6b6b6b,color:#ffffff
    classDef comp fill:#438dd5,stroke:#2e6295,color:#ffffff
    classDef svc fill:#85bbf0,stroke:#5d82a8,color:#000000
    class usuario,mant,cf,le,gh,mon ext
    class nginx,api,db comp
    class ssm,ps,s3,bk,iam svc
```

## 6. Tabla STRIDE

Las tareas del Sprint 2 se citan por su ID (S2-XX); el detalle de cada una está
en su issue y en su pull request.

### 6.1 Borde: navegador, DNS y Nginx (E1 a E3, E12, E13, E15; F1 a F3, F14 y F17)

| ID | Elemento o flujo | STRIDE | Amenaza | Control | Referencia | Estado |
|---|---|---|---|---|---|---|
| A-01 | F1 | I | Alguien en la red lee credenciales, la cookie de sesión o los datos de estadías. | Solo TLS 1.2 y 1.3, con suites ECDHE (secreto hacia adelante) y sin tickets de sesión. Intercambio de llaves poscuántico (`X25519MLKEM768`) contra "guardar hoy, descifrar mañana". SSL Labs A+. | NFR-09 · ADR 0005 | Implementado (S2-06) |
| A-02 | F1, F2 | T | Degradación a HTTP para leer o alterar el tráfico (*SSL stripping*). | El puerto 80 solo redirige con 301 a `https://rolopark.com` (nombre fijo). HSTS de 2 años con `includeSubDomains` en todas las respuestas HTTPS. La cookie de sesión lleva `Secure` (sección 7). | NFR-09 · ADR 0003, 0005 | Implementado (S2-06; cookie con `Secure` en S2-10); sin `preload`: R9 |
| A-03 | F3, E12 | S | Respuestas DNS falsificadas llevan al usuario a otro servidor. | DNSSEC activo, con el registro DS publicado en `.com`. | ADR 0005 | Implementado (S2-06) |
| A-04 | E13 | S | Otra autoridad emite un certificado para `rolopark.com`. | Registro CAA que autoriza solo a `letsencrypt.org`. Universal SSL de Cloudflare desactivado, porque agregaba otras autoridades al CAA. | ADR 0005 | Implementado (S2-06) |
| A-05 | E12 | S, T | Alguien toma la cuenta de Cloudflare y cambia el DNS, el CAA o el DNSSEC. | Verificación en dos pasos en la cuenta. Registros sin proxy: el TLS termina en Nginx, no en Cloudflare. | ADR 0005 | Implementado (S2-06); cuentas de un solo mantenedor: R11 |
| A-06 | E3 | S, I | Escaneos por IP o con un `Host` inventado buscan otros sitios o el certificado. | Puerto 80 por IP o nombre desconocido: `return 444`. Puerto 443: `ssl_reject_handshake on`. Las redirecciones no usan `$host`. | NFR-09 | Implementado (S2-06) |
| A-07 | E3, E4 | I | Las respuestas revelan versiones del software, útiles para buscar vulnerabilidades. | `server_tokens off` en Nginx y `x-powered-by` deshabilitado en Express. | NFR-07 | Implementado (S2-02 y S2-06) |
| A-08 | F14, E3 | D | El certificado vence sin renovarse y el sitio deja de funcionar. | `certbot-renew.timer` (dos veces al día; renueva cuando faltan 30 días) con un hook que recarga Nginx; `certbot renew --dry-run` verificado. | ADR 0005 | Implementado (S2-06); el monitor externo (S3-14) no vigila el vencimiento: R8 |
| A-54 | E3, E4, E5, F17 | D | Una caída del sitio (DNS, certificado, Nginx, la API o la base) pasa inadvertida y se prolonga, porque nadie usa la app a esa hora. | Monitor externo (UptimeRobot) cada 5 minutos a `/api/salud`, que consulta la base, con aviso por correo; el aviso se probó con un monitor temporal que falla a propósito. El monitor solo lee: no tiene sesión ni credenciales. | NFR-16 · arquitectura 6.7 | Implementado (S3-14) |

### 6.2 Aplicación web y sesión (E2, F1)

| ID | Elemento o flujo | STRIDE | Amenaza | Control | Referencia | Estado |
|---|---|---|---|---|---|---|
| A-09 | E2 | T, I | Un script inyectado (XSS) roba datos o actúa en nombre del usuario. | CSP `default-src 'self'; base-uri 'none'; object-src 'none'` sin excepciones: la compilación no tiene scripts ni estilos en línea, y `assetsInlineLimit: 0` evita los `data:`. React escapa el contenido. Probado con un script en línea inyectado a propósito: bloqueado. Las fuentes del diseño (Barlow, S2-24) se empaquetan con la web y se sirven desde el mismo origen, así que la CSP sigue sin excepciones (sin `font-src` de otro dominio ni `data:`). | ADR 0002 | Implementado (S2-08); revisado en S2-24 |
| A-10 | E2 | I | Un XSS lee el token de sesión. | El token va en una cookie `HttpOnly`, no en `localStorage`. | ADR 0003 | Implementado (S2-10) |
| A-11 | E2 | T | *Clickjacking*: otro sitio carga la página en un marco invisible. | `frame-ancestors 'none'` en la CSP. | — | Implementado (S2-08) |
| A-12 | E2 | T | El navegador interpreta un archivo con otro tipo MIME (por ejemplo, como script). | `X-Content-Type-Options: nosniff` en todas las respuestas. | — | Implementado (S2-08) |
| A-13 | E2 | I | Las URL internas se filtran a otros sitios en el encabezado `Referer`. | `Referrer-Policy: same-origin`. No se usa `no-referrer` porque los navegadores enviarían `Origin: null` y fallaría la verificación de A-14. | ADR 0003 | Implementado (S2-08) |
| A-14 | F1, E4 | T, E | CSRF: otro sitio hace que el navegador envíe peticiones con la cookie de sesión, incluido un inicio de sesión con la cuenta del atacante. | Cookie `SameSite=Strict` y verificación exacta del encabezado `Origin` en toda petición que modifica datos; mismo origen, sin CORS. Especificación en la sección 7. | ADR 0002, 0003, 0008 | Implementado (S2-10), con las pruebas de la sección 7.4 |
| A-15 | F1, E4 | S | Toma de sesión con un token robado o adivinado. | Token aleatorio de 256 bits; en la base solo se guarda su hash SHA-256. Expira a los 30 minutos de inactividad y a las 12 horas; cerrar sesión o desactivar la cuenta lo revoca en el servidor. | NFR-04 · ADR 0003 | Implementado (S2-10); desactivar una cuenta revoca sus sesiones en la misma transacción (S3-08), así que reactivarla no las revive |
| A-16 | E4 | S | Fijación de sesión: el atacante deja en el navegador un token que conoce. | Cada inicio de sesión genera un token nuevo; la API solo acepta tokens cuyo hash está en la tabla `sesion`. | ADR 0003 | Implementado (S2-10) |
| A-17 | F1, E4 | S | Adivinación de contraseñas en línea o con listas de credenciales filtradas. | Mínimo 15 caracteres (S2-10), también en el cambio de la propia contraseña (S3-16). Toda contraseña nueva (al crear una cuenta, al restablecerla o al cambiar la propia, desde la web o desde los scripts) se rechaza si está en la lista de contraseñas comunes o filtradas (10.898 de SecLists, más una lista corta propia del sistema y en español) o si es igual al correo de la cuenta: 400 `CONTRASENA_COMUN`. Tras 5 contraseñas incorrectas en 15 minutos, la cuenta se bloquea 15 minutos; la contraseña se verifica siempre con argon2 y todo fallo responde el mismo 401, así que la respuesta no revela un bloqueo. Límite de 10 intentos cada 15 minutos por IP en el inicio de sesión y en el cambio de la propia contraseña (429). | NFR-02, NFR-03, NFR-08 | Implementado (#50: bloqueo, límite de peticiones y lista de contraseñas). Las contraseñas guardadas antes no se revisan (solo hay hash). Una contraseña actual incorrecta en el cambio de contraseña no cuenta para el bloqueo (A-56). Riesgos residuales: R23 y R24 |
| A-56 | F1, E4 | S, E | Con una sesión robada o que quedó abierta, alguien cambia la contraseña y deja fuera al dueño de la cuenta. | El cambio exige la contraseña actual, además de la sesión; una contraseña actual incorrecta responde 400 y no cambia nada. Un cambio exitoso cierra las demás sesiones de la cuenta y queda como `CONTRASENA_CAMBIADA` con el usuario y la IP. Si le pasa a un operador, el administrador le restablece la contraseña (US-04). | US-05 · NFR-04 · RI-14 | Implementado (S3-16). Desde el #50, una contraseña actual incorrecta no cuenta para el bloqueo de NFR-03 (castigaría al dueño, y quien la intenta ya tiene la sesión), pero el límite estricto de 10 intentos cada 15 minutos por IP la acota (429) |
| A-60 | F1, E4 | D | Quien conoce el correo de una cuenta la mantiene bloqueada a propósito: 5 contraseñas incorrectas cada 15 minutos dejan al dueño sin poder iniciar sesión, porque NFR-03 bloquea la cuenta, no la IP. | Todo fallo responde el mismo mensaje, así que no confirma que la cuenta exista; los correos de las cuentas no son públicos; el límite por IP obliga a usar varias IP; un operador se desbloquea con un restablecimiento del administrador (US-04) y el administrador con el script de recuperación (S3-15); cada intento queda en la bitácora con la IP. El bloqueo no cierra las sesiones abiertas. | NFR-03 · NFR-08 · US-04 · FR-19 | Aceptado (#50): R24 |
| A-57 | E4 | S, R | Quien asignó una contraseña (el administrador al crear la cuenta de un operador, o quien corre un script de arranque o de recuperación) la sigue conociendo y actúa en nombre del usuario. | Mientras `debe_cambiar_contrasena` sea verdadero, un middleware de la API responde 403 `CAMBIO_CONTRASENA_PENDIENTE` a toda ruta fuera de `/api/salud` y `/api/sesion`; niega por defecto, así que una ruta nueva no puede olvidarlo. La contraseña nueva debe ser distinta de la asignada. La web muestra solo el formulario del cambio y "Cerrar sesión". | RI-16 · requisitos 1.3 (decisión 4) · US-05 | Implementado (S3-16); cierra R15 |
| A-58 | E2, E1 | T | Inyección de fórmulas en el archivo exportado del recaudo: un nombre de operador o un motivo de anulación que empieza con `=`, `+`, `-` o `@` se ejecuta como fórmula cuando el contador abre el archivo en una hoja de cálculo (por ejemplo, un enlace que envía datos a otro sitio). | `collection-csv.ts` antepone un apóstrofo a toda celda de texto que empiece con `=`, `+`, `-`, `@`, un tabulador o un retorno, y pone entre comillas, con las comillas dobladas, las celdas que tienen `;`, comillas o saltos de línea; los montos y las cantidades van como números. El archivo se arma en el navegador y se descarga con un `Blob` del mismo origen, así que la CSP (A-09) y Nginx no cambian. | OWASP CSV Injection · US-15 | Implementado (S3-19): una prueba por cada carácter y otra de las comillas; probado en Chrome con la CSP de producción |
| A-18 | E5 | I | Con una copia de la base, el atacante recupera las contraseñas. | Hash adaptativo con sal (argon2id); nunca texto plano. | NFR-01 | Implementado (S2-10) |

### 6.3 API y lógica de negocio (E4, F4)

| ID | Elemento o flujo | STRIDE | Amenaza | Control | Referencia | Estado |
|---|---|---|---|---|---|---|
| A-19 | E4 | E | Un operador ejecuta acciones de administrador (anular, configurar tarifas). | La API verifica el rol en cada petición según la matriz de permisos; responde 403 y registra `ACCESO_DENEGADO`. | NFR-05 · requisitos 1.2 | En parte: verificación básica en `/api/estadias` (S2-11): sin una sesión válida de una cuenta activa, 401 `NO_AUTENTICADO` antes de validar la entrada; los dos roles registran, listan y dan salida (S2-12), y consultan el historial (S3-06; requisitos 1.3, decisión 5). En `/api/tarifas` y `/api/periodo-gracia` (S2-25), en `/api/tope-periodo` (S3-04) en `/api/usuarios` (S3-07 y S3-08), en `POST /api/cupos` (S3-09), en `POST /api/estadias/{id}/correccion` (S3-10; desde S3-21 también para una estadía cerrada), en `POST /api/estadias/{id}/correccion-salida` (S3-22), en `POST /api/estadias/{id}/anulacion` (S3-11), en `POST /api/usuarios/{id}/contrasena` (S3-17), en `GET /api/recaudo` (S3-18) y en `GET /api/recaudo/comprobantes` (S3-19), solo el administrador: a un operador se le responde 403 `ACCESO_DENEGADO` antes de validar la entrada, y el rechazo queda en la bitácora con el método y la ruta. La web muestra "Corregir" (en "Vehículos dentro" y, desde S3-21, en las filas cerradas del Historial), "Corregir salida" (en las filas cerradas del Historial, desde S3-22), "Anular" y la sección "Recaudo", con "Exportar CSV", solo al administrador, pero quien decide es la API. Desde S3-23, `GET /api/estadias` responde 403 `ACCESO_DENEGADO` a un operador que envía el filtro `operador`, antes de validarlo, y el rechazo queda en la bitácora; la web muestra el filtro "Operador" del Historial solo al administrador. Desde S3-24, `GET /api/bitacora` es solo del administrador: a un operador se le responde 403 `ACCESO_DENEGADO` antes de validar la entrada, y el rechazo queda en la misma bitácora, bajo "Acceso denegado"; la web muestra la sección "Bitácora" solo al administrador. Matriz completa planeada (Sprint 3); R2 |
| A-20 | E4 | T | Inyección SQL. | Prisma usa consultas parametrizadas; toda entrada se valida contra un esquema. Los permisos de `parkapp_app` limitan el daño (A-29). | NFR-06 · ADR 0006 | Implementado en `/api/sesion` (S2-10) y en `/api/estadias` (S2-11: esquema del cuerpo y del parámetro `estado`, con 400 `ENTRADA_INVALIDA`; S2-12: el `id` de la salida, entero positivo sin ceros a la izquierda que cabe en INTEGER), en `/api/tarifas` y `/api/periodo-gracia` (S2-25: esquema del cuerpo, con 400 `ENTRADA_INVALIDA`) y en `/api/tope-periodo` (S3-04: horas y valor enteros, con el valor hasta $1.000.000, o `activo: false`; 400 `ENTRADA_INVALIDA`). El historial (S3-06) valida `fecha` (un día que existe, `AAAA-MM-DD`), `placa` (de 1 a 6 letras o números después de normalizarla, sin comodines) y `tipoVehiculo`, y rechaza campos desconocidos, con 400 `ENTRADA_INVALIDA`. `/api/usuarios` (S3-07 y S3-08) valida el nombre (1 a 100 caracteres), el correo (hasta 254), la contraseña (15 a 64) y `activa`, rechaza campos desconocidos como `rol` y el `id` que no sea un entero positivo, con 400 `ENTRADA_INVALIDA`. `/api/cupos` (S3-09) valida `tipoVehiculo` (CARRO o MOTO, y BICICLETA desde S3-20) y `cupos` (un número o `null`; los enteros de 0 a 10.000 los decide el servicio, RI-21), con 400 `ENTRADA_INVALIDA`. La corrección (S3-10) valida el `id`, la placa (hasta 20 caracteres y después el formato del tipo corregido, RI-01), `tipoVehiculo`, el color (1 a 30), la marca (hasta 40) y el motivo (1 a 200 sin los espacios de los lados), y rechaza campos desconocidos como `horaIngreso`, con 400 `ENTRADA_INVALIDA`. La anulación (S3-11) valida el `id`, el motivo (1 a 200 caracteres sin los espacios de los lados) y el estado que el Historial le mostró al administrador (`ACTIVA` o `CERRADA`), y rechaza cualquier otro campo, como `horaSalida`, con 400 `ENTRADA_INVALIDA`. El cambio de la propia contraseña (S3-16) valida `actual` (1 a 64 caracteres) y `nueva` (15 a 64, en el servicio) y rechaza campos desconocidos, con 400 `ENTRADA_INVALIDA`. El restablecimiento de la contraseña de un operador (S3-17) valida el `id` y `contrasena` (15 a 64, en el servicio) y rechaza campos desconocidos, como `rol`, con 400 `ENTRADA_INVALIDA`. El resumen del recaudo (S3-18) valida `desde` y `hasta` (días que existen, `AAAA-MM-DD`, en orden y con un periodo de hasta 31 días, así que cada consulta tiene un tamaño acotado) y rechaza campos desconocidos, con 400 `ENTRADA_INVALIDA`. El detalle de la exportación (S3-19) valida el mismo periodo con el mismo esquema. Desde S3-20, el ingreso, la corrección, el historial, las tarifas y los cupos aceptan `BICICLETA`; una bicicleta no envía placa (si llega una, se ignora) y su código lo asigna el servidor con la secuencia de RI-22, que `parkapp_app` no puede reiniciar; la corrección rechaza el cambio entre bicicleta y carro o moto con 400 `TIPO_NO_CORREGIBLE`. Desde S3-23, el historial valida también `desde` y `hasta` (días que existen, los dos o ninguno, en orden y sin `fecha`), `estado` (`ACTIVA`, `CERRADA` o `ANULADA`) y `operador` (un entero positivo que cabe en INTEGER), con 400 `ENTRADA_INVALIDA`; el rango no tiene máximo, porque cada respuesta trae como máximo 500 estadías. La bitácora (S3-24) valida `desde` y `hasta` (días que existen, `AAAA-MM-DD`, obligatorios y en orden, sin máximo, porque cada respuesta trae como máximo 500 eventos), `accion` (una de las 18 acciones como se guardan) y `usuario` (un entero positivo que cabe en INTEGER), y rechaza campos desconocidos o repetidos, con 400 `ENTRADA_INVALIDA`; la web revisa las dos fechas y su orden antes de pedirla |
| A-21 | E4 | T | El cliente envía horas, montos o tarifas para pagar menos. | El servidor asigna las horas; el cobro se calcula en el servidor con la tarifa y la gracia guardadas al ingreso. La API no recibe montos. | BR-11, BR-16 | Implementado: el servidor asigna la hora de ingreso y guarda en la estadía la tarifa y la gracia vigentes (S2-11); la salida no recibe cuerpo (lo que llegue se ignora), el servidor asigna la hora de salida y el usuario, y el cobro se calcula con `calculateFee` y la tarifa y la gracia guardadas en la estadía, con una prueba de integración de BR-11 que cambia la tarifa después del ingreso (S2-12). La corrección de un ingreso (S3-10) no recibe la hora de ingreso (un `horaIngreso` en el cuerpo responde 400, BR-16): el reemplazo copia en el servidor la hora de ingreso, el usuario que la registró, la gracia y el tope de la estadía anulada, y si cambia el tipo toma la tarifa de ese tipo vigente a la hora del ingreso (BR-11); el formulario la muestra sin campo para editarla. La corrección de una estadía cerrada (S3-21) tampoco recibe la hora de salida ni montos (un `horaSalida` o un `total` en el cuerpo responde 400): el reemplazo copia en el servidor las dos horas y los usuarios que las registraron, y el comprobante nuevo se calcula con `calculateFee`, la tarifa del tipo corregido vigente al ingreso y la gracia y el tope de la estadía anulada; el cuerpo solo trae el estado que vio el administrador (`estado`), que no cambia el cobro, y el formulario muestra las dos horas sin campos. La corrección de una salida (S3-22) solo recibe el id de la estadía que salió y el motivo (un `horaSalida` responde 400): el servidor cierra esa estadía con la hora de salida de la anulada y calcula su comprobante con su propia tarifa, gracia y tope, y rechaza un vehículo que entró después de esa salida (400 `INGRESO_POSTERIOR`). La web solo muestra el comprobante que responde la API |
| A-22 | E4 | T | Valores corruptos o alterados en la tarifa, la gracia o las horas producen un cobro equivocado (una salida anterior al ingreso daba −1 minutos y una tarifa en 0 cobraba $0, sin error). | `calculateFee` valida sus entradas y lanza `RangeError`. La prueba de RI-12 revisa cada minuto de un día con cuatro tarifas (5.764 casos). 23 pruebas y 100 % de cobertura en `fee.ts`. Desde S3-03, la base también rechaza una salida anterior al ingreso, una tarifa o un tope en 0, una gracia negativa y un comprobante cuyos montos no cuadran. | BR-05 a BR-08 · RI-05, RI-09, RI-10, RI-12 · NFR-20 | Implementado (S2-09); CHECK de la base: S3-03 (#6) |
| A-23 | E4 | I | Los errores muestran trazas, consultas SQL o versiones. | Manejador de errores con la forma única del ADR 0008; el detalle queda solo en el registro del servidor. Un `RangeError` de `calculateFee` responde `ERROR_INTERNO`. | NFR-07 · ADR 0008 | Implementado (S2-10); el `RangeError` de `calculateFee` en la salida responde 500 `ERROR_INTERNO`, con el detalle solo en el registro del servidor y sin escribir nada (S2-12) |
| A-24 | E4 | R | Un usuario niega haber registrado una salida o una anulación. | Bitácora con quién, qué, cuándo y desde qué IP, en la misma transacción de la acción. | NFR-12 · BR-12 · RI-17, RI-18 | Implementado en el inicio de sesión y los scripts de arranque (S2-10) y en el ingreso (S2-11: `INGRESO_REGISTRADO` e `INGRESO_RECHAZADO_PLACA_ACTIVA`, con usuario e IP, en la misma transacción; el rechazo se confirma antes de responder 409) y en la salida (S2-12: `SALIDA_REGISTRADA` con usuario e IP, en la misma transacción que cierra la estadía y crea el comprobante; un 409 no se registra) y en la configuración (S2-25: `TARIFA_CAMBIADA` y `PERIODO_GRACIA_CAMBIADO` con usuario e IP cuando el cambio sale de la web, en la misma transacción que crea la versión; desde los scripts de arranque siguen como eventos del sistema) y en el tope por periodo (S3-04: `TOPE_PERIODO_CAMBIADO` con usuario e IP al activarlo, cambiarlo o desactivarlo, en la misma transacción; no hay script de arranque para el tope) y en las cuentas (S3-07 y S3-08: `CUENTA_CREADA`, `CUENTA_DESACTIVADA` y `CUENTA_REACTIVADA` con el administrador y la IP, en la misma transacción) y en los cupos (S3-09: `CUPO_CAMBIADO` con el administrador y la IP, en la misma transacción que crea o cierra la versión; `INGRESO_RECHAZADO_SIN_CUPO` con el operador, la IP, la placa, el color, la marca y los vehículos dentro, confirmado antes de responder 409) y en la corrección de un ingreso (S3-10: `ESTADIA_CORREGIDA` con el administrador, la IP y el reemplazo, en la misma transacción que anula la estadía y crea el reemplazo; la estadía anulada conserva sus datos, el motivo, quién y cuándo; un 409 no se registra; desde S3-21 también al corregir una estadía cerrada, sin `SALIDA_REGISTRADA`, porque no hubo una salida nueva, y en la misma transacción que crea el comprobante nuevo; desde S3-22 también al corregir una salida, con el id de la estadía que se cerró en `detalle`) y en la anulación (S3-11: `ESTADIA_ANULADA` con el administrador y la IP, en la misma transacción que anula la estadía; la estadía anulada conserva su salida y su comprobante; si la estadía ya no está como la vio el administrador, nada se anula; un 409 no se registra) en el cambio de la propia contraseña (S3-16: `CONTRASENA_CAMBIADA` con el usuario y la IP, en la misma transacción que cambia el hash y cierra las demás sesiones; un rechazo no se registra) y en el restablecimiento de la contraseña de un operador (S3-17: `CONTRASENA_RESTABLECIDA` con el administrador y la IP, en la misma transacción que cambia el hash y cierra las sesiones de la cuenta; un rechazo no se registra). Desde S3-24, la bitácora se consulta en la app (US-14, FR-19): el administrador ve, en la sección "Bitácora", los eventos de un rango de días, por acción y por la cuenta que actuó, con la hora, la IP, el registro afectado (la placa o el código de una estadía, o el nombre de una cuenta) y el detalle en palabras. Solo lectura (NFR-12): ninguna ruta cambia ni borra un evento (`PUT`, `PATCH` y `DELETE` sobre `/api/bitacora` responden 404), y `parkapp_app` no puede actualizar ni borrar `evento_auditoria` (A-29) |
| A-25 | F4 | S | Un cliente falsifica su IP con `X-Forwarded-For` para evadir el límite de peticiones o alterar la bitácora. | Nginx reemplaza `X-Forwarded-For` y `X-Forwarded-Proto` en lugar de agregarles valores. La API escucha solo en la interfaz local y confía solo en ese proxy (`trust proxy` en `loopback`). | NFR-08, NFR-12 · arquitectura 6.3 | Implementado en Nginx (S2-06) y en la API (S2-10); el límite de peticiones (#50) cuenta por `req.ip`, que ya es la IP del cliente |
| A-26 | E4 | I | La bitácora guarda contraseñas o tokens. | Ningún evento guarda contraseñas ni tokens; se prueba en la historia que registra cada evento. | RI-14 | Implementado (S2-10) en los eventos de la sesión y de los scripts de arranque; cada historia prueba los suyos |
| A-27 | E3, E4 | D | Muchas peticiones o cuerpos grandes saturan la API. | `client_max_body_size 64k` en Nginx y AWS Shield Standard (incluido). Límite de 100 peticiones por minuto por IP en toda la API, y de 10 cada 15 minutos en el inicio de sesión y el cambio de la propia contraseña: 429 `DEMASIADAS_PETICIONES` con `Retry-After`, antes de verificar el `Origin` y de leer el cuerpo. | NFR-08 | Implementado (S2-06; límite de peticiones, #50). Los contadores viven en la memoria de la API (R23); un ataque desde muchas IP sigue en R6 |
| A-28 | E4 | D | El proceso de la API falla y el servicio queda caído. | systemd con `Restart=always`: volvió a escuchar unos 7 s después de matarlo. | NFR-17 | Implementado (S2-04) |
| A-53 | E2, E4 | I | Un usuario con sesión usa el historial de placas para fines ajenos al parqueadero (por ejemplo, seguir un vehículo) o lo entrega a terceros. | Solo cuentas activas con sesión, y solo consulta: nadie borra registros (BR-12). Cada consulta trae como máximo 500 estadías, sin los nombres de quienes las registraron. El filtro por operador (S3-23) es solo del administrador: a un operador se le responde 403, y la lista de cuentas con la que la web arma ese filtro sale de `GET /api/usuarios`, que también es solo del administrador. El rango de días no tiene máximo, pero no amplía lo que un usuario ya podía consultar: la búsqueda por placa ya abarcaba todos los días. No hay exportación ni reporte impreso del historial; si se agregan, serán solo del administrador, que decide qué se entrega a terceros como responsable del tratamiento (Ley 1581 de 2012). El resumen del recaudo (S3-18) no trae placas: solo totales, con el nombre y el correo de quien registró cada salida, y es solo del administrador. La exportación del recaudo (S3-19) también es solo del administrador y no lleva placas ni correos: el resumen y el detalle de cada comprobante, con el nombre de quien registró la salida y el motivo de cada anulación. El administrador decide a quién le entrega el archivo (el contador); RoloPark no lo envía. Como la placa, el código de una bicicleta (S3-20) no va en el detalle exportado. La bitácora (S3-24) muestra IPs, placas, códigos de bicicleta y nombres de cuentas solo al administrador: a un operador se le responde 403, y la lista de cuentas del filtro "Usuario" sale de `GET /api/usuarios`, también solo del administrador. Cada consulta trae como máximo 500 eventos, sin correos y sin contraseñas ni tokens (RI-14), y la bitácora no se exporta. | Requisitos 1.3 (decisión 5) · FR-18 · FR-19 | En parte (S3-06): sin registro de quién consultó qué placa; R14. Exportación del recaudo (S3-19): sin registro de cada exportación; R21. La consulta de la bitácora (S3-24) tampoco se registra (modelo de datos, 4.1), y R21 sigue abierto: la bitácora no muestra las exportaciones, porque no se registran |
| A-59 | E2, E4 | S, T | Alguien da el código de una bicicleta ajena para llevársela (los códigos son consecutivos y fáciles de adivinar), o un operador registra un carro o una moto como bicicleta para cobrar $10 por minuto y quedarse con la diferencia: una bicicleta no tiene placa, así que el sistema no puede comprobar qué vehículo es. | El código identifica la estadía, no autoriza el retiro: la salida muestra el color y la marca registrados para que el operador los compare con la bicicleta que sale (BR-04). El código nunca se repite ni se reinicia (RI-22). Cada ingreso y cada salida quedan con el operador y la IP; el recaudo muestra por tipo de vehículo y por operador los vehículos y el dinero, así que un aumento de bicicletas se nota al cuadrar caja; los cupos de bicicletas limitan cuántas entran; una corrección no convierte una bicicleta en carro o moto (400 `TIPO_NO_CORREGIBLE`), así que deshacer el engaño exige anular, con motivo y rastro. | BR-04 · BR-20 · RI-22 · US-15 | En parte (S3-20): la verificación depende del operador; R22 |

### 6.4 Base de datos y respaldos (E5, E6; F5, F10, F11 y F18)

| ID | Elemento o flujo | STRIDE | Amenaza | Control | Referencia | Estado |
|---|---|---|---|---|---|---|
| A-29 | E5 | T, E | Con la API comprometida (por ejemplo, por inyección SQL), el atacante borra datos, altera la bitácora o cambia el esquema. | Roles separados con permisos mínimos: `parkapp_app` no tiene DELETE en ninguna tabla ni puede crear o modificar tablas; en la bitácora solo consulta e inserta; en tarifa, gracia y estadía solo actualiza columnas concretas; no tiene permisos sobre `_prisma_migrations`. Las migraciones usan `parkapp_migrator`. Una prueba guardiana falla si una tabla nueva queda sin permisos o si `_prisma_migrations` concede alguno. En producción, `parkapp_app` inserta en la bitácora pero no borra. | NFR-12 · RI-13, RI-14 · ADR 0006 | Implementado (S2-19) |
| A-30 | E5 | I | Acceso directo a la base desde internet. | Subredes privadas sin ruta a internet y sin acceso público. El grupo `parkapp-db` solo acepta el 5432 desde `parkapp-web` y no tiene salida. | NFR-09 · arquitectura 6.3 | Implementado (S2-01 y S2-04) |
| A-31 | F5, F10 | I, T | Intercepción o alteración del tráfico entre el servidor y la base. | `rds.force_ssl = 1` y verificación estricta del certificado de RDS en las dos conexiones (TLS 1.3 verificado). | NFR-09 | Implementado (S2-04) |
| A-32 | E5, E6 | I | Lectura de los discos o de las instantáneas. | Cifrado en reposo con KMS en RDS y en sus respaldos; disco de la instancia cifrado. | NFR-09 | Implementado (S2-04 y S2-21) |
| A-33 | E5, E6 | T, D | Pérdida o alteración de datos por una migración equivocada, un borrado o una corrupción. | AWS Backup: instantánea diaria a las 4:30 a. m. que se conserva 7 días. Respaldos de RDS con recuperación a un punto de las últimas 24 horas. Protección contra borrado. Respaldo bajo demanda antes de una migración que cambie tablas existentes. Simulacro hecho el 24 y el 26 de noviembre de 2026: restauración a un punto en el tiempo en 40 minutos y desde AWS Backup en 13, con los datos iguales a producción, y corte por renombre (`docs/evaluacion.md`). | NFR-18 · ADR 0009 · arquitectura 6.7 | Implementado (S2-21); simulacro hecho (S3-12); R5 |
| A-34 | E6, E11 | E | El rol de AWS Backup, con la política administrada, puede modificar cualquier base de la cuenta (contraseña del maestro, protección contra borrado, retención). | Deny explícito sobre `rds:ModifyDBInstance` y `rds:ModifyDBCluster`. Verificado con el simulador de políticas (`explicitDeny`) y con un respaldo exitoso con el Deny puesto. | ADR 0009 · arquitectura 6.4 | Implementado (S2-21) |
| A-55 | E6, F18 | D | Un respaldo diario falla sin que nadie lo note, y el día que hace falta restaurar no hay una instantánea reciente. | Regla de EventBridge para los trabajos de AWS Backup en `FAILED`, `ABORTED` o `EXPIRED`, que avisa por correo a través de un tema de SNS; la política del tema solo deja publicar a la cuenta y a la regla. Probada con el patrón de la regla y un mensaje de prueba. | NFR-18 · ADR 0009 | Implementado (S3-14); cierra R4 |

### 6.5 Secretos, servidor y cuenta de AWS (E7, E10, E11; F6, F12, F13 y F16)

| ID | Elemento o flujo | STRIDE | Amenaza | Control | Referencia | Estado |
|---|---|---|---|---|---|---|
| A-35 | E7, E9 | I | Un secreto queda en el repositorio o en un archivo del servidor. | Parameter Store con `SecureString`; la URL de conexión vive solo en la memoria del proceso. El artefacto se arma con una lista explícita que no incluye ningún `.env`. Secret Protection de GitHub, con protección de push: rechaza un push que contenga un secreto reconocido. | NFR-10 · ADR 0006 | Implementado (S2-04 y S2-05); Secret Protection verificado el 4 de noviembre de 2026 |
| A-36 | F6, E7 | E | Desde el servidor se lee la contraseña del maestro u otros parámetros de la cuenta. | Deny explícito sobre todo parámetro fuera de `/parkapp/prod/`; la contraseña del maestro está en `/parkapp/admin/`. Verificado: `AccessDeniedException`. | NFR-10 · ADR 0006 · arquitectura 6.4 | Implementado (S2-04) |
| A-37 | E4, E11 | E | Con la API comprometida, el atacante se mueve a otros recursos de AWS o toma el servidor. | Rol de la instancia mínimo (Session Manager, lectura de `/parkapp/prod/` y descarga del bucket). IMDSv2 con límite de saltos 1. La API corre como `parkapp`, sin shell, y no puede modificar su código (dueño `root`). systemd con `NoNewPrivileges`, `ProtectSystem=full`, `ProtectHome` y `PrivateTmp`. Salida de red solo por 443 y al 5432 de la base. | ADR 0004, 0006 · arquitectura 6.3 y 6.4 | Implementado (S2-04) |
| A-38 | E10 | E | Acceso al servidor por SSH con una llave robada o por fuerza bruta. | Sin puerto 22 ni par de llaves. La administración es solo por Session Manager, autenticado con IAM y MFA. | ADR 0007 | Implementado (S2-04) |
| A-39 | F13, E11 | S, E | Alguien usa credenciales robadas de la cuenta de AWS. | Usuario raíz con MFA y sin llaves de acceso. Administrador persona con MFA, solo consola y sin llaves. | ADR 0007 · arquitectura 6.4 | Implementado (S2-01) |
| A-40 | E11 | R | Se niega o no se puede reconstruir una acción administrativa en AWS. | Historial de CloudTrail de 90 días; las sesiones de Session Manager quedan a nombre de la persona. | ADR 0007 | Implementado (S2-01 y S2-04) |
| A-41 | E11 | D | Un gasto descontrolado (minería en un servidor comprometido, un error de configuración o tráfico) agota los créditos y cierra la cuenta. | AWS Budgets de 30 USD sin créditos: alerta al 80 % y dos acciones automáticas al 100 % que detienen EC2 y RDS. Probado de punta a punta con un presupuesto temporal. | NFR-23 | Implementado (S2-07); R7 |
| A-42 | F12, E11 | E | Se abusa del rol de Budgets (*confused deputy*) para encender, borrar o modificar recursos. | Confianza solo en `budgets.amazonaws.com`, con `aws:SourceAccount` y `aws:SourceArn`. Política propia: solo detiene la instancia y la base del proyecto, solo a través de SSM (`aws:CalledVia`) y solo con los documentos de detener. Access Analyzer sin hallazgos; en el simulador, iniciar, terminar, borrar y modificar dan `implicitDeny`. | NFR-23 · arquitectura 6.4 | Implementado (S2-07) |
| A-51 | F16, E10 | I | La contraseña del primer administrador, o la nueva de un administrador que olvidó la suya, queda en el historial de la terminal, en la lista de procesos o en la salida del script. | Los scripts la reciben por la entrada estándar, nunca como argumento: se lee con `read -s` y se envía con `printf`, que es un comando interno de bash. El historial guarda solo el nombre de la variable. Los scripts se niegan a leerla de una terminal y no la imprimen. | NFR-10 · RI-14 | Implementado (S2-10; script de recuperación, S3-15) |
| A-52 | F16, E5 | T, R, E | Los scripts de arranque sobrescriben la contraseña de una cuenta existente, cargan una tarifa ilegal o cambian la configuración sin dejar rastro, o alguien usa el script de recuperación para tomar la cuenta de un administrador. | Corren solo por Session Manager (IAM con MFA; la sesión queda a nombre de la persona en CloudTrail) y con `parkapp_app`, no con el maestro. `create-admin.js` nunca modifica una cuenta existente. El script de recuperación solo cambia la contraseña de una cuenta de administrador (la de un operador la restablece un administrador desde la aplicación, FR-05), revoca sus sesiones abiertas y la deja con el cambio de contraseña pendiente (RI-16). Quien entra a AWS con MFA ya podía leer Parameter Store y usar el maestro: el script no le da un poder nuevo, y reemplaza un cambio a mano en la base por un camino con rastro. La tarifa no puede superar el tope legal vigente y solo se carga a nombre de una cuenta de administrador activa. Cada cambio queda en la bitácora como evento del sistema, sin usuario ni IP (`CONTRASENA_RESTABLECIDA` en la recuperación). | NFR-12 · FR-05 · BR-10, BR-11, BR-15 · RI-16, RI-18 · ADR 0006 | Implementado (S2-10; script de recuperación, S3-15) |

### 6.6 Despliegue (E8, E9, E10; F7 a F9 y F15)

| ID | Elemento o flujo | STRIDE | Amenaza | Control | Referencia | Estado |
|---|---|---|---|---|---|---|
| A-43 | F7, F8 | S | Otro repositorio, otra rama o un repositorio que reutilice el nombre asume el rol de despliegue. | OIDC: el rol exige `aud = sts.amazonaws.com` y un `sub` exacto (`StringEquals`) con los ID inmutables del dueño y del repositorio y la rama `main`. No hay llaves de AWS guardadas en GitHub. | NFR-10 · ADR 0007 | Implementado (S2-05) |
| A-44 | F8, E10 | T, E | Un flujo comprometido ejecuta comandos arbitrarios en el servidor. | Documento propio `ParkApp-Deploy`, no `AWS-RunShellScript`: el rol solo puede ejecutarlo, y solo en instancias con `Proyecto=parkapp`. Los parámetros `Commit` (`^[0-9a-f]{7}$`) y `Sha256` (`^[0-9a-f]{64}$`) tienen `allowedPattern`: un `Commit` con `; id` se rechazó con `InvalidParameters`. | ADR 0007 | Implementado (S2-05) |
| A-45 | F7, F9, E8 | T | El artefacto se altera entre la compilación y el servidor. | El flujo calcula el SHA-256 y el documento lo verifica antes de extraer. Bucket privado, cifrado y solo con HTTPS. El código extraído es de `root`, así que la API no puede modificarlo. | ADR 0007 | Implementado (S2-05) |
| A-46 | E9 | T, E | Un script de instalación de npm malicioso obtiene credenciales de AWS o corre en producción. | Los scripts de npm (backend y web) corren solo en el job "Test and package", que no tiene `id-token`. El servidor no ejecuta `npm ci`: recibe el artefacto ya compilado. | NFR-11 · ADR 0007 | Implementado (S2-05 y S2-08) |
| A-47 | E9, F15 | T | Llega a `main` código sin revisar, que no compila o con errores de tipos. | Ruleset `protect-main`: pull request obligatorio, sin *force push* y con las verificaciones obligatorias "Backend tests and build" y "Web build" (incluye la revisión de tipos con `tsc`). | NFR-19 | Implementado (S2-03 y S2-08); sin análisis estático: R13 |
| A-48 | E9 | T | Una dependencia con una vulnerabilidad conocida llega a producción. | `npm audit` al cierre de cada sprint en el backend y en la web; `package-lock.json` versionado. El 4 de noviembre de 2026: 0 vulnerabilidades en los dos. | NFR-11 | Implementado; advertencias aceptadas en #5, resueltas: R12; aviso de deprecación de `pg` bajo carga: R19 |
| A-49 | E9 | I | Los registros públicos de GitHub Actions revelan datos de la infraestructura. | El ARN del rol, el bucket y la instancia son secretos de GitHub; `mask-aws-account-id: true`. El flujo no imprime la salida de Run Command (muestra el servidor de RDS), solo su estado. | NFR-10 | Implementado (S2-05) |
| A-50 | E9, E14 | S, T | Alguien toma la cuenta de GitHub del mantenedor, fusiona código malicioso y lo despliega. | Verificación en dos pasos en GitHub, activada el 4 de noviembre de 2026 por un hallazgo de este modelo: hasta ese día, la cuenta entraba solo con contraseña, mientras AWS y Cloudflare ya pedían un segundo factor. El despliegue pasa por las verificaciones obligatorias y por `ParkApp-Deploy`, con su vuelta atrás automática. | NFR-19 · ADR 0007 | Implementado (S2-13); un solo mantenedor: R11 |

## 7. Protección contra CSRF (ADR 0003)

Esta sección es la especificación que implementa S2-10 (US-01).

### 7.1 Por qué hacen falta dos controles

La cookie de sesión viaja sola en cada petición a `/api`, así que otro sitio
podría hacer que el navegador envíe una petición autenticada. `SameSite=Strict`
evita que el navegador mande la cookie desde otro sitio, pero un subdominio cuenta
como el mismo sitio, y la protección depende del navegador. La verificación de
`Origin` es independiente de la cookie y rechaza también las peticiones que vengan
de un subdominio. El inicio de sesión también se protege: sin la verificación,
otro sitio podría iniciar sesión en el navegador del operador con la cuenta del
atacante (*login CSRF*).

### 7.2 Cookie de sesión

| Atributo | Valor | Motivo |
|---|---|---|
| Nombre | `sesion` | Contrato en español (ADR 0008). |
| Valor | Token aleatorio de 256 bits en base64url | En la base solo se guarda su hash SHA-256 (ADR 0003). |
| `HttpOnly` | Sí | JavaScript no puede leerla (A-10). |
| `Secure` | Sí | Solo viaja por HTTPS (A-02). Los navegadores la aceptan también en `http://localhost`, así que funciona en desarrollo. |
| `SameSite` | `Strict` | No se envía desde otros sitios (A-14). |
| `Path` | `/api` | No se envía al pedir la página ni los archivos estáticos (ADR 0003). |
| `Domain` | Sin el atributo | La cookie queda solo para `rolopark.com`, sin subdominios. |
| `Max-Age` | 43200 (12 horas) | Igual al máximo de NFR-04. El servidor aplica además la expiración por inactividad de 30 minutos y la revocación; la cookie no reemplaza esas verificaciones. |

- Cada inicio de sesión exitoso crea una sesión y un token nuevos (A-16).
- Cerrar sesión revoca la sesión en la base y borra la cookie con el mismo nombre,
  `Path` y atributos (`res.clearCookie` con las mismas opciones).
- La API debe usar `app.set("trust proxy", "loopback")`, para que `req.secure` y
  `req.ip` reflejen lo que envía Nginx (A-25).

### 7.3 Verificación de `Origin`

1. **Qué peticiones:** toda petición a `/api` con un método distinto de `GET`,
   `HEAD` y `OPTIONS`. Incluye `POST /api/sesion` (iniciar sesión) y
   `DELETE /api/sesion` (cerrarla).
2. **Dónde:** en la cadena de middleware, antes de la sesión (arquitectura 5.1).
   Una petición rechazada no consulta la base ni toca la sesión.
3. **Regla:** el encabezado `Origin` debe existir y ser igual, carácter por
   carácter, al origen configurado. Se rechaza si falta, si vale `null` o si es
   cualquier otro valor. No se compara por prefijo, sufijo ni expresión regular
   (`https://rolopark.com.ejemplo.net` debe fallar), y no se usa `Referer` como
   respaldo: Chrome, Edge y Firefox (NFR-22) envían `Origin` en toda petición que
   no sea `GET` ni `HEAD`.
4. **Origen configurado:** variable de entorno `APP_ORIGIN`, opcional, con
   `https://rolopark.com` por defecto. Así, `start.sh` del servidor no cambia. En
   desarrollo, el `.env` local define `APP_ORIGIN=http://localhost:5173`: el proxy
   de Vite reenvía el `Origin` del navegador sin cambiarlo. `config.ts` valida al
   arrancar que sea un origen (esquema y nombre, con puerto opcional, sin ruta ni
   barra final) y, si no lo es, falla como con `PORT`.
5. **Respuesta al rechazar:** 403 con
   `{ "error": { "codigo": "ORIGEN_NO_PERMITIDO", "mensaje": "..." } }`. Es un
   código propio de la historia (ADR 0008 lo permite). No se usa
   `ACCESO_DENEGADO`, porque en el ADR 0008 ese código va unido al evento de
   auditoría de un rol sin permiso, y aquí puede no haber usuario.
6. **Registro:** el rechazo no va a la bitácora. Queda en el registro del servidor
   con el método, la ruta sin parámetros de consulta y el valor de `Origin`
   recibido; nunca la cookie.
7. **Rutas:** un `GET` nunca modifica datos (convención del ADR 0008). Es lo que
   permite no verificar `Origin` en los métodos seguros.
8. **Sin CORS:** la API no envía encabezados `Access-Control-Allow-*`, así que el
   navegador bloquea cualquier petición de otro origen que necesite verificación
   previa.
9. **Aplicación web:** usa URL relativas (`/api/...`) y el `fetch` por defecto,
   que envía la cookie solo al mismo origen. No usa `credentials: 'include'`. Los
   cuerpos van en JSON con `Content-Type: application/json`, y la API solo
   interpreta JSON (`express.json()`): un formulario de otro sitio no puede
   enviar JSON sin verificación previa. Es una tercera capa, no un control en el
   que se confíe.
10. **Nginx:** no necesita cambios. `proxy_pass` no toca `Origin`, y
    `Referrer-Policy: same-origin` (S2-08) hace que el navegador envíe el origen
    real en los `POST` y `DELETE` del mismo origen.

### 7.4 Pruebas para los criterios de S2-10

| Petición | Resultado esperado |
|---|---|
| `POST /api/sesion` sin `Origin` | 403 `ORIGEN_NO_PERMITIDO`; no se crea sesión ni evento de auditoría |
| `POST /api/sesion` con `Origin: null` | 403 `ORIGEN_NO_PERMITIDO` |
| `POST /api/sesion` con `Origin: https://ejemplo.net` | 403 `ORIGEN_NO_PERMITIDO` |
| `POST /api/sesion` con `Origin: https://rolopark.com.ejemplo.net` | 403 `ORIGEN_NO_PERMITIDO` |
| `POST /api/sesion` con `Origin: http://rolopark.com` (otro esquema) | 403 `ORIGEN_NO_PERMITIDO` |
| `POST /api/sesion` con `Origin: https://www.rolopark.com` | 403 `ORIGEN_NO_PERMITIDO` (`www` solo redirige) |
| `POST /api/sesion` con el origen configurado | Llega a la ruta (200, 400 o 401, según el cuerpo); nunca `ORIGEN_NO_PERMITIDO` |
| `DELETE /api/sesion` con una cookie válida y un `Origin` ajeno | 403 `ORIGEN_NO_PERMITIDO`, y la sesión sigue válida |
| `GET /api/salud` sin `Origin` | 200 (los métodos seguros no se verifican) |
| Inicio de sesión exitoso | `Set-Cookie` con `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/api` y `Max-Age=43200`, sin `Domain` |
| Arranque con `APP_ORIGIN=https://rolopark.com/` (barra final) | La API no arranca y el error nombra la variable |

### 7.5 Alternativas descartadas

- **Token anti-CSRF (sincronizado o de doble envío):** en el mismo origen, con
  `SameSite=Strict` y `Origin`, no agrega protección y obliga a la web a pedir y
  reenviar el token.
- **Encabezado `Sec-Fetch-Site`:** los navegadores de NFR-22 lo envían, pero sería
  una tercera verificación. Se puede agregar después sin cambiar la web.
- **Prefijo `__Host-` en la cookie:** exige `Path=/`, que contradice el ADR 0003.
  Ver R10.

## 8. Riesgos residuales

| ID | Riesgo | Por qué se acepta | Mitigación actual | Se revisa |
|---|---|---|---|---|
| R1 | **Resuelto.** Al cierre del Sprint 2 no había límite de peticiones, bloqueo por intentos fallidos ni lista de contraseñas filtradas (NFR-02 en parte, NFR-03 y NFR-08). | — | Desde el #50 (1 al 3 de diciembre de 2026): bloqueo tras 5 intentos fallidos (NFR-03), límite de peticiones por IP (NFR-08) y rechazo de las contraseñas comunes, filtradas o iguales al correo (NFR-02); ver A-17. Quedan los riesgos residuales R23 y R24. | Cerrado |
| R2 | La verificación del rol es básica; la matriz completa no se prueba (NFR-05). | Replaneación del 26 de octubre. | Al cierre del Sprint 2 solo hay un administrador: las cuentas de operador llegan con US-02 (Sprint 3). La configuración de la tarifa y del periodo de gracia (S2-25) y la del tope por periodo (S3-04) ya responden 403 `ACCESO_DENEGADO` a un operador y lo registran en la bitácora, con pruebas como `parkapp_app`. | Sprint 3 ("Test the full permission matrix") |
| R3 | La base todavía no tiene los triggers de integridad: transiciones de estado, versiones que se cierran una sola vez, tarifa no mayor que el tope, un comprobante por cada estadía cerrada y reglas del reemplazo (RI-04, RI-06, RI-08, RI-09, RI-11 y RI-19 en parte). | Se dividió S3-03 (#6) en dos partes para entregar primero las restricciones que más protegen. | Desde S3-03: CHECK de RI-01, RI-03, RI-05, RI-07, RI-09, RI-10, RI-12, RI-17 y RI-18, e índices únicos parciales, incluido el de una estadía activa por placa, así que dos ingresos simultáneos de la misma placa ya no pueden quedar activos (BR-03). `UPDATE` solo por columna (S2-19), validación de `calculateFee` (S2-09) y verificación del tope en la API (S2-25). | Sprint 3 (#6, segunda parte) |
| R4 | **Resuelto.** No había aviso si un respaldo de AWS Backup fallaba. | — | Desde el 23 de noviembre de 2026, EventBridge y SNS avisan por correo de los trabajos en `FAILED`, `ABORTED` o `EXPIRED` (A-55, S3-14). | Cerrado |
| R5 | La recuperación a un punto en el tiempo cubre solo 24 horas, y los respaldos están en la misma cuenta y región: quien tome la cuenta podría borrar la base y sus respaldos. | Límites del plan gratuito (retención de RDS de 1 día y sin funciones entre regiones). | MFA en las personas, protección contra borrado, CloudTrail y el Deny del rol de respaldos. | Al pasar al plan de pago (ADR 0009) |
| R6 | No hay protección contra denegación de servicio de capa 7 (sin AWS WAF ni proxy de Cloudflare) y hay una sola instancia. | Costo, y NFR-16 pide 99 %, alcanzable con una instancia (ADR 0002, arquitectura 6.9). | AWS Shield Standard, el límite de 64 KB por petición y el límite de peticiones por IP de la API (#50), que no frena un ataque desde muchas IP. | Si un parqueadero empieza a usar la app |
| R7 | La acción de Budgets detiene el sistema sin aprobación, y no es un tope en tiempo real (Budgets se actualiza hasta tres veces al día; detener no deja el costo en cero; RDS se enciende sola a los 7 días). | Decisión del 2 de noviembre de 2026: no hay usuarios reales. | Alerta al 80 % por correo; encendido manual documentado. | Si un parqueadero empieza a usar la app |
| R8 | No hay monitor externo del vencimiento del certificado: Let's Encrypt ya no avisa por correo, y el monitor de disponibilidad (S3-14) no mira la fecha de vencimiento. | El certificado actual vence el 30 de enero de 2027, después de la sustentación, y la renovación automática está verificada. | `certbot-renew.timer` renueva 30 días antes. Si el certificado llegara a vencer, la consulta HTTPS del monitor falla y avisa en menos de 5 minutos (A-54), aunque ya con el sitio caído. | Backlog (vigilar la fecha de vencimiento) |
| R9 | HSTS sin `preload`: la primera visita de un navegador nuevo puede empezar por HTTP. | `preload` es difícil de revertir y obliga a todos los subdominios. | Redirección 301 a HTTPS con nombre fijo; cookie con `Secure`. | Si la app se ofrece a más parqueaderos (después de diciembre de 2026) |
| R10 | La cookie no usa el prefijo `__Host-`, porque el ADR 0003 fija `Path=/api`: un subdominio en manos de un atacante podría escribir cookies para el dominio. | Hoy no existe otro subdominio que `www`, que solo redirige desde el mismo Nginx. | DNS con verificación en dos pasos; la verificación exacta de `Origin` rechaza peticiones desde subdominios; cada inicio de sesión crea un token nuevo. | Si se agrega un subdominio |
| R11 | Una sola persona administra GitHub, AWS y Cloudflare, y nadie más revisa sus cambios. | Proyecto individual. | MFA o verificación en dos pasos en las tres cuentas (en GitHub, desde el 4 de noviembre de 2026); pull request y CI obligatorios; CloudTrail. | Si se suma otra persona al proyecto |
| R12 | **Resuelto.** Advertencias de dependencias transitivas de la CLI de Prisma, aceptadas en #5 (PR #19): GHSA-3f6p-5ww8-9rcr y GHSA-rgwj-5xj2-c3m3 de `mysql2` (dependencia de `prisma`), y GHSA-ggr8-5vv4-36mx de `deepmerge-ts` (dependencia de `@prisma/config`). Desde #57, la CLI es dependencia de producción y viaja en el artefacto. | — | Prisma 7.10.1 (#55) trae `mysql2` 3.24.4 y `deepmerge-ts` 8.0.2. `npm audit` del 4 de noviembre de 2026 y del cierre del Sprint 2 (13 de noviembre de 2026): 0 vulnerabilidades en el backend y en la web. | Cerrado; NFR-11 sigue con `npm audit` al cierre de cada sprint |
| R13 | No hay análisis estático de seguridad del código propio: CodeQL no está configurado en el repositorio. | No estaba en el alcance del Sprint 2. | TypeScript estricto, pruebas en la CI, revisión en cada pull request y `npm audit` para las dependencias. | Sprint 3 (configuración predeterminada de CodeQL, antes de las historias de cuentas y anulaciones) |
| R14 | No queda registro de quién consultó el historial de una placa (A-53). | Decisión del Product Owner del 15 de noviembre de 2026: el operador necesita consultar el historial cuando el administrador no está, y la bitácora de consultas queda para después. | Solo consulta, con sesión de una cuenta activa; sin exportación; cada cuenta es personal y se desactiva, no se borra (requisitos 1.3, decisiones 3 y 5). | Backlog (registrar en la bitácora las consultas del historial) |
| R15 | **Resuelto.** El administrador conocía la contraseña inicial de cada operador que creaba, mientras no existiera el cambio obligatorio del primer inicio de sesión (RI-16). | — | Desde S3-16 (US-05), la API exige el cambio antes de cualquier otra acción y la contraseña nueva debe ser distinta de la asignada (A-57). Lo mismo aplica a las cuentas del script de arranque y a las contraseñas del script de recuperación. | Cerrado |
| R16 | Un operador registra la salida de un vehículo que sigue dentro para liberar un cupo, o deja entrar un vehículo sin registrarlo cuando no quedan cupos (BR-19). | El sistema no ve los espacios físicos (sin sensores): cuenta los vehículos con las estadías registradas. | Toda salida emite un comprobante que el operador debe cuadrar, con su usuario y su IP; cada rechazo por cupo queda en la bitácora con la placa y el operador, así que un rechazo seguido de una salida y un ingreso del mismo usuario en segundos deja rastro; el marcador no coincide con el parqueadero; el ingreso se bloquea en el servidor, en la misma transacción, con un candado por tipo de vehículo, y un carro no puede registrarse como moto porque el formato de la placa no lo permite (RI-01); desde S3-18, el resumen del recaudo muestra los vehículos y el dinero de cada operador en el periodo, para cuadrarlos con lo que entrega. | US-14 (consultar la bitácora) |
| R17 | Un administrador corrige el tipo de un vehículo que sigue dentro, por ejemplo de carro a moto, para que se cobre menos, o le cambia la placa (BR-17). Desde S3-21 también puede corregir una estadía cerrada para emitir un comprobante más bajo y quedarse con la diferencia, que BR-17 manda arreglar fuera del sistema. Desde S3-22 también puede pasar una salida a otra estadía con un cobro menor, por ejemplo de un carro a una moto que siga dentro. | Corregir es una atribución del administrador por diseño (FR-21), sin un segundo aprobador: cada parqueadero tiene un solo responsable. | La corrección no borra ni edita: la estadía anulada conserva los datos originales, y `ESTADIA_CORREGIDA` guarda quién, cuándo y desde qué IP, con el motivo en la estadía anulada; para pasar un carro a moto también hay que cambiar la placa, porque el formato no lo permite (RI-01); un operador recibe 403 registrado; el Historial muestra la estadía anulada y su reemplazo. En una estadía cerrada, el comprobante anterior queda anulado con su número a la vista ("N.º X · Anulado" en el Historial), el nuevo dice a cuál reemplaza, el recaudo cuenta el anterior en los anulados y el archivo exportado lo lista con su motivo; la página muestra la diferencia que hay que cobrar o devolver. Al corregir una salida, la estadía cerrada por error vuelve a aparecer dentro, así que el vehículo que de verdad salió tiene que coincidir con uno que ya no está, y `ESTADIA_CORREGIDA` guarda las dos estadías. | US-14 (consultar la bitácora) y mostrar el motivo y el reemplazo en el Historial (backlog) |
| R18 | Un administrador anula una estadía cerrada para quedarse con lo cobrado (BR-12). | Anular es una atribución del administrador por diseño (FR-15), sin un segundo aprobador; el operador, que es quien cobra, no puede anular (requisitos 1.3, decisión 2). | La anulación no borra nada: la estadía conserva su salida y su comprobante, con quién anuló, cuándo y el motivo, y `ESTADIA_ANULADA` guarda la IP; el consecutivo del comprobante no se reutiliza, así que un número anulado queda a la vista; un operador recibe 403 registrado; el Historial muestra la estadía anulada; desde S3-18, el resumen del recaudo muestra aparte los comprobantes anulados del periodo (cantidad y valor), así que una anulación después del cobro se nota al cuadrar caja; desde S3-19, el archivo exportado lista cada comprobante anulado con su motivo, para el contador. | US-14 (consultar la bitácora, con quién anuló y el motivo) |
| R19 | Bajo carga concurrente, `pg` 8.23.1 avisa (`DeprecationWarning`) que llamar a `client.query()` mientras el cliente ya ejecuta otra consulta dejará de funcionar en `pg` 9. Viene de `@prisma/adapter-pg` 7.10.1, no del código propio, que no lanza consultas en paralelo. | Hoy es solo un aviso: 0 errores en las 12.937 peticiones de la prueba de carga (S3-13, `docs/evaluacion.md`). | `backend/package.json` pide `pg` 8 (`^8.23.1`) y `package-lock.json` fija la versión, así que `pg` 9 no llega sin un cambio explícito. | Al actualizar Prisma o `pg`: no subir a `pg` 9 hasta que `@prisma/adapter-pg` lo soporte (backlog) |
| R20 | El administrador que restablece la contraseña de un operador conoce la temporal, y podría iniciar sesión con ella antes que el operador y cambiarla (US-04). | Es la forma de recuperar una cuenta de operador sin correo (sección 1.3, decisión 3, de los requisitos). | Mientras la contraseña no cambie, la cuenta solo puede cambiarla o cerrar sesión (RI-16, A-57); la bitácora guarda `CONTRASENA_RESTABLECIDA` con el administrador y la IP, seguido del inicio de sesión y de `CONTRASENA_CAMBIADA` desde esa IP; el operador lo nota porque la temporal ya no le sirve, y sus registros siguen a su nombre. | US-14 (consultar la bitácora) |
| R21 | No queda registro de cada exportación del recaudo: la bitácora no dice quién exportó qué periodo ni cuándo (A-53). | Registrarla exige una migración del tipo de acción de la bitácora, y el archivo no tiene placas ni correos; solo lo exporta el administrador, que es el responsable del tratamiento (Ley 1581 de 2012). | Solo el administrador (un operador recibe 403 registrado); sin placas ni correos; un periodo de hasta 31 días por archivo; cada cuenta es personal y se desactiva, no se borra. | Sigue abierto después de US-14 (S3-24): la bitácora ya se consulta, pero registrar las exportaciones exige una acción nueva y una migración. Se revisa si un parqueadero empieza a usar la app |
| R22 | Una bicicleta no tiene placa: un operador puede registrar un carro o una moto como bicicleta para cobrar menos, y quien conozca un código puede reclamar una bicicleta ajena (A-59). | Los parqueaderos identifican las bicicletas por su color (`docs/diagnostico.md`, parqueadero A), y la versión simple de BR-20 sigue esa práctica, sin fichas físicas ni fotos. | El operador compara el color y la marca a la salida (BR-04); cada ingreso y cada salida quedan con el operador y la IP; el recaudo por tipo de vehículo y por operador deja ver un aumento de bicicletas; los cupos de bicicletas; la corrección no cambia una bicicleta a carro o moto. | Visita a los parqueaderos (cómo controlan hoy las bicicletas, y si entregan fichas numeradas) y US-14 (consultar la bitácora) |
| R23 | El límite de peticiones (NFR-08) tiene tres límites conocidos: sus contadores viven en la memoria de la API, así que un despliegue o un reinicio los pone en cero; todos los operadores de un parqueadero salen a internet por la misma IP y comparten los 10 intentos cada 15 minutos; y si se activa el proxy de Cloudflare, todos los clientes llegarían con una IP de Cloudflare. | Hay una sola instancia y un solo parqueadero; guardar los contadores en la base agregaría una escritura a cada petición. 10 intentos alcanzan para un cambio de turno. | El bloqueo de NFR-03 sí está en la base y no se reinicia. Cloudflare sigue en "DNS only"; `docs/arquitectura.md` (6.3) dice qué cambiar en Nginx si se activa el proxy. | Si un parqueadero empieza a usar la app, o antes de activar el proxy de Cloudflare |
| R24 | Quien conoce el correo de una cuenta, incluida la del administrador, puede mantenerla bloqueada (A-60). | NFR-03 bloquea la cuenta, no la IP: bloquear por IP no sirve en un parqueadero donde todos salen por la misma IP, y el CAPTCHA y la MFA quedaron fuera del alcance del #50. | Mensaje genérico, correos no públicos, límite por IP, restablecimiento de US-04 y script de recuperación; la bitácora guarda cada intento con la IP. | US-14 (consultar la bitácora), y si un parqueadero empieza a usar la app |
| R25 | La corrección de una estadía cerrada cambia el recaudo del día de su salida, aunque ese periodo ya se haya exportado o cuadrado: el comprobante nuevo cuenta ese día y el anterior pasa a los anulados (BR-17, FR-20). | La corrección no tiene límite de antigüedad (decisión del Product Owner del 6 de diciembre de 2026, S3-21): el reemplazo conserva las horas de la salida, y contar el comprobante nuevo el día de la corrección exigiría guardar la hora de cada comprobante (una migración). | `ESTADIA_CORREGIDA` guarda cuándo se corrigió, quién y desde qué IP; el recaudo y el archivo exportado muestran el comprobante anulado y el nuevo con su número; volver a exportar el periodo muestra la diferencia. | US-14 (consultar la bitácora) y, si hiciera falta, un límite de antigüedad o un aviso al corregir una estadía de un periodo anterior (backlog) |

## 9. Mantenimiento del modelo

- El modelo se revisa al cierre de cada sprint (S2-18 y la revisión del Sprint 3).
- También se actualiza cuando una historia agrega un elemento, un flujo o un
  límite (como el monitor externo y el aviso de respaldos de S3-14, o un
  subdominio nuevo), o cuando cambia un control.
- Cuando una historia implementa un control **Planeado**, su pull request lo pasa
  a **Implementado** y cita la tarea.
- El documento no incluye números de cuenta, ARN, ID de recursos ni direcciones IP,
  porque el repositorio es público.

## 10. Referencias

- Shostack, A. (2014). *Threat Modeling: Designing for Security*. Wiley.
- Microsoft. *Microsoft Threat Modeling Tool threats* (categorías STRIDE).
  https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats
- OWASP. *Cross-Site Request Forgery Prevention Cheat Sheet*.
  https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
- `docs/requisitos.md` (sección 3.1), `docs/reglas-de-negocio.md`,
  `docs/modelo-datos.md` (reglas de integridad), `docs/arquitectura.md`
  (secciones 5 y 6) y los ADR 0002 a 0009.

## Historial de cambios

| Versión | Fecha | Cambios |
|---|---|---|
| 1.0 | 4 de noviembre de 2026 | Versión inicial: elementos, flujos, límites de confianza y diagrama; tabla STRIDE con los controles del Sprint 2; especificación de la protección contra CSRF para S2-10; riesgos residuales, con las advertencias de Prisma aceptadas en #5 marcadas como resueltas. Hallazgo: la cuenta de GitHub no tenía verificación en dos pasos; se activó el mismo día (A-50). (#8) |
| 1.1 | 7 de noviembre de 2026 | Cierre de S2-10: A-02 (cookie), A-10, A-14 a A-16, A-18, A-25 y A-26 pasan a Implementado; A-17, A-20, A-23 y A-24, en parte. Flujo F16 (scripts de arranque por Session Manager) y amenazas A-51 y A-52. (#40) |
| 1.2 | 10 de noviembre de 2026 | Cierre de S2-11: A-20 pasa a Implementado en `/api/estadias`; A-19 (verificación básica), A-21 (hora de ingreso, tarifa y gracia asignadas por el servidor) y A-24 (bitácora del ingreso y del rechazo), en parte. R3 incluye la falta del índice único de una estadía activa por placa. (#41) |
| 1.3 | 11 de noviembre de 2026 | Cierre de S2-12: A-21 (hora de salida y cobro en el servidor), A-23 (el `RangeError` de `calculateFee`) y A-24 (bitácora de la salida) pasan a Implementado. A-19 y A-20 incluyen la ruta de la salida. (#42) |
| 1.4 | 13 de noviembre de 2026 | S2-25 (US-11 y US-12): A-19 incluye la verificación del rol en `/api/tarifas` y `/api/periodo-gracia` (403 `ACCESO_DENEGADO` registrado en la bitácora); A-20, el esquema de esas rutas; y A-24, los cambios de tarifa y de periodo de gracia con usuario e IP desde la web. (#48) |
| 1.5 | 13 de noviembre de 2026 | Revisión al cierre del Sprint 2 (S2-18): R12 con el `npm audit` del cierre (0 vulnerabilidades en el backend y en la web); R13 sin la razón del código pequeño; R1 y R2 al cierre del Sprint 2, y R2 con el 403 de la configuración de tarifas (S2-25); A-09 con las fuentes de S2-24 servidas desde el mismo origen, sin excepciones en la CSP. (#47) |
| 1.6 | 14 de noviembre de 2026 | S3-03 (#6), primera parte: CHECK de integridad e índices únicos parciales en la base. A-22 incluye la validación de la base; R3 queda solo con los triggers pendientes (RI-04, RI-06, RI-08, RI-09, RI-11 y RI-19 en parte). |
| 1.7 | 15 de noviembre de 2026 | S3-04 (#14), tope por periodo: A-19, A-20 y A-24 incluyen `/api/tope-periodo` (403 registrado a un operador, esquema del cuerpo y `TOPE_PERIODO_CAMBIADO` con usuario e IP); R2 con el 403 de la configuración del tope. |
| 1.8 | 15 de noviembre de 2026 | S3-06 (#101), historial: A-19 con la consulta del historial para los dos roles (requisitos 1.3, decisión 5); A-20 con el esquema de `fecha`, `placa` y `tipoVehiculo`; amenaza A-53 (uso indebido del historial de placas) y riesgo residual R14 (sin registro de las consultas). |
| 1.9 | 16 de noviembre de 2026 | S3-07 (#105) y S3-08 (#106), cuentas de operador: A-19 y A-20 incluyen `/api/usuarios` (403 registrado a un operador y esquema del cuerpo y del `id`); A-24 con `CUENTA_CREADA`, `CUENTA_DESACTIVADA` y `CUENTA_REACTIVADA` con usuario e IP; A-15: desactivar revoca las sesiones en la misma transacción; riesgo residual R15 (el administrador conoce la contraseña inicial hasta US-05). |
| 1.10 | 19 de noviembre de 2026 | S3-09 (#110), cupos por tipo de vehículo: A-19 con `POST /api/cupos` (403 registrado a un operador); A-20 con el esquema de `/api/cupos`; A-24 con `CUPO_CAMBIADO` e `INGRESO_RECHAZADO_SIN_CUPO`; riesgo residual R16 (salida falsa para liberar un cupo, o ingreso sin registro cuando no quedan cupos). |
| 1.11 | 22 de noviembre de 2026 | S3-10 (#116), corrección de un ingreso: A-19 con `POST /api/estadias/{id}/correccion` (403 registrado a un operador; la web muestra "Corregir" solo al administrador); A-20 con el esquema estricto de la corrección; A-21: la hora de ingreso del reemplazo la copia el servidor; A-24 con `ESTADIA_CORREGIDA`; riesgo residual R17 (un administrador corrige un vehículo para cobrar menos). |
| 1.12 | 22 de noviembre de 2026 | S3-11 (#121), anulación sin reemplazo: A-19 con `POST /api/estadias/{id}/anulacion` (403 registrado a un operador; la web muestra "Anular" solo al administrador); A-20 con el esquema estricto de la anulación; A-24 con `ESTADIA_ANULADA`; riesgo residual R18 (un administrador anula una estadía cerrada para quedarse con lo cobrado). |
| 1.13 | 26 de noviembre de 2026 | Objetivo 4. S3-14 (#128): elemento E15 (monitor externo), flujos F17 (consulta de `/api/salud`) y F18 (aviso de respaldos fallidos), EventBridge y SNS en E11 y en el diagrama; amenazas nuevas A-54 (caída inadvertida) y A-55 (respaldo fallido sin aviso); R4 resuelto; R8 aclara que el monitor no vigila el vencimiento del certificado. S3-12 (#126): A-33 con el simulacro de restauración hecho. S3-13 (#127): riesgo residual R19 (aviso de deprecación de `pg` bajo carga) y A-48 remite a él. |
| 1.14 | 26 de noviembre de 2026 | S3-15 (#131), script de recuperación: el flujo F16 incluye el restablecimiento de la contraseña de un administrador; A-51 y A-52 cubren el script (solo cuentas de administrador, sesiones revocadas, cambio de contraseña pendiente y `CONTRASENA_RESTABLECIDA` como evento del sistema). La recuperación por correo sigue fuera del alcance. |
| 1.15 | 27 de noviembre de 2026 | S3-16 (#134), cambio de la propia contraseña y cambio obligatorio (RI-16): amenazas nuevas A-56 (una sesión robada cambia la contraseña) y A-57 (quien asignó una contraseña actúa en nombre del usuario); A-17, A-20 y A-24 con el cambio de contraseña; R15 resuelto. |
| 1.16 | 28 de noviembre de 2026 | S3-17 (#135), restablecer la contraseña de un operador desde la web (US-04): A-19, A-20 y A-24 con la ruta nueva; riesgo residual R20 (el administrador conoce la temporal). |
| 1.17 | 28 de noviembre de 2026 | S3-18 (#140), resumen del recaudo (US-15): A-19 y A-20 con `GET /api/recaudo` (solo el administrador; periodo de hasta 31 días validado); A-53 aclara que el resumen no trae placas; R16 con el resumen por operador y R18 con los comprobantes anulados aparte. |
| 1.18 | 28 de noviembre de 2026 | S3-19 (#143), exportación del recaudo (US-15): A-19 y A-20 con `GET /api/recaudo/comprobantes`; A-53 con el archivo exportado (sin placas ni correos); amenaza nueva A-58 (inyección de fórmulas en el CSV); R18 con los anulados en el archivo; riesgo residual R21 (sin registro de cada exportación). |
| 1.19 | 29 de noviembre de 2026 | S3-20 (#147), bicicletas (BR-20): A-20 con `BICICLETA` en el ingreso, la corrección (`TIPO_NO_CORREGIBLE`), el historial, las tarifas y los cupos, y el código asignado por el servidor (RI-22); A-53 sin el código en el detalle exportado; amenaza nueva A-59 (código adivinado o un carro registrado como bicicleta) y riesgo residual R22. |
| 1.20 | 3 de diciembre de 2026 | #50, endurecimiento del inicio de sesión (NFR-02, NFR-03 y NFR-08): A-17 implementado con el bloqueo, el límite de peticiones y la lista de contraseñas comunes o filtradas; A-56 con el límite estricto (una contraseña actual incorrecta no cuenta para el bloqueo); A-25 y A-27 con el límite de peticiones; amenaza nueva A-60 (bloqueo deliberado de una cuenta cuyo correo se conoce); R1 resuelto, R6 actualizado y riesgos residuales nuevos R23 (contadores en memoria, IP compartida, proxy de Cloudflare) y R24 (bloqueo deliberado). |
| 1.21 | 6 de diciembre de 2026 | S3-21 (#154), corregir una estadía cerrada con un comprobante nuevo (FR-21): A-19 con la corrección de una estadía cerrada desde el Historial; A-21 (la hora de salida y los montos no se reciben, el servidor copia las horas y calcula el comprobante nuevo); A-24 (`ESTADIA_CORREGIDA` sin `SALIDA_REGISTRADA`); R17 ampliado a las estadías cerradas (comprobante más bajo y la diferencia por fuera); riesgo nuevo R25 (el recaudo de un periodo ya exportado cambia). |
| 1.22 | 7 de diciembre de 2026 | S3-22 (#157), corregir una salida registrada a la estadía equivocada (FR-22): A-19 con `POST /api/estadias/{id}/correccion-salida` y el botón "Corregir salida"; A-21 (solo se reciben la estadía que salió y el motivo; el servidor copia la hora y rechaza un vehículo que entró después); A-24 (`ESTADIA_CORREGIDA` con la estadía cerrada en `detalle`); R17 ampliado (pasar una salida a una estadía con un cobro menor). |
| 1.23 | 8 de diciembre de 2026 | S3-23 (#162), filtros del historial por rango de días, estado y operador (FR-18): A-19 con el 403 registrado a un operador que filtra por operador y el filtro "Operador" solo para el administrador; A-20 con la validación de `desde`, `hasta`, `estado` y `operador`; A-53 (el filtro por operador y la lista de cuentas son solo del administrador, el historial sigue sin nombres y el rango sin máximo no amplía lo que ya se podía consultar). |
| 1.24 | 8 de diciembre de 2026 | S3-24 (#163), consulta de la bitácora (US-14, FR-19): A-19 con `GET /api/bitacora` (solo el administrador; 403 registrado a un operador) y la sección "Bitácora" solo para el administrador; A-20 con la validación de `desde`, `hasta`, `accion` y `usuario`; A-24 (la bitácora se consulta en la app, solo lectura); A-53 (la bitácora muestra IPs, placas y nombres de cuentas solo al administrador, sin correos y sin exportación); R21 sigue abierto (las exportaciones no se registran). |
| 1.25 | 8 de diciembre de 2026 | S3-25 (#166), documentos del cierre del Sprint 3: la tarea S3-23 se cita con su issue (#162) y no con su primer pull request (#160), en la línea Tarea y en la fila 1.23. Sin cambios en amenazas, controles ni riesgos. |
