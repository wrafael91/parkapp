# Modelo de datos

| Campo | Valor |
|---|---|
| Proyecto | RoloPark — Sistema de Gestión de Parqueaderos |
| Tarea | S1-04 (#5), S2-23 (#71), S3-03 (#6), S3-04 (#14), S3-09 (#110), S3-10 (#116), S3-11 (#121), S3-13 (#127), S3-15 (#131), S3-16 (#134), S3-20 (#147), S3-21 (#154), S3-22 (#157), S3-23 (#162), S3-24 (#163), #50, S3-25 (#166) |
| Versión | 1.19 — 8 de diciembre de 2026 |

Este documento se deriva de los requisitos (`docs/requisitos.md`) y de las
reglas de negocio (`docs/reglas-de-negocio.md`). Se desarrolla en tres niveles:
conceptual (qué entidades existen y cómo se relacionan), lógico (atributos,
claves y restricciones) y físico (esquema de Prisma sobre PostgreSQL).

## 1. Modelo conceptual

### 1.1 Entidades

| Entidad | Qué representa | Origen |
|---|---|---|
| Usuario | Persona que usa el sistema, con rol de operador o administrador. Se desactiva, nunca se borra. | FR-01 a FR-06 |
| Sesión | Sesión abierta de un usuario. Permite expirarla y revocarla de inmediato. | FR-01, FR-02, NFR-04 |
| Tope legal | Valor máximo por minuto aplicable al parqueadero, por tipo de vehículo, con la norma que lo origina. Solo cambia por migración. | BR-10, BR-15, FR-16 |
| Tarifa | Valor por minuto que cobra el parqueadero, por tipo de vehículo. Cada cambio crea una versión nueva. | BR-09, BR-10, BR-11, FR-16 |
| Periodo de gracia | Minutos iniciales sin cobro. Cada cambio crea una versión nueva. | BR-08, BR-11, FR-17 |
| Tope por periodo | Valor máximo que se cobra por cada periodo de horas de una estadía, igual para todos los tipos de vehículo. Puede estar desactivado. Cada cambio crea una versión nueva. | BR-11, BR-18, FR-23 |
| Cupos | Número de vehículos de un tipo que caben en el parqueadero. Puede no estar configurado (sin límite). Cada cambio crea una versión nueva. Los cupos libres no se guardan: se calculan con las estadías activas. | BR-19 |
| Estadía | Paso de un vehículo por el parqueadero: datos del vehículo observados al ingreso, ingreso, salida y, si aplica, anulación. | BR-01 a BR-04, BR-11 a BR-13, BR-16, BR-17; FR-07 a FR-12, FR-15, FR-21, FR-22 |
| Comprobante | Constancia del cobro de una estadía cerrada, con los valores aplicados. | BR-05 a BR-07, BR-14, BR-18; FR-13, FR-14 |
| Evento de auditoría | Registro inmutable de una acción: quién, qué, cuándo y desde qué IP. | FR-19, NFR-03, NFR-05, NFR-12 |

FR-10, FR-11, FR-18 y FR-20 son consultas sobre Estadía y Comprobante; no
requieren entidades propias.

### 1.2 Diagrama

```mermaid
erDiagram
    USUARIO ||--o{ SESION : "abre"
    USUARIO ||--o{ ESTADIA : "registra el ingreso"
    USUARIO |o--o{ ESTADIA : "registra la salida"
    USUARIO |o--o{ ESTADIA : "anula"
    USUARIO ||--o{ TARIFA : "crea"
    USUARIO ||--o{ PERIODO_GRACIA : "crea"
    USUARIO ||--o{ TOPE_PERIODO : "crea"
    USUARIO ||--o{ CUPO : "crea"
    USUARIO |o--o{ EVENTO_AUDITORIA : "origina"
    TOPE_LEGAL ||--o{ TARIFA : "limita"
    TARIFA ||--o{ ESTADIA : "se aplica a"
    PERIODO_GRACIA ||--o{ ESTADIA : "se aplica a"
    TOPE_PERIODO |o--o{ ESTADIA : "se aplica a"
    ESTADIA ||--o| COMPROBANTE : "genera"
    ESTADIA |o--o| ESTADIA : "reemplaza a"
```

### 1.3 Decisiones de modelado

1. **No hay entidad Vehículo.** Los datos del vehículo (placa, tipo, color y
   marca) se guardan en cada estadía tal como se observaron al ingreso, y la
   verificación de salida (BR-04) se hace contra esa observación. No es
   redundancia: en el dominio, la placa no determina el color ni la marca. Una
   placa clonada (BR-03) son dos vehículos físicos con la misma placa, y una
   tabla de vehículos con la placa como clave los mezclaría en uno solo. Ningún
   requisito necesita un perfil de vehículo; las mensualidades están fuera de
   alcance.
2. **Las sesiones se guardan en el servidor.** NFR-04 exige que cerrar sesión o
   desactivar una cuenta invalide el acceso de inmediato, lo que solo es posible
   si el servidor consulta el estado de la sesión en cada petición. El mecanismo
   de transporte se decide en la arquitectura (S1-06).
3. **El sistema atiende un solo parqueadero**, como establece el anteproyecto.
   Por eso no hay entidad Parqueadero: el tope legal guarda el valor aplicable a
   este parqueadero, incluida la condición de Sello Oro y la norma que lo origina
   (BR-15). Atender varios parqueaderos queda en el backlog del producto.
4. **Toda salida genera un comprobante, aunque el cobro sea $0** por el periodo
   de gracia. Así, cada estadía cerrada tiene exactamente un comprobante, y el
   resumen de recaudo (FR-20) cuadra con las salidas registradas. El comprobante
   es una entidad propia porque es un documento con numeración consecutiva y
   con los valores cobrados, distinto del hecho de la estadía.
5. **La anulación es parte de la estadía.** Anular una estadía anula también su
   comprobante, si lo tiene (FR-15). Una estadía activa también se puede anular
   si se registró por error.
6. **Una corrección crea un reemplazo, no edita.** Corregir una placa, un tipo de vehículo o una salida equivocada anula la estadía errada y crea otra que la  reemplaza y apunta a ella. El reemplazo copia las horas que el servidor registró en la anulada, de modo que la corrección no pierde la hora real de ingreso ni permite digitar horas (BR-16, BR-17). La estadía anulada queda intacta como evidencia (RI-04).

## 2. Modelo lógico

### 2.1 Convenciones

- Nombres en español, en minúscula, con guion bajo y sin tildes (`hora_ingreso`).
- Identificadores enteros secuenciales.
- Dinero en pesos colombianos enteros, sin decimales.
- Fechas y horas con zona horaria, siempre asignadas por el servidor (BR-16).
- Las entidades versionadas (tope legal, tarifa, periodo de gracia y tope por
  periodo) usan `vigente_desde` y `vigente_hasta`; `vigente_hasta` nulo indica la
  versión vigente.
- El tipo, la obligatoriedad y la descripción de cada atributo se detallan en
  el diccionario de datos (sección 4).

### 2.2 Diagrama

```mermaid
erDiagram
    USUARIO {
        int id PK
        text nombre
        text correo UK "en minúsculas"
        text hash_contrasena
        rol rol "OPERADOR o ADMINISTRADOR"
        bool activo
        bool debe_cambiar_contrasena
        timestamptz bloqueado_hasta "nulo si no está bloqueado"
        timestamptz creado_en
    }
    SESION {
        int id PK
        int usuario_id FK
        text token_hash UK "SHA-256 del token"
        text ip
        timestamptz creada_en
        timestamptz ultima_actividad_en
        timestamptz expira_en "máximo 12 horas"
        timestamptz revocada_en "nulo si no se revocó"
    }
    TOPE_LEGAL {
        int id PK
        tipo_vehiculo tipo_vehiculo "CARRO, MOTO o BICICLETA"
        int valor_minuto "COP"
        bool con_sello_oro
        text norma
        timestamptz vigente_desde
        timestamptz vigente_hasta "nulo si está vigente"
    }
    TARIFA {
        int id PK
        tipo_vehiculo tipo_vehiculo
        int valor_minuto "COP, no supera el tope"
        int tope_legal_id FK
        timestamptz vigente_desde
        timestamptz vigente_hasta "nulo si está vigente"
        int creada_por_id FK
    }
    PERIODO_GRACIA {
        int id PK
        int minutos
        timestamptz vigente_desde
        timestamptz vigente_hasta "nulo si está vigente"
        int creado_por_id FK
    }
    TOPE_PERIODO {
        int id PK
        int horas "de 1 a 24"
        int valor "COP por periodo"
        timestamptz vigente_desde
        timestamptz vigente_hasta "nulo si está vigente"
        int creado_por_id FK
    }
    CUPO {
        int id PK
        tipo_vehiculo tipo_vehiculo
        int cupos "de 0 a 10.000"
        timestamptz vigente_desde
        timestamptz vigente_hasta "nulo si está vigente"
        int creado_por_id FK
    }
    ESTADIA {
        int id PK
        text placa "normalizada"
        tipo_vehiculo tipo_vehiculo
        text color
        text marca "opcional"
        estado_estadia estado "ACTIVA, CERRADA o ANULADA"
        timestamptz hora_ingreso
        int ingreso_por_id FK
        int tarifa_id FK
        int periodo_gracia_id FK
        int tope_periodo_id FK "nulo si no había tope al ingreso"
        timestamptz hora_salida "nulo si sigue activa"
        int salida_por_id FK "nulo si sigue activa"
        timestamptz anulada_en "nulo si no se anuló"
        int anulada_por_id FK "nulo si no se anuló"
        text motivo_anulacion "nulo si no se anuló"
        int reemplaza_a_id FK, UK "nula si no es un reemplazo"
    }
    COMPROBANTE {
        int id PK
        int consecutivo UK
        int estadia_id FK, UK
        int minutos_completos
        int subtotal "COP"
        int descuento_tope "COP"
        int ajuste_redondeo "COP"
        int total "COP"
    }
    EVENTO_AUDITORIA {
        bigint id PK
        accion_auditoria accion
        int usuario_id FK "nulo si no se identificó"
        text entidad "nulo si no hay entidad afectada"
        int entidad_id "nulo si no hay entidad afectada"
        jsonb detalle "opcional"
        text ip "nulo en eventos del sistema"
        timestamptz ocurrido_en
    }
    USUARIO ||--o{ SESION : "abre"
    USUARIO ||--o{ ESTADIA : "registra el ingreso"
    USUARIO |o--o{ ESTADIA : "registra la salida"
    USUARIO |o--o{ ESTADIA : "anula"
    USUARIO ||--o{ TARIFA : "crea"
    USUARIO ||--o{ PERIODO_GRACIA : "crea"
    USUARIO ||--o{ TOPE_PERIODO : "crea"
    USUARIO ||--o{ CUPO : "crea"
    USUARIO |o--o{ EVENTO_AUDITORIA : "origina"
    TOPE_LEGAL ||--o{ TARIFA : "limita"
    TARIFA ||--o{ ESTADIA : "se aplica a"
    PERIODO_GRACIA ||--o{ ESTADIA : "se aplica a"
    TOPE_PERIODO |o--o{ ESTADIA : "se aplica a"
    ESTADIA ||--o| COMPROBANTE : "genera"
    ESTADIA |o--o| ESTADIA : "reemplaza a"
```

### 2.3 Reglas de integridad

Cada regla se implementa en PostgreSQL y se verifica con pruebas automatizadas
(S3-03, #6; antes S1-05). La sección 3.2 dice cómo se implementa cada una.

| ID | Regla | Origen |
|---|---|---|
| RI-01 | La placa se guarda en mayúsculas, sin espacios ni guiones, con el formato de su tipo: tres letras y tres números para carro; tres letras, dos números y una letra para moto. Una bicicleta no tiene placa: su estadía guarda en `placa` el código que le asigna el sistema, B y el número sin ceros a la izquierda (RI-22). | BR-02, BR-20, FR-08 |
| RI-02 | Una placa, o el código de una bicicleta, tiene como máximo una estadía activa. | BR-03, BR-20, FR-09 |
| RI-03 | El estado de la estadía es coherente con sus datos: una activa no tiene salida; una cerrada tiene hora y usuario de salida; una anulada tiene fecha, usuario y motivo de anulación. | BR-12, FR-15 |
| RI-04 | Las únicas transiciones de estado válidas son de activa a cerrada, de activa a anulada y de cerrada a anulada. Una estadía anulada no cambia: si sus datos estaban equivocados, se corrige con una estadía de reemplazo (RI-19).| BR-12 |
| RI-05 | La hora de salida no es anterior a la de ingreso. | BR-16 |
| RI-06 | La tarifa de la estadía corresponde a su tipo de vehículo. La tarifa, el periodo de gracia y el tope por periodo son los vigentes al momento del ingreso; si no había tope vigente, la estadía no tiene tope. | BR-11, BR-18 |
| RI-07 | Hay como máximo una versión vigente de tarifa, de tope legal y de cupos por tipo de vehículo, una de periodo de gracia y una de tope por periodo. En toda versión, `vigente_hasta` es posterior a `vigente_desde`. | BR-11, BR-15, BR-18, BR-19 |
| RI-08 | Las versiones de tope legal, tarifa, periodo de gracia, tope por periodo y cupos no se modifican; solo se cierran, una sola vez. | BR-11, BR-15, BR-18, BR-19 |
| RI-09 | La tarifa vigente es mayor que cero y no supera el tope legal vigente de su tipo de vehículo. Se verifica al crear una tarifa y al cambiar un tope. | BR-10, BR-15 |
| RI-10 | El periodo de gracia es un número entero de minutos mayor o igual a cero. | BR-08, US-12 |
| RI-11 | Toda estadía con salida registrada tiene exactamente un comprobante, y solo esas estadías lo tienen. La salida y el comprobante se registran en la misma transacción. | FR-13, FR-14 |
| RI-12 | En el comprobante, el total es el subtotal menos el descuento por tope y el ajuste por redondeo; el descuento está entre $0 y el subtotal, el ajuste está entre $0 y $49, y el total es múltiplo de $50. Una vez emitido, no se modifica. | BR-06, BR-07, BR-12, BR-18 |
| RI-13 | No se borran usuarios, estadías ni comprobantes. | BR-12; requisitos, sección 1.3 |
| RI-14 | La bitácora de auditoría es de solo inserción, y ningún evento guarda contraseñas ni tokens. | NFR-12 |
| RI-15 | El correo de cada usuario es único, sin distinguir mayúsculas de minúsculas. | FR-01 |
| RI-16 | Toda contraseña asignada por otra persona (cuenta nueva, restablecimiento o script de arranque) debe cambiarse en el primer inicio de sesión. | FR-03, FR-05; requisitos, sección 1.3 |
| RI-17 | En la bitácora, `entidad` y `entidad_id` van juntos: ambos tienen valor o ambos son nulos. | NFR-12; catálogo de la sección 4.1 |
| RI-18 | En la bitácora, la IP solo puede ser nula si el evento no tiene usuario, como en la creación del primer administrador con el script de despliegue. | NFR-12; catálogo de la sección 4.1 |
| RI-19 | Una estadía de reemplazo apunta a una estadía anulada distinta de sí misma, cada estadía anulada tiene como máximo un reemplazo, y el reemplazo conserva la hora de ingreso de la anulada; si la anulada estaba cerrada, el reemplazo nace cerrado, con la misma hora y el mismo usuario de salida y su propio comprobante (RI-11), lo que no es una transición de estado (RI-04). | BR-16, BR-17 |
| RI-20 | El tope por periodo dura un número entero de horas, de 1 a 24, y su valor es un número entero de pesos mayor que cero. | BR-18 |
| RI-21 | Los cupos de un tipo de vehículo son un número entero de 0 a 10.000. | BR-19 |
| RI-22 | El número del código de una bicicleta lo da una secuencia, en el orden de llegada: nunca se reinicia ni entrega dos veces el mismo número, y `parkapp_app` puede tomar el siguiente pero no reiniciarla. | BR-20, FR-25 |

### 2.4 Decisiones del modelo lógico

1. **Identificadores enteros secuenciales.** El control de acceso es por rol,
   no por propiedad del registro: un operador puede consultar cualquier estadía
   activa. La seguridad no depende de que los identificadores sean difíciles de
   adivinar, sino de que la API verifique el rol en cada petición (NFR-05).
2. **Toda contraseña asignada por otra persona debe cambiarse** (RI-16). Si el
   administrador conociera la contraseña de un operador, podría actuar en su
   nombre, y se perdería la trazabilidad de quién hizo cada registro.
3. **Un cambio de tope no puede dejar ilegal la tarifa vigente** (RI-09). La
   migración que cambia un tope falla si la tarifa vigente lo supera; primero el
   administrador ajusta su tarifa. El sistema nunca cambia precios por su cuenta.
4. **El token de sesión se guarda como hash.** El cliente recibe un token
   aleatorio y la base solo guarda su huella SHA-256. Si la base se filtra, las
   sesiones activas no se pueden usar.
5. **El comprobante guarda los resultados del cálculo, no sus parámetros.**
   Minutos, subtotal, descuento por tope, ajuste y total quedan fijos al
   emitirse, para que un cambio futuro en el código de cálculo no altere
   comprobantes ya emitidos. La tarifa, la gracia y el tope aplicados no se
   copian: se obtienen de la estadía, y sus versiones son inmutables (RI-08). El
   subtotal sigue siendo minutos completos por tarifa, y el descuento muestra lo
   que el tope le quitó (BR-14).
6. **Los intentos fallidos se cuentan en la bitácora.** El bloqueo de NFR-03 se
   calcula con los eventos de inicio de sesión fallido de los últimos 15 minutos;
   el usuario solo guarda hasta cuándo está bloqueado. La cuenta empieza otra vez
   después del último inicio de sesión exitoso o del último restablecimiento de
   la contraseña de la cuenta: un operador desbloqueado por el administrador
   (US-04) no vuelve a quedar bloqueado con su primer error. Cada intento con
   contraseña incorrecta toma un candado de la cuenta
   (`pg_advisory_xact_lock(3, usuario_id)`) antes de contar, para que varios
   intentos simultáneos no se salten el bloqueo; el candado se toma después de
   verificar la contraseña, así que la espera nunca retiene un cálculo de
   Argon2id. Al vencer, `bloqueado_hasta` queda con la hora pasada: no hace falta
   borrarlo.
7. **Desactivar el tope cierra la versión vigente sin crear otra.** No existe
   una versión "sin tope", porque sus horas y su valor no tendrían sentido: si
   no hay versión vigente, no hay tope. Por eso `estadia.tope_periodo_id` es
   opcional, a diferencia de la tarifa y la gracia: nulo significa que al ingreso
   no había tope, y la estadía se cobra por minuto aunque después se active uno
   (BR-11). El tope es general y no por tipo de vehículo (BR-18), así que no
   tiene `tipo_vehiculo`.
8. **Los cupos libres no se guardan.** Se calculan en cada ingreso como los
   cupos vigentes del tipo menos sus estadías activas, así que no hay un
   contador que pueda desviarse de los registros (BR-19). Quitar el límite de un
   tipo cierra su versión vigente sin crear otra, como al desactivar el tope. La
   estadía no guarda los cupos con los que entró: a diferencia de la tarifa, no
   cambian su cobro. Para que dos ingresos del mismo tipo no tomen el último
   cupo a la vez, cada ingreso y cada cambio de cupos toma un candado de
   PostgreSQL por tipo de vehículo (`pg_advisory_xact_lock`) hasta el final de
   su transacción; las salidas y anulaciones no lo toman, porque solo liberan
   cupos. La corrección de una estadía activa toma el del tipo del reemplazo
   (decisión 9); la de una cerrada no lo toma (decisión 11). La corrección de
   una salida toma el del tipo de la estadía que vuelve a quedar activa
   (decisión 12).
9. **Una corrección anula la estadía y crea su reemplazo; no la edita** (BR-12,
   BR-17). Esta decisión describe la de una estadía activa; la de una cerrada
   está en la decisión 11. El reemplazo copia de la anulada la hora de ingreso, el usuario que
   registró el ingreso, la gracia y el tope; si el tipo de vehículo cambia, toma
   la tarifa de ese tipo vigente a la hora del ingreso (BR-11, RI-06). Quien
   corrige queda en `anulada_por_id` de la anulada y en `ESTADIA_CORREGIDA`, que
   apunta al reemplazo y, al corregir un ingreso, no lleva `detalle`: los datos
   anteriores siguen en la estadía anulada. La corrección toma el candado del
   tipo del reemplazo antes de leer la estadía, así que un ingreso de ese tipo
   que espera cuenta el reemplazo y la misma placa no queda activa dos veces; y
   anula solo si la estadía sigue activa, así que una salida y una corrección
   simultáneas no se hacen las dos. No revisa cupos: el vehículo ya está dentro
   (BR-19).
10. **Una anulación no tiene reemplazo y solo libera cupos** (BR-12, FR-15).
    La estadía pasa a anulada con quién, cuándo y el motivo, y conserva todo lo
    demás: si estaba cerrada, su hora de salida y su comprobante, que queda
    anulado porque su estadía lo está (decisión 5). `ESTADIA_ANULADA` apunta a
    la estadía y no lleva `detalle`: el motivo queda en ella. La página envía
    el estado que le mostró al administrador (activa o cerrada), y la anulación
    se hace solo si la estadía sigue así, también al escribirla: una salida o
    una corrección que llegó antes, o durante la petición, la detiene, y el
    administrador no anula un comprobante que no vio. No toma el candado por
    tipo de vehículo, como la salida (decisión 8).
11. **La corrección de una estadía cerrada crea un reemplazo cerrado con un
    comprobante nuevo** (BR-17, FR-21). La estadía pasa a anulada con quién,
    cuándo y el motivo, y conserva su salida y su comprobante, que queda
    anulado porque su estadía lo está (decisión 5): el comprobante no se edita
    ni se pasa al reemplazo (RI-12), y su número no se vuelve a usar. El
    reemplazo nace cerrado: copia lo mismo que en la decisión 9 y, además, la
    hora de salida y el usuario que la registró, que es quien recibió el
    dinero; por eso el recaudo lo cuenta el día de la salida original y para
    ese usuario (FR-20). En la misma transacción recibe un comprobante nuevo,
    con el siguiente número y el cobro recalculado con su tarifa y con la
    gracia y el tope de la anulada (BR-11), aunque solo cambien el color o la
    marca: toda estadía cerrada tiene exactamente un comprobante (RI-11).
    `ESTADIA_CORREGIDA` apunta al reemplazo, sin `detalle`, y no se registra
    `SALIDA_REGISTRADA`, porque no hubo una salida nueva. La página envía el
    estado que le mostró al administrador (activa o cerrada; sin estado, activa,
    como la pantalla de operación), y la anulación se hace solo si la estadía
    sigue así, también al escribirla: una anulación u otra corrección que llegó
    antes la detiene, y una corrección que la pantalla de operación envió
    cuando la estadía ya había salido sigue rechazándose. No toma el candado
    por tipo de vehículo ni revisa RI-02: el reemplazo no ocupa cupo ni queda
    activo, así que el vehículo puede estar dentro otra vez (decisión 8).
12. **La corrección de una salida registrada a la estadía equivocada cambia
    dos estadías en una transacción** (BR-17, FR-22). La estadía cerrada por
    error pasa a anulada con quién, cuándo y el motivo, y conserva su salida y
    su comprobante, que queda anulado (decisión 5). Su reemplazo es activo:
    copia los datos del vehículo, la hora y el usuario del ingreso, la tarifa,
    la gracia y el tope (RI-19). La estadía del vehículo que realmente salió no
    se reemplaza: pasa de activa a cerrada, que es la transición de una salida
    (RI-04), con la hora de salida de la anulada y el usuario que la registró,
    que es quien recibió el dinero; por eso el recaudo la cuenta ese día y para
    ese usuario (FR-20). En la misma transacción recibe un comprobante nuevo,
    con el siguiente número y el cobro calculado con su propia tarifa, gracia
    y tope (BR-11, RI-11). `ESTADIA_CORREGIDA` apunta al reemplazo y lleva en
    `detalle` el id de la estadía que se cerró (`estadia_cerrada`); no se
    registra `SALIDA_REGISTRADA`. La corrección toma el candado del tipo de la
    estadía que vuelve a quedar activa, porque su vehículo vuelve a ocupar un
    cupo y su placa vuelve a quedar activa (RI-02), y no revisa cupos, porque
    el vehículo nunca salió (BR-19). Después bloquea las dos filas
    (`SELECT ... FOR UPDATE`, en orden de id) y las vuelve a leer: la que se
    anula debe seguir cerrada y la que se cierra, activa, así que una salida,
    una anulación u otra corrección de cualquiera de las dos que llegó antes la
    detiene, y una que llega después espera y la encuentra cambiada. El
    vehículo elegido no puede haber entrado después de esa salida (RI-05).

## 3. Modelo físico

El esquema físico está en `backend/prisma/schema.prisma`, sobre PostgreSQL 16.
Las reglas de integridad que Prisma no puede declarar (CHECK, índices únicos
parciales y triggers) se agregan a mano en migraciones (sección 3.2).

### 3.1 Decisiones del modelo físico

1. **Nombres en inglés en el código y en español en la base.** Los modelos,
   atributos y valores de enumeración de Prisma usan los nombres en inglés del
   glosario. Las tablas, columnas y valores en la base usan los nombres en
   español del modelo lógico, mediante `@@map` y `@map`. Así, la base coincide
   uno a uno con el diagrama de la sección 2.2, y el código sigue la convención
   en inglés.
2. **Toda cuenta nueva debe cambiar su contraseña.** `debe_cambiar_contrasena`
   es verdadero por defecto, porque quien crea una cuenta conoce su contraseña
   inicial (RI-16).
3. **El consecutivo del comprobante puede tener saltos.** Lo genera una
   secuencia de PostgreSQL, que es única y creciente pero no reutiliza los
   números de transacciones revertidas. Es aceptable porque el comprobante no es
   una factura electrónica. Una numeración sin saltos exigiría bloquear un
   contador en cada salida, lo que obligaría a registrar las salidas una por
   una aunque haya varios operadores.
4. **Entidad e IP opcionales en la bitácora.** Algunos eventos no afectan una
    entidad, como un acceso denegado o un inicio de sesión fallido con un correo
    que no existe. Otros no vienen de una petición HTTP y no tienen IP, como la
    creación del primer administrador con el script de despliegue. Por eso
    `entidad`, `entidad_id` e `ip` son opcionales, con las condiciones de RI-17 y
    RI-18.
5. **El código de la bicicleta va en la columna `placa`** (BR-20). Así, el
   índice de RI-02 también garantiza una estadía activa por código (ninguna
   placa de carro o moto empieza por una letra y un número), y la lista, la
   búsqueda, el historial y el comprobante lo muestran sin columnas nuevas. El
   número sale de la secuencia `codigo_bicicleta_seq`, que, como la del
   comprobante (decisión 3), puede tener saltos y no reutiliza números. No se
   reinicia cada día: una bicicleta que pasa la noche dentro chocaría con la del
   día siguiente que recibiera el mismo número.

### 3.2 Restricciones de integridad en la base

Tres migraciones de S3-03 (#6) agregan las restricciones CHECK y los índices
únicos parciales: `add_stay_constraints`, `add_version_constraints` y
`add_receipt_audit_email_constraints`, del 14 de noviembre de 2026. La migración
`add_period_cap` de S3-04 (#14) crea la tabla `tope_periodo` con sus restricciones
(RI-07, RI-20) y rehace `comprobante_valores_validos` con el descuento por tope
(RI-12). La migración `add_capacity` de S3-09 (#110) crea la tabla `cupo` con
sus restricciones (RI-07, RI-21) sin cambiar las tablas existentes. Las migraciones
`add_bicycle_type` y `add_bicycle_code_and_cap` de S3-20 (#147) agregan
`BICICLETA` al tipo de vehículo (en dos migraciones, porque PostgreSQL no deja
usar un valor nuevo de un enumerado en la misma transacción que lo agrega),
rehacen `estadia_placa_formato` con el código de la bicicleta, crean la
secuencia de RI-22 y cargan el tope legal de bicicletas. Las reglas que necesitan triggers llegan en la segunda parte de S3-03. Cada restricción tiene una prueba
en `backend/src/integrity.test.ts` que la viola y espera el error con su nombre,
como `parkapp_app` (o como dueño de la tabla en el tope legal, que la aplicación
no puede escribir).

| Regla | En PostgreSQL | Estado |
|---|---|---|
| RI-01 | CHECK `estadia_placa_formato`, rehecho con el código de la bicicleta (S3-20) | Implementada (S3-03 y S3-20) |
| RI-02 | Índice único parcial `estadia_placa_activa_unica` (placa, solo estadías activas) | Implementada (S3-03) |
| RI-03 | CHECK `estadia_estado_coherente`, con motivo de anulación no vacío | Implementada (S3-03) |
| RI-04 | Trigger de transiciones de estado; debe permitir que el reemplazo de una estadía cerrada se cree cerrado, con su comprobante en la misma transacción (decisión 11) | Pendiente (S3-03, segunda parte) |
| RI-05 | CHECK `estadia_salida_posterior_ingreso` | Implementada (S3-03) |
| RI-06 | Trigger que compara la tarifa, la gracia y el tope por periodo con la estadía | Pendiente (S3-03, segunda parte) |
| RI-07 | CHECK `tope_legal_vigencia_valida`, `tarifa_vigencia_valida`, `periodo_gracia_vigencia_valida`, `tope_periodo_vigencia_valida` y `cupo_vigencia_valida`; índices únicos parciales `tope_legal_vigente_unico`, `tarifa_vigente_unica`, `periodo_gracia_vigente_unico`, `tope_periodo_vigente_unico` y `cupo_vigente_unico` | Implementada (S3-03, S3-04 y S3-09) |
| RI-08 | `parkapp_app` solo puede actualizar `vigente_hasta` (S2-19; en `tope_periodo`, S3-04; en `cupo`, S3-09); que se cierre una sola vez necesita un trigger | En parte |
| RI-09 | CHECK `tope_legal_valor_positivo` y `tarifa_valor_positivo`; que la tarifa no supere el tope necesita un trigger (hoy lo verifica la API) | En parte |
| RI-10 | CHECK `periodo_gracia_minutos_no_negativos` (la columna es entera) | Implementada (S3-03) |
| RI-11 | Índice único `comprobante_estadia_id_key` (S1-04): como máximo un comprobante por estadía; que toda estadía cerrada tenga uno necesita un trigger | En parte |
| RI-12 | CHECK `comprobante_valores_validos`, rehecho con `descuento_tope` (S3-04); `parkapp_app` no puede actualizar comprobantes (S2-19). Que una estadía sin tope tenga descuento $0 lo garantiza el cálculo (BR-18); en la base necesitaría un trigger | Implementada (S3-03 y S3-04) |
| RI-13 | Ninguna tabla concede DELETE a `parkapp_app` (S2-19) | Implementada (S2-19) |
| RI-14 | La bitácora solo concede SELECT e INSERT a `parkapp_app` (S2-19); que no guarde contraseñas ni tokens lo prueba cada historia | Implementada (S2-19) |
| RI-15 | Índice único `usuario_correo_sin_mayusculas_unico` sobre `lower(correo)` | Implementada (S3-03) |
| RI-16 | `debe_cambiar_contrasena` es verdadero por defecto (S1-04). La API exige el cambio antes de cualquier otra acción (S3-16): mientras esté pendiente, toda ruta fuera de `/api/salud` y `/api/sesion` responde 403 `CAMBIO_CONTRASENA_PENDIENTE`, y la contraseña nueva debe ser distinta de la asignada. No es una restricción de la base | Implementada en la API (S3-16) |
| RI-17 | CHECK `evento_auditoria_entidad_completa` | Implementada (S3-03) |
| RI-18 | CHECK `evento_auditoria_ip_con_usuario` | Implementada (S3-03) |
| RI-19 | CHECK `estadia_reemplazo_distinto` e índice único `estadia_reemplaza_a_id_key` (S1-04); que el reemplazo apunte a una estadía anulada y conserve su hora de ingreso necesita un trigger | En parte |
| RI-20 | CHECK `tope_periodo_horas_validas` y `tope_periodo_valor_positivo` (las columnas son enteras) | Implementada (S3-04) |
| RI-21 | CHECK `cupo_cupos_validos` (la columna es entera) | Implementada (S3-09) |
| RI-22 | Secuencia `codigo_bicicleta_seq`; `parkapp_app` solo tiene USAGE, así que toma el siguiente número con `nextval`, pero no puede usar `setval` ni reiniciarla | Implementada (S3-20) |

Prisma no puede declarar estas restricciones en `schema.prisma`, así que no las
conoce. Una migración generada con `prisma migrate dev` podría intentar borrar
los índices que no reconoce, como el de `lower(correo)`: antes de aplicar una
migración generada, se revisa que no tenga un `DROP INDEX` ni un
`DROP CONSTRAINT` de esta tabla.

## 4. Diccionario de datos

### 4.1 Catálogo de acciones de auditoría

Cada evento de la bitácora registra quién actúa (`usuario_id`, nulo si nadie se
autenticó), sobre qué actúa (`entidad`, con el nombre de la tabla, y
`entidad_id`, ambos nulos si el evento no afecta una entidad), cuándo
(`ocurrido_en`) y desde qué IP (`ip`, nula en los eventos del sistema) (NFR-12).

`detalle` guarda solo lo que la entidad afectada no conserva; lo demás se
consulta en la propia entidad, que nunca se borra (RI-13). Así la bitácora no
duplica datos personales. `detalle` nunca guarda contraseñas, hashes, tokens,
cuerpos de petición, parámetros de consulta ni el correo escrito en un intento
fallido, porque un usuario puede escribir por error su contraseña en ese campo
(RI-14).

| Valor en la base | Nombre en código | Descripción | Origen | Entidad afectada | `detalle` | Lo dispara |
|---|---|---|---|---|---|---|
| INICIO_SESION_EXITOSO | LOGIN_SUCCEEDED | Inicio de sesión correcto; crea una sesión. | FR-01, FR-19 | sesion | — | Operador o administrador |
| INICIO_SESION_FALLIDO | LOGIN_FAILED | Intento de inicio de sesión rechazado. Es la base del bloqueo por intentos fallidos. | FR-01, FR-19, NFR-03 | usuario, si la cuenta existe; ninguna, si no | `motivo`: CREDENCIALES_INVALIDAS, CUENTA_DESACTIVADA, CUENTA_BLOQUEADA o CUENTA_INEXISTENTE | Persona no autenticada |
| ACCESO_DENEGADO | ACCESS_DENIED | Petición rechazada con 403 por no tener el rol requerido. | NFR-05 | ninguna | `metodo` y `ruta`, sin parámetros de consulta | Operador o administrador |
| INGRESO_REGISTRADO | ENTRY_REGISTERED | Ingreso de un vehículo. | FR-07, FR-19 | estadia | — | Operador o administrador |
| INGRESO_RECHAZADO_PLACA_ACTIVA | ENTRY_REJECTED_ACTIVE_PLATE | Ingreso rechazado porque la placa ya tiene una estadía activa (posible placa clonada). | BR-03, FR-09, FR-19 | estadia (la activa) | `tipo_vehiculo`, `color` y `marca` del vehículo rechazado | Operador o administrador |
| INGRESO_RECHAZADO_SIN_CUPO | ENTRY_REJECTED_NO_CAPACITY | Ingreso rechazado porque no quedan cupos de su tipo de vehículo. | BR-19, FR-19 | cupo (la versión vigente, con el tipo y los cupos) | `placa` (nula para una bicicleta), `color` y `marca` del vehículo rechazado, y `dentro`: los vehículos de ese tipo que había dentro | Operador o administrador |
| SALIDA_REGISTRADA | EXIT_REGISTERED | Salida de un vehículo y emisión de su comprobante, en la misma transacción (RI-11). | FR-12, FR-13, FR-14, FR-19 | estadia | — | Operador o administrador |
| ESTADIA_ANULADA | STAY_VOIDED | Anulación de una estadía y, si lo tiene, de su comprobante. | BR-12, FR-15, FR-19 | estadia | — (el motivo queda en la estadía) | Administrador |
| `ESTADIA_CORREGIDA` | `STAY_CORRECTED` | Corrección por reemplazo: anulación de la estadía equivocada y creación de su reemplazo, en la misma transacción. | BR-17, FR-19, FR-21, FR-22 | estadia (el reemplazo) | en una corrección de salida, el id de la estadía que se cerró con la hora de esa salida | Administrador |
| TARIFA_CAMBIADA | RATE_CHANGED | Creación de una nueva versión de tarifa. | FR-16, FR-19 | tarifa (la nueva versión) | — | Administrador, o el sistema (script de arranque) |
| PERIODO_GRACIA_CAMBIADO | GRACE_PERIOD_CHANGED | Creación de una nueva versión del periodo de gracia. | FR-17, FR-19 | periodo_gracia (la nueva versión) | — | Administrador, o el sistema (script de arranque) |
| TOPE_PERIODO_CAMBIADO | PERIOD_CAP_CHANGED | Activación o cambio del tope por periodo (nueva versión), o su desactivación (cierre de la versión vigente sin crear otra). | BR-18, FR-19, FR-23 | tope_periodo (la nueva versión; en una desactivación, la versión cerrada, cuyo `vigente_hasta` es la hora del evento) | — | Administrador |
| CUPO_CAMBIADO | CAPACITY_CHANGED | Cambio de los cupos de un tipo de vehículo (nueva versión), o el límite quitado (cierre de la versión vigente sin crear otra). | BR-19, FR-19 | cupo (la nueva versión; si se quitó el límite, la versión cerrada) | — | Administrador |
| CUENTA_CREADA | ACCOUNT_CREATED | Creación de una cuenta. | FR-03, FR-19 | usuario (la cuenta creada) | — | Administrador, o el sistema (script de arranque) |
| CUENTA_DESACTIVADA | ACCOUNT_DEACTIVATED | Desactivación de una cuenta; revoca sus sesiones. | FR-04, FR-19, NFR-04 | usuario | — | Administrador |
| CUENTA_REACTIVADA | ACCOUNT_REACTIVATED | Reactivación de una cuenta. | FR-04, FR-19 | usuario | — | Administrador |
| CONTRASENA_RESTABLECIDA | PASSWORD_RESET | Restablecimiento de la contraseña de un operador, o de un administrador con el script de recuperación; revoca sus sesiones. | FR-05, FR-19, US-04 | usuario | — | Administrador, o el sistema (script de recuperación) |
| CONTRASENA_CAMBIADA | PASSWORD_CHANGED | Cambio de la propia contraseña, incluido el cambio obligatorio de RI-16; cierra las demás sesiones de la cuenta y deja abierta la que hizo el cambio. | FR-06, FR-19, US-05 | usuario | — | Operador o administrador |

El bloqueo de NFR-03 cuenta solo los eventos `INICIO_SESION_FALLIDO` con motivo
`CREDENCIALES_INVALIDAS` sobre la misma cuenta en los últimos 15 minutos, y solo
los posteriores al último `INICIO_SESION_EXITOSO` de la cuenta o al último
`CONTRASENA_RESTABLECIDA` sobre ella (decisión 6). Por eso los eventos de inicio
de sesión guardan en `ocurrido_en` la hora del intento. Con el quinto, la cuenta
queda bloqueada 15 minutos. Mientras está bloqueada, todo intento, con la
contraseña correcta o con otra, se rechaza y queda con motivo
`CUENTA_BLOQUEADA`: no cuenta y no prolonga el bloqueo. La contraseña se verifica
también en ese caso, para que el tiempo de respuesta no revele el bloqueo.

#### Eventos considerados y descartados

| Evento | Por qué no está en el catálogo |
|---|---|
| Cierre de sesión | FR-19 no lo exige, y queda en `sesion.revocada_en`. |
| Expiración de sesión | Se deduce de `expira_en` y `ultima_actividad_en`. |
| Bloqueo de cuenta | Se deduce de los intentos fallidos y queda en `usuario.bloqueado_hasta`. |
| Peticiones sin sesión (401) y exceso de peticiones (429) | No son acciones de negocio: van a los registros del servidor (NFR-07) y llenarían la bitácora sin aportar trazabilidad. |
| Emisión del comprobante como evento aparte | Es el mismo acto que la salida (RI-11). |
| Cambio de tope legal | No ocurre en la aplicación: queda en el commit de la migración y en la versión del tope, con su norma (BR-15). |
| Consultas (historial, bitácora y resumen) | Ningún requisito exige registrarlas. |
| Petición rechazada por el cambio de contraseña pendiente (403) | No es un acceso denegado por rol ni una acción de negocio: la petición no llega a la ruta, y el cambio pendiente ya queda en `usuario.debe_cambiar_contrasena`. |
| Cambio de la propia contraseña rechazado (contraseña actual incorrecta) | Exige una sesión abierta, así que no se registra ni cuenta para el bloqueo de NFR-03: quien lo intenta ya tiene la sesión, y bloquear la cuenta castigaría a su dueño sin sacar al atacante. Lo acota el límite estricto de NFR-08, 10 peticiones cada 15 minutos por IP, compartidas con el inicio de sesión (`docs/modelo-amenazas.md`, A-56). |

### 4.2 Atributos

**Columna** es el nombre en la base y **Código** el nombre en Prisma (`@map`).
**Tipo** es el tipo en PostgreSQL. Las restricciones que Prisma no declara
(CHECK, índices únicos parciales y triggers) se agregan en S1-05 y se citan por
su regla RI.

#### usuario (`User`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador del usuario. |
| nombre | `name` | TEXT | Sí | — | — | Nombre completo. |
| correo | `email` | TEXT | Sí | — | UK | Correo de inicio de sesión, en minúsculas (RI-15). |
| hash_contrasena | `passwordHash` | TEXT | Sí | — | — | Hash adaptativo con sal; nunca la contraseña (NFR-01). |
| rol | `role` | rol | Sí | — | — | OPERADOR o ADMINISTRADOR. |
| activo | `active` | BOOLEAN | Sí | true | — | Falso si la cuenta está desactivada; las cuentas no se borran (FR-04). |
| debe_cambiar_contrasena | `mustChangePassword` | BOOLEAN | Sí | true | — | Verdadero si la contraseña fue asignada por otra persona (RI-16). |
| bloqueado_hasta | `lockedUntil` | TIMESTAMPTZ(3) | No | — | — | Fin del bloqueo por intentos fallidos; nulo si no está bloqueada (NFR-03). |
| creado_en | `createdAt` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Creación de la cuenta. |

#### sesion (`Session`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la sesión. |
| usuario_id | `userId` | INTEGER | Sí | — | FK → usuario | Dueño de la sesión. |
| token_hash | `tokenHash` | TEXT | Sí | — | UK | Huella SHA-256 del token; el token nunca se guarda (sección 2.4, decisión 4). |
| ip | `ip` | TEXT | Sí | — | — | IP desde la que se inició la sesión. |
| creada_en | `createdAt` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Inicio de la sesión. |
| ultima_actividad_en | `lastActivityAt` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Última petición; controla la expiración por 30 minutos de inactividad (NFR-04). |
| expira_en | `expiresAt` | TIMESTAMPTZ(3) | Sí | — | — | Expiración absoluta, máximo 12 horas después del inicio (NFR-04). |
| revocada_en | `revokedAt` | TIMESTAMPTZ(3) | No | — | — | Cierre de sesión o revocación; nulo si sigue vigente. |

#### tope_legal (`LegalCap`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la versión. |
| tipo_vehiculo | `vehicleType` | tipo_vehiculo | Sí | — | — | Tipo de vehículo al que aplica. |
| valor_minuto | `valuePerMinute` | INTEGER | Sí | — | — | Valor máximo por minuto en COP, IVA incluido (BR-09, BR-10). |
| con_sello_oro | `hasGoldSeal` | BOOLEAN | Sí | — | — | Verdadero si el valor corresponde al tope con Sello Oro (BR-15). |
| norma | `regulation` | TEXT | Sí | — | — | Norma que fija el tope, por ejemplo, Decreto 652 de 2025, art. 200. |
| vigente_desde | `validFrom` | TIMESTAMPTZ(3) | Sí | — | — | Inicio de la vigencia. No tiene valor por defecto: lo fija la migración según la norma. |
| vigente_hasta | `validTo` | TIMESTAMPTZ(3) | No | — | — | Fin de la vigencia; nulo si está vigente (RI-07). |

#### tarifa (`Rate`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la versión. |
| tipo_vehiculo | `vehicleType` | tipo_vehiculo | Sí | — | — | Tipo de vehículo al que aplica. |
| valor_minuto | `valuePerMinute` | INTEGER | Sí | — | — | Valor por minuto en COP, IVA incluido; mayor que cero y sin superar el tope (RI-09). |
| tope_legal_id | `legalCapId` | INTEGER | Sí | — | FK → tope_legal | Tope legal del mismo tipo de vehículo, vigente al crear la tarifa (RI-09). |
| vigente_desde | `validFrom` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Inicio de la vigencia. |
| vigente_hasta | `validTo` | TIMESTAMPTZ(3) | No | — | — | Fin de la vigencia; nulo si está vigente (RI-07). |
| creada_por_id | `createdById` | INTEGER | Sí | — | FK → usuario | Administrador que creó la versión. |

#### periodo_gracia (`GracePeriod`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la versión. |
| minutos | `minutes` | INTEGER | Sí | — | — | Minutos iniciales sin cobro; entero mayor o igual a cero (RI-10). |
| vigente_desde | `validFrom` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Inicio de la vigencia. |
| vigente_hasta | `validTo` | TIMESTAMPTZ(3) | No | — | — | Fin de la vigencia; nulo si está vigente (RI-07). |
| creado_por_id | `createdById` | INTEGER | Sí | — | FK → usuario | Administrador que creó la versión. |

#### tope_periodo (`PeriodCap`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la versión. |
| horas | `hours` | INTEGER | Sí | — | — | Duración del periodo en horas, de 1 a 24; los bloques se cuentan desde el ingreso (BR-18, RI-20). |
| valor | `value` | INTEGER | Sí | — | — | Valor máximo por periodo en COP, IVA incluido; mayor que cero (BR-18, RI-20). |
| vigente_desde | `validFrom` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Inicio de la vigencia. |
| vigente_hasta | `validTo` | TIMESTAMPTZ(3) | No | — | — | Fin de la vigencia; nulo si está vigente (RI-07). Sin versión vigente, el tope está desactivado (sección 2.4, decisión 7). |
| creado_por_id | `createdById` | INTEGER | Sí | — | FK → usuario | Administrador que creó la versión. |

#### cupo (`Capacity`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la versión. |
| tipo_vehiculo | `vehicleType` | tipo_vehiculo | Sí | — | — | Tipo de vehículo de los cupos. |
| cupos | `spaces` | INTEGER | Sí | — | — | Vehículos de ese tipo que caben, de 0 a 10.000; 0 si el parqueadero no recibe ese tipo (BR-19, RI-21). |
| vigente_desde | `validFrom` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Inicio de la vigencia. |
| vigente_hasta | `validTo` | TIMESTAMPTZ(3) | No | — | — | Fin de la vigencia; nulo si está vigente (RI-07). Sin versión vigente, el tipo no tiene límite (sección 2.4, decisión 8). |
| creado_por_id | `createdById` | INTEGER | Sí | — | FK → usuario | Administrador que creó la versión. |

#### estadia (`Stay`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador de la estadía. |
| placa | `plate` | TEXT | Sí | — | — | Placa normalizada, o el código de la bicicleta (RI-01, RI-22). |
| tipo_vehiculo | `vehicleType` | tipo_vehiculo | Sí | — | — | Tipo observado al ingreso. |
| color | `color` | TEXT | Sí | — | — | Color observado al ingreso (BR-02). |
| marca | `brand` | TEXT | No | — | — | Marca observada al ingreso. |
| estado | `status` | estado_estadia | Sí | ACTIVA | — | ACTIVA, CERRADA o ANULADA (RI-03, RI-04). |
| hora_ingreso | `entryTime` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Hora del servidor al registrar el ingreso (BR-16). |
| ingreso_por_id | `entryById` | INTEGER | Sí | — | FK → usuario | Usuario que registró el ingreso. |
| tarifa_id | `rateId` | INTEGER | Sí | — | FK → tarifa | Tarifa vigente al ingreso, del mismo tipo de vehículo (BR-11, RI-06). |
| periodo_gracia_id | `gracePeriodId` | INTEGER | Sí | — | FK → periodo_gracia | Periodo de gracia vigente al ingreso (BR-11, RI-06). |
| tope_periodo_id | `periodCapId` | INTEGER | No | — | FK → tope_periodo | Tope por periodo vigente al ingreso; nulo si no había tope (BR-11, RI-06). |
| hora_salida | `exitTime` | TIMESTAMPTZ(3) | No | — | — | Hora del servidor al registrar la salida; nula si sigue activa (RI-05). |
| salida_por_id | `exitById` | INTEGER | No | — | FK → usuario | Usuario que registró la salida. |
| anulada_en | `voidedAt` | TIMESTAMPTZ(3) | No | — | — | Hora del servidor de la anulación. |
| anulada_por_id | `voidedById` | INTEGER | No | — | FK → usuario | Administrador que anuló la estadía. |
| motivo_anulacion | `voidReason` | TEXT | No | — | — | Motivo de la anulación, obligatorio si el estado es ANULADA (RI-03). |
| reemplaza_a_id | `replacesId` | INTEGER | No | — | FK → estadia, UK | Estadía anulada que esta reemplaza; nula si no es un reemplazo (BR-17, RI-19). |

#### comprobante (`Receipt`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | INTEGER | Sí | autoincremental | PK | Identificador interno. |
| consecutivo | `number` | INTEGER | Sí | secuencia | UK | Número visible del comprobante; único y creciente, puede tener saltos (sección 3.1, decisión 3). |
| estadia_id | `stayId` | INTEGER | Sí | — | FK → estadia, UK | Estadía cobrada; tiene como máximo un comprobante (RI-11). |
| minutos_completos | `fullMinutes` | INTEGER | Sí | — | — | Minutos completos de la estadía (BR-06). |
| subtotal | `subtotal` | INTEGER | Sí | — | — | Minutos completos por tarifa, en COP; $0 si la estadía no superó la gracia (BR-08). No incluye el tope. |
| descuento_tope | `capDiscount` | INTEGER | Sí | 0 | — | Lo que el tope por periodo le quitó al subtotal, entre $0 y el subtotal; $0 si la estadía no tiene tope o no lo alcanzó (BR-18, RI-12). |
| ajuste_redondeo | `roundingAdjustment` | INTEGER | Sí | — | — | Valor descontado por redondeo, entre $0 y $49 (BR-07, RI-12). |
| total | `total` | INTEGER | Sí | — | — | Subtotal menos el descuento por tope y el ajuste; múltiplo de $50 (RI-12). |

#### evento_auditoria (`AuditEvent`)

| Columna | Código | Tipo | Obligatoria | Por defecto | Clave | Descripción |
|---|---|---|---|---|---|---|
| id | `id` | BIGINT | Sí | autoincremental | PK | Identificador del evento. |
| accion | `action` | accion_auditoria | Sí | — | — | Una de las 18 acciones del catálogo (sección 4.1). |
| usuario_id | `userId` | INTEGER | No | — | FK → usuario | Quien actúa; nulo si nadie se autenticó. |
| entidad | `entity` | TEXT | No | — | — | Tabla afectada; nula si el evento no afecta una entidad (RI-17). |
| entidad_id | `entityId` | INTEGER | No | — | — | Registro afectado; nulo si y solo si `entidad` es nula (RI-17). |
| detalle | `detail` | JSONB | No | — | — | Solo lo que la entidad afectada no conserva; nunca contraseñas ni tokens (RI-14). |
| ip | `ip` | TEXT | No | — | — | IP de la petición; nula solo en eventos del sistema (RI-18). |
| ocurrido_en | `occurredAt` | TIMESTAMPTZ(3) | Sí | CURRENT_TIMESTAMP | — | Momento del evento. |

### 4.3 Tipos enumerados

| Tipo | Valor en la base | Código |
|---|---|---|
| rol | OPERADOR | `OPERATOR` |
| rol | ADMINISTRADOR | `ADMINISTRATOR` |
| tipo_vehiculo | CARRO | `CAR` |
| tipo_vehiculo | MOTO | `MOTORCYCLE` |
| tipo_vehiculo | BICICLETA | `BICYCLE` |
| estado_estadia | ACTIVA | `ACTIVE` |
| estado_estadia | CERRADA | `CLOSED` |
| estado_estadia | ANULADA | `VOIDED` |
| accion_auditoria | 18 valores | Ver la sección 4.1 |

### 4.4 Índices

| Tabla | Columnas | Propósito |
|---|---|---|
| usuario | correo (único) | Inicio de sesión por correo (RI-15). |
| sesion | token_hash (único) | Buscar la sesión de cada petición (NFR-04). |
| sesion | usuario_id | Revocar las sesiones de un usuario (NFR-04). |
| comprobante | consecutivo (único); estadia_id (único) | Numeración y un comprobante por estadía (RI-11). |
| estadia | reemplaza_a_id (único) | Un reemplazo como máximo por cada estadía anulada (RI-19). |
| tarifa, periodo_gracia, tope_periodo, cupo y estadia | Cada clave foránea | Consultas por usuario, tarifa y periodo de gracia, como el filtro por operador del historial (FR-18) y el resumen de recaudo (FR-20). |
| evento_auditoria | usuario_id | Consultar los eventos de un usuario (FR-19). |
| evento_auditoria | (accion, entidad, entidad_id, ocurrido_en) | Contar los intentos fallidos de una cuenta en los últimos 15 minutos (NFR-03), y filtrar la bitácora por acción (FR-19). |
| usuario | lower(correo) (único) | Correo único sin distinguir mayúsculas de minúsculas (RI-15). S3-03 |
| estadia | placa (único, solo estadías activas) | Una estadía activa por placa (RI-02). También sirve para buscar un vehículo dentro por placa (FR-11). S3-03 |
| tope_legal y tarifa | tipo_vehiculo (único, solo versiones vigentes) | Una versión vigente por tipo de vehículo (RI-07). S3-03 |
| periodo_gracia | (vigente_hasta IS NULL) (único, solo la versión vigente) | Una sola versión vigente (RI-07). S3-03 |
| tope_periodo | (vigente_hasta IS NULL) (único, solo la versión vigente) | Un solo tope vigente (RI-07). S3-04 |
| cupo | tipo_vehiculo (único, solo versiones vigentes) | Una versión vigente de cupos por tipo de vehículo (RI-07). S3-09 |

Contar los vehículos de un tipo que están dentro (BR-19) usa el índice de RI-02
(`estadia_placa_activa_unica`, que solo tiene las estadías activas): con 100.000
estadías en el historial y 280 motos dentro, el conteo tomó 0,07 ms en la
simulación del 17 de noviembre de 2026, así que no se agregó un índice.

Los demás filtros del historial (día, placa completa o parcial y tipo de
vehículo, FR-18) no tienen índices propios. Se decidió con la prueba de carga de
NFR-14 (S3-13, `docs/evaluacion.md`, sección 4.4): el 26 de noviembre de 2026, en
AWS (db.t4g.micro), con 101.762 estadías y 20 usuarios durante 5 minutos, el
historial respondió en 57,6 ms en el percentil 95, frente a los 2 s del
requisito. El filtro más lento, parte de una placa (hasta 500 resultados), tomó
65,6 ms, y un día, 54,6 ms. Un índice más haría más lento cada ingreso y cada
salida, sin una mejora que el usuario note. Se revisa si el historial pasa de un
año de datos o si una nueva medición se acerca al límite.

Los filtros que agregó S3-23 (#162) tampoco necesitan índices nuevos. El rango
de días y el estado anulado o cerrado se resuelven con el mismo recorrido de la
tabla que la búsqueda por parte de una placa; el estado activo usa el índice de
RI-02, y el operador (`ingreso_por_id` o `salida_por_id`) combina los índices de
las dos claves foráneas. El 8 de diciembre de 2026 se revisaron los planes con
100.000 estadías de un año (PostgreSQL 16 local, con las migraciones del
repositorio y los 501 resultados que pide la API): un año sin otro filtro, 22 a
24 ms; parte de una placa en todos los días, la referencia de la prueba de
carga, 19 a 22 ms; un año de estadías anuladas, 11 ms; las activas, 0,02 ms; y
un operador, de 0,1 a 14 ms según cuántas estadías tenga. Ninguna combinación
cuesta más que recorrer la tabla una vez, que es el caso que la prueba de carga
ya midió.

La consulta de la bitácora (FR-19, S3-24, #163) tampoco necesita índices
nuevos ni una migración. Un rango de días solo, sin otro filtro, recorre la
tabla una vez y ordena los eventos del rango; una acción poco frecuente usa el
índice que empieza por `accion` (una muy frecuente, como las salidas, también
recorre la tabla), y la cuenta que actuó, el índice de `usuario_id`. Las
dos consultas que agregan la placa de cada estadía y el nombre de cada cuenta
van por clave primaria, con hasta 500 identificadores. El 8 de diciembre de
2026 se revisaron los planes con 208.060 eventos de un año (PostgreSQL 16
local, con las migraciones del repositorio: un ingreso y una salida por cada
una de 100.000 estadías, 8.000 inicios de sesión y 60 accesos denegados; los
501 eventos que pide la API): un año sin filtro, 48 a 51 ms; un día o 31 días
sin filtro, de 17 a 32 ms (también recorren la tabla); un año de accesos
denegados, 0,15 ms; un año de salidas (100.000 eventos de una acción), 26 a
34 ms; una cuenta, de 0,5 ms con 400 eventos a 14 ms con unos 10.900; una
cuenta y una acción, 1 ms; y la placa de 500 estadías, 0,5 ms. Un índice sobre
`ocurrido_en` haría más lento cada ingreso y cada salida (NFR-13), porque casi
toda escritura de la aplicación registra un evento, para ahorrar unos
milisegundos en una consulta que solo hace el administrador. La referencia es
el límite del historial, 2 s (NFR-14): se revisa si la bitácora pasa de un año
de datos o si una medición se acerca a él.

## Historial de cambios

| Versión | Fecha | Cambios |
|---|---|---|
| 1.0 | 13 de octubre de 2026 | Modelo conceptual, lógico y físico; RI-01 a RI-18; diccionario de datos, catálogo de auditoría, tipos enumerados e índices. |
| 1.1 | 20 de octubre de 2026 | Corrección por reemplazo (BR-17): columna `reemplaza_a_id`, relación de la estadía consigo misma en ambos diagramas, RI-19 y acción `ESTADIA_CORREGIDA` (15 acciones). La columna de la tabla de entidades pasa a llamarse Origen. |
| 1.2 | 12 de noviembre de 2026 | Nombre visible del producto: RoloPark (ADR 0010). Catálogo de acciones de auditoría (4.1): `TARIFA_CAMBIADA` y `PERIODO_GRACIA_CAMBIADO` también los dispara el sistema (script de arranque), como `CUENTA_CREADA`. (#71) |
| 1.3 | 14 de noviembre de 2026 | Sección 3.2: restricciones CHECK e índices únicos parciales en la base (RI-01, RI-02, RI-03, RI-05, RI-07, RI-09 en parte, RI-10, RI-12, RI-15, RI-17, RI-18 y RI-19 en parte), con el estado de cada regla; índices nuevos en la sección 4.4. S3-03 (#6) |
| 1.4 | 14 de noviembre de 2026 | Tope por periodo (BR-18): entidad y tabla `tope_periodo`, `estadia.tope_periodo_id`, `comprobante.descuento_tope`, acción `TOPE_PERIODO_CAMBIADO` (16 acciones) y decisión 7 de la sección 2.4. RI-06, RI-07, RI-08 y RI-12 incluyen el tope, y RI-20 es nueva. Sección 3.2 con la migración `add_period_cap` e índice nuevo en la sección 4.4. S3-04 (#14) |
| 1.5 | 15 de noviembre de 2026 | La entidad Tope por periodo (1.1) y la acción `TOPE_PERIODO_CAMBIADO` (4.1) citan FR-23, el requisito de configurar el tope (`docs/requisitos.md` 1.8). S3-04 (#14) |
| 1.6 | 19 de noviembre de 2026 | Cupos por tipo de vehículo (BR-19): entidad y tabla `cupo`, acciones `CUPO_CAMBIADO` e `INGRESO_RECHAZADO_SIN_CUPO` (18 acciones) y decisión 8 de la sección 2.4. RI-07 y RI-08 incluyen los cupos, y RI-21 es nueva. Sección 3.2 con la migración `add_capacity` e índice nuevo en la sección 4.4. S3-09 (#110) |
| 1.7 | 22 de noviembre de 2026 | Corrección de una estadía activa (BR-17, FR-21): decisión 9 de la sección 2.4 (qué copia el reemplazo, la tarifa al cambiar de tipo, el candado y la anulación condicionada), y la decisión 8 menciona el candado de la corrección. S3-10 (#116) |
| 1.8 | 22 de noviembre de 2026 | Anulación sin reemplazo (BR-12, FR-15): decisión 10 de la sección 2.4 (qué conserva la estadía anulada, su comprobante, el evento sin `detalle` y la anulación condicionada al estado que vio el administrador). S3-11 (#121) |
| 1.9 | 26 de noviembre de 2026 | Sección 4.4: los filtros del historial quedan sin índices propios, decidido con la prueba de carga de NFR-14 (p95 de 57,6 ms con 101.762 estadías; `docs/evaluacion.md`). S3-13 (#127) |
| 1.10 | 26 de noviembre de 2026 | Catálogo de acciones de auditoría (4.1): `CONTRASENA_RESTABLECIDA` también la dispara el sistema, cuando el script de recuperación restablece la contraseña de un administrador. S3-15 (#131) |
| 1.11 | 27 de noviembre de 2026 | RI-16 implementada en la API (sección 3.2): el cambio de contraseña asignada es obligatorio antes de cualquier otra acción. `CONTRASENA_CAMBIADA` cierra las demás sesiones (4.1), y dos eventos descartados nuevos: el 403 por cambio pendiente y el cambio rechazado por contraseña actual incorrecta. S3-16 (#134) |
| 1.12 | 29 de noviembre de 2026 | Bicicletas (BR-20): valor `BICICLETA` del tipo de vehículo, código guardado en `placa` (RI-01 y RI-02 con el código, decisión 5 de la sección 3.1) y RI-22, la secuencia del código. Sección 3.2 con las migraciones `add_bicycle_type` y `add_bicycle_code_and_cap`; `INGRESO_RECHAZADO_SIN_CUPO` sin placa para una bicicleta; el tope por periodo es igual para todos los tipos. S3-20 (#147) |
| 1.13 | 1 de diciembre de 2026 | Bloqueo por intentos fallidos (NFR-03): la decisión 6 de la sección 2.4 y la sección 4.1 precisan desde cuándo se cuentan los intentos (el último inicio de sesión exitoso o restablecimiento), el candado por cuenta, la hora del intento en `ocurrido_en` y el motivo `CUENTA_BLOQUEADA` también con la contraseña correcta. #50 |
| 1.14 | 1 de diciembre de 2026 | Eventos descartados (4.1): el cambio de la propia contraseña con la contraseña actual incorrecta sigue sin registrarse ni contar para el bloqueo, y desde el límite de peticiones (NFR-08) lo acota el límite estricto (A-56). #50 |
| 1.15 | 6 de diciembre de 2026 | Corrección de una estadía cerrada (BR-17, FR-21): decisión 11 de la sección 2.4 (el reemplazo nace cerrado con la misma salida y un comprobante nuevo, el anterior queda anulado, el estado que vio el administrador y sin candado); la decisión 8 dice que esa corrección no toma el candado, la 9 se limita a la estadía activa, RI-19 incluye el reemplazo cerrado y el trigger pendiente de RI-04 debe permitirlo. S3-21 (#154) |
| 1.16 | 7 de diciembre de 2026 | Corrección de una salida registrada a la estadía equivocada (BR-17, FR-22): decisión 12 de la sección 2.4 (reemplazo activo de la estadía cerrada por error, cierre de la del vehículo que salió con esa salida y un comprobante nuevo, `detalle` con `estadia_cerrada`, candado del tipo de la que vuelve a quedar activa y bloqueo de las dos filas); la decisión 8 menciona su candado. S3-22 (#157) |
| 1.17 | 8 de diciembre de 2026 | Sección 4.4: los filtros del historial por rango de días, estado y operador no necesitan índices nuevos (el operador usa los índices de `ingreso_por_id` y `salida_por_id`, y el estado activo el de RI-02), con la revisión de los planes con 100.000 estadías. S3-23 (#162) |
| 1.18 | 8 de diciembre de 2026 | Sección 4.4: la consulta de la bitácora por rango de días, acción y cuenta que actuó no necesita índices nuevos (la acción usa el índice que empieza por `accion` y la cuenta el de `usuario_id`), con la revisión de los planes con 208.060 eventos de un año. La descripción de `evento_auditoria.accion` dice 18 acciones, no 16. S3-24 (#163) |
| 1.19 | 8 de diciembre de 2026 | La tarea S3-23 se cita con su issue (#162) y no con su primer pull request (#160), en la línea Tarea, en la sección 4.4 y en la fila 1.17. S3-25 (#166) |
