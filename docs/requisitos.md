# Requisitos

| Campo | Valor |
|---|---|
| Proyecto | RoloPark — Sistema de Gestión de Parqueaderos |
| Tarea | S1-03 (#4), S1-04 (#5), S1-10 (#11), #25, S2-15 (#44), S2-23 (#71), S3-01 (#45), S3-04 (#14), S3-05 (#49), S3-07 (#105), S3-08 (#106), S3-09 (#110), S3-10 (#116), S3-11 (#121), S3-13 (#127), S3-15 (#131), S3-16 (#134), S3-17 (#135), S3-18 (#140), S3-19 (#143), S3-20 (#147), S3-21 (#154), S3-22 (#157), S3-23 (#162), S3-24 (#163), #50, S3-25 (#166) |
| Versión | 1.29 — 8 de diciembre de 2026 |

Este documento se deriva de las reglas de negocio (`docs/reglas-de-negocio.md`).
Cada requisito se traza a las reglas BR-XX que lo originan.

## 1. Actores y permisos

### 1.1 Actores

| Actor | Descripción | Usa la aplicación |
|---|---|---|
| Operador | Registra ingresos y salidas, entrega el comprobante de pago y consulta el historial. | Sí |
| Administrador | Configura la tarifa, el periodo de gracia, el tope por periodo y los cupos, gestiona las cuentas de operador, anula y corrige registros y consulta el historial. También puede operar. | Sí |
| Cliente | Propietario o conductor del vehículo. Recibe el comprobante. | No |
| Mantenedor de la plataforma | Actualiza el tope legal y la condición de Sello Oro mediante migraciones versionadas en el repositorio (BR-15). | No |

### 1.2 Matriz de permisos

| Acción | Operador | Administrador | Regla |
|---|---|---|---|
| Iniciar y cerrar sesión | ✓ | ✓ | — |
| Registrar ingreso | ✓ | ✓ | BR-02, BR-03, BR-16 |
| Registrar salida y emitir comprobante | ✓ | ✓ | BR-04 a BR-08, BR-14 |
| Buscar una estadía activa por placa | ✓ | ✓ | BR-13 |
| Ver los vehículos que están dentro | ✓ | ✓ | — |
| Ver el marcador de cupos | ✓ | ✓ | BR-19 |
| Anular un registro o comprobante | ✗ | ✓ | BR-12 |
| Corregir una estadía por reemplazo | No | Sí | BR-12, BR-16, BR-17 |
| Configurar la tarifa por tipo de vehículo | ✗ | ✓ | BR-09, BR-10, BR-11 |
| Configurar el periodo de gracia | ✗ | ✓ | BR-08, BR-11 |
| Configurar el tope por periodo | ✗ | ✓ | BR-11, BR-18 |
| Configurar los cupos por tipo de vehículo | ✗ | ✓ | BR-19 |
| Crear y desactivar cuentas de operador | ✗ | ✓ | — |
| Consultar el historial de estadías y comprobantes | ✓ | ✓ | BR-12, decisión 5 |
| Filtrar el historial por operador | ✗ | ✓ | Decisión 5 |
| Ver y exportar el resumen del recaudo | ✗ | ✓ | BR-12, decisión 5 |
| Consultar la bitácora de auditoría | ✗ | ✓ | BR-12 |
| Modificar el tope legal o el Sello Oro | ✗ | ✗ | BR-15 (solo por migración) |

✓ permitido, ✗ denegado. En el Sprint 2, cada ✗ se verifica con una prueba
automatizada en la que la API responde 403.

### 1.3 Decisiones de control de acceso

1. **El administrador también opera.** En un parqueadero pequeño el dueño suele
   cubrir turnos. El riesgo de fraude en caja proviene de los operadores, no del
   propietario.
2. **Quien cobra no anula.** El operador no puede anular registros ni
   comprobantes. Esta segregación de funciones impide el fraude de cobrar en
   efectivo, anular el registro y quedarse con el dinero. Toda anulación queda
   con motivo, usuario y fecha (BR-12).
3. **No hay registro público de cuentas.** El administrador crea las cuentas de
   operador, y la primera cuenta de administrador se crea con un script de
   arranque durante el despliegue. Las cuentas no se borran, solo se desactivan,
   para que cada registro conserve la identidad de quien lo hizo (BR-02, BR-12).
   Si nadie puede iniciar sesión como administrador (por ejemplo, porque el
   único olvidó su contraseña), la contraseña de una cuenta de administrador
   se restablece con un script de recuperación, que corre en el servidor por
   Session Manager: quien lo usa demuestra su identidad al entrar a AWS con
   MFA. El script revoca las sesiones de la cuenta, deja el evento en la
   bitácora y la contraseña nueva debe cambiarse (decisión 4). La
   recuperación por correo está fuera del alcance (`docs/reglas-de-negocio.md`,
   sección 7).

4. **Nadie conoce la contraseña de otro usuario.** Toda contraseña asignada por
   otra persona (al crear una cuenta, al restablecerla o con los scripts de
   arranque y de recuperación) debe cambiarse en el primer inicio de sesión,
   antes de cualquier otra acción: mientras el cambio esté pendiente, la API
   solo deja consultar la sesión, cerrarla y cambiar la contraseña (RI-16). La
   contraseña nueva debe ser distinta de la asignada. Si el administrador
   conociera la contraseña de un operador, podría actuar en su nombre, y se
   perdería la trazabilidad de quién hizo cada registro.

5. **El operador también consulta el historial.** Es quien está en el
   parqueadero cuando un cliente pierde el tiquete o reclama por una estadía
   anterior, y el administrador no siempre está. Solo consulta: nadie borra
   registros (BR-12), el administrador anula con motivo (US-10) y las cuentas
   se desactivan, no se borran (decisión 3). Entregar datos del historial a
   terceros, como la policía, lo decide el responsable del parqueadero, que es
   el responsable del tratamiento de esos datos (Ley 1581 de 2012): si algún
   día hay exportación o reporte impreso del historial, será solo del
   administrador. El resumen del recaudo (FR-20) y su exportación siguen
   siendo solo del administrador. Filtrar el historial por operador también
   es solo del administrador: revisar lo que registró cada cuenta es
   supervisión, no atención al cliente, y el historial no muestra quién
   registró cada estadía (la lista de cuentas es solo del administrador).

## 2. Requisitos funcionales

La columna Origen indica de dónde proviene cada requisito: una sección de este documento (por ejemplo, la 1.3, de control de acceso), una regla de negocio o un requisito no funcional. «Necesidad operativa» señala los que responden directamente a una tarea del operador, sin una regla que los exija.

### 2.1 Cuentas y sesión

| ID | Requisito | Actor | Origen |
|---|---|---|---|
| FR-01 | El sistema permite iniciar sesión con correo y contraseña. Una cuenta desactivada no puede iniciar sesión. | Ambos | Sección 1.3 |
| FR-02 | El sistema permite cerrar sesión. | Ambos | NFR-04 |
| FR-03 | El administrador crea cuentas de operador con una contraseña inicial, que el operador debe cambiar en su primer inicio de sesión. No existe registro público. | Administrador | Sección 1.3 |
| FR-04 | El administrador desactiva y reactiva cuentas de operador. Desactivar una cuenta cierra sus sesiones abiertas. Una cuenta de administrador no se desactiva desde la aplicación, y las cuentas no se borran. | Administrador | Sección 1.3, BR-12 |
| FR-05 | El administrador restablece la contraseña de un operador. El operador debe cambiarla en su siguiente inicio de sesión, antes de usar cualquier otra función. | Administrador | Sección 1.3 |
| FR-06 | Cada usuario puede cambiar su propia contraseña. | Ambos | Sección 1.3 |

### 2.2 Ingreso

| ID | Requisito | Actor | Origen |
|---|---|---|---|
| FR-07 | El sistema registra el ingreso con placa (salvo una bicicleta, FR-25), tipo de vehículo y color (obligatorios) y marca (opcional). La hora y el operador los asigna el servidor. Si el tipo de vehículo no tiene una tarifa vigente, rechaza el ingreso. | Ambos | BR-01, BR-02, BR-11, BR-16 |
| FR-08 | El sistema normaliza la placa (mayúsculas, sin espacios ni guiones) y valida su formato según el tipo de vehículo. | Ambos | BR-02 |
| FR-09 | El sistema rechaza el ingreso de una placa con estadía activa, alerta al operador de una posible placa clonada y registra el intento en la bitácora con los datos del vehículo rechazado. | Ambos | BR-03 |
| FR-10 | El sistema lista los vehículos que están dentro del parqueadero. | Ambos | Necesidad operativa |
| FR-11 | El sistema permite buscar una estadía activa por la placa completa o por una parte de ella. | Ambos | BR-13 |
| FR-25 | El sistema asigna a cada bicicleta un código consecutivo por orden de llegada (B y el número), que nunca se reinicia ni se repite, y que la identifica como una placa en la lista, la búsqueda, el historial y el comprobante. | Ambos | BR-20 |

### 2.3 Salida y cobro

| ID | Requisito | Actor | Origen |
|---|---|---|---|
| FR-12 | Al registrar la salida, el sistema muestra los datos del ingreso para que el operador los verifique antes de confirmar. | Ambos | BR-04 |
| FR-13 | El sistema calcula el cobro con la tarifa, el periodo de gracia y el tope por periodo vigentes al momento del ingreso, sobre minutos completos y redondeado al múltiplo de $50 inferior. La hora de salida la asigna el servidor. | Ambos | BR-05 a BR-08, BR-11, BR-16, BR-18 |
| FR-14 | El sistema emite el comprobante de pago con los datos de BR-14, visible e imprimible desde el navegador. | Ambos | BR-14 |

### 2.4 Anulaciones y correcciones

| ID | Requisito | Actor | Origen |
|---|---|---|---|
| FR-15 | El administrador anula una estadía y, si lo tiene, su comprobante, indicando el motivo. El usuario y la fecha los registra el servidor, y nada se borra. | Administrador | BR-12, BR-16 |
| FR-21 | El administrador corrige la placa, el tipo, el color o la marca de una estadía activa o cerrada, indicando el motivo. En una sola transacción, el sistema la anula y crea una estadía de reemplazo vinculada a ella, con los datos corregidos, las mismas horas y la tarifa del tipo correcto vigente a la hora de ingreso. Si la estadía estaba cerrada, el reemplazo recibe un comprobante nuevo con el cobro recalculado. | Administrador | BR-11, BR-12, BR-16, BR-17 |
| FR-22 | El administrador corrige una salida registrada a la estadía equivocada, indicando el motivo. En una sola transacción, el sistema reemplaza la estadía cerrada por error por una activa con la misma hora de ingreso, y cierra la estadía del vehículo que realmente salió con la hora de la salida anulada y su comprobante. | Administrador | BR-12, BR-16, BR-17 |

### 2.5 Configuración

| ID | Requisito | Actor | Origen |
|---|---|---|---|
| FR-16 | El administrador configura la tarifa por minuto de cada tipo de vehículo, viendo el tope legal vigente. El sistema rechaza una tarifa mayor al tope, y cada cambio crea una versión nueva. | Administrador | BR-09, BR-10, BR-11, BR-15 |
| FR-17 | El administrador configura el periodo de gracia en minutos. Cada cambio crea una versión nueva. | Administrador | BR-08, BR-11 |
| FR-23 | El administrador activa, cambia o desactiva el tope por periodo: un periodo de 1 a 24 horas y un valor máximo por periodo, igual para todos los tipos de vehículo. Activarlo o cambiarlo crea una versión nueva; desactivarlo cierra la vigente sin crear otra. Los vehículos que ya están dentro conservan el tope con el que entraron. | Administrador | BR-11, BR-18 |
| FR-24 | El administrador fija los cupos de cada tipo de vehículo (de 0 a 10.000) o quita su límite, y cada cambio crea una versión nueva. El operador y el administrador ven, por tipo, los cupos, los vehículos dentro y los cupos libres. Cuando no quedan cupos libres de un tipo, el sistema rechaza el ingreso de ese tipo y lo registra en la bitácora con los datos del vehículo. | Ambos (configurar: Administrador) | BR-19 |

### 2.6 Consultas y auditoría

| ID | Requisito | Actor | Origen |
|---|---|---|---|
| FR-18 | El operador y el administrador consultan el historial de estadías y comprobantes, con filtros por fechas (un día o un rango de días de ingreso en la hora de Bogotá), placa, tipo de vehículo, estado y operador (la cuenta que registró el ingreso o la salida). Solo el administrador filtra por operador. | Ambos | BR-12, sección 1.3 |
| FR-19 | El administrador consulta la bitácora de auditoría: inicios de sesión (exitosos y fallidos), ingresos, ingresos rechazados por placa con estadía activa o por falta de cupo, salidas, anulaciones, correcciones, cambios de configuración, gestión de cuentas y accesos denegados. Elige un rango de días en hora de Bogotá, con los dos días incluidos y sin un máximo, y puede filtrar por una acción y por la cuenta que la hizo. Ve los 500 eventos más recientes, del más reciente al más antiguo, y un aviso si hay más. | Administrador | BR-03, BR-12 |
| FR-20 | El administrador ve el resumen del recaudo de un periodo de hasta 31 días en la hora de Bogotá: el dinero y los vehículos cobrados en total, por tipo de vehículo, por operador y por día, con los comprobantes anulados aparte. Lo exporta en un archivo CSV con el resumen y el detalle de cada comprobante del periodo, sin placas. | Administrador | BR-12, sección 1.3 |

## 3. Requisitos no funcionales

Las categorías siguen el modelo de calidad ISO/IEC 25010:2023; la de costo se
agrega por la restricción de presupuesto del proyecto. Cada requisito tiene una
meta medible y una forma de verificarla. Los de desempeño y fiabilidad se
evalúan en el Sprint 3, como parte del objetivo específico 4. NFR-02 y NFR-05 se cumplen en parte en el Sprint 2 (longitud de la contraseña y verificación básica del rol) y se completan en el Sprint 3. NFR-14 mide la
consulta del historial, así que depende de US-13 y sigue su misma prioridad.

### 3.1 Seguridad

| ID | Requisito | Verificación | Sprint |
|---|---|---|---|
| NFR-01 | Las contraseñas se almacenan con un algoritmo de hash adaptativo con sal (Argon2id o bcrypt). Nunca se guardan en texto plano ni de forma reversible. | Revisión de código y prueba automatizada | 2 |
| NFR-02 | Las contraseñas tienen mínimo 15 caracteres y se aceptan hasta 64, sin reglas de composición. Se rechazan las que aparecen en una lista de contraseñas comunes o filtradas y la igual al correo de la cuenta, y no se exige cambio periódico (NIST SP 800-63B-4). La lista son las 10.898 contraseñas de 15 a 64 caracteres del top 1.000.000 de xato-net de SecLists (licencia MIT), en minúsculas y sin duplicados, más una lista corta de contraseñas propias del sistema o comunes en español; la comparación es exacta, sin distinguir mayúsculas y conservando los espacios. Aplica a toda contraseña nueva: al crear una cuenta, al restablecerla y al cambiar la propia, desde la aplicación o desde los scripts. Las contraseñas ya guardadas no se revisan, porque solo se guarda su hash. | Pruebas automatizadas | 2 y 3 |
| NFR-03 | Tras 5 intentos fallidos de inicio de sesión en 15 minutos, la cuenta se bloquea durante 15 minutos. Cuentan las contraseñas incorrectas posteriores al último inicio de sesión exitoso o restablecimiento de la contraseña de la cuenta; los intentos hechos durante el bloqueo no cuentan ni lo prolongan. Cada intento fallido queda en la bitácora (FR-19). | Prueba automatizada | 3 |
| NFR-04 | La sesión expira tras 30 minutos de inactividad y, como máximo, a las 12 horas. Cerrar sesión o desactivar una cuenta invalida sus sesiones de inmediato. | Prueba automatizada | 2 |
| NFR-05 | Cada petición a la API verifica el rol en el servidor según la matriz de la sección 1.2. Una acción no permitida responde 403 y queda en la bitácora. | Una prueba automatizada por cada ✗ de la matriz | 2 y 3 |
| NFR-06 | Toda entrada se valida en el servidor contra un esquema (tipo, formato y longitud), y el acceso a datos usa consultas parametrizadas. | Pruebas automatizadas con entradas inválidas | 2 |
| NFR-07 | Los errores no exponen detalles internos al cliente (trazas, consultas SQL, versiones). El detalle queda solo en los registros del servidor. | Pruebas automatizadas | 2 |
| NFR-08 | La API limita las peticiones por IP: 100 por minuto en general y, además, 10 cada 15 minutos entre el inicio de sesión y el cambio de la propia contraseña. Al superarlo responde 429 con el tiempo de espera en segundos (`Retry-After`). | Prueba automatizada | 3 |
| NFR-09 | La comunicación usa exclusivamente HTTPS (TLS 1.2 o superior), y la base de datos y sus respaldos están cifrados en reposo. | Revisión de configuración y escaneo TLS | 2 |
| NFR-10 | Ningún secreto (contraseñas, llaves o tokens) está en el repositorio. En AWS, los secretos se gestionan con un servicio de secretos, y GitHub tiene activado el escaneo de secretos. | Escaneo de secretos y revisión | 1 a 3 |
| NFR-11 | Al cierre de cada sprint, las dependencias no tienen vulnerabilidades conocidas de severidad alta o crítica. | npm audit y Dependabot | 1 a 3 |
| NFR-12 | La bitácora de auditoría es de solo inserción: nadie puede modificarla ni borrarla desde la aplicación. Cada evento registra quién, qué, cuándo y desde qué IP. | Pruebas de integridad en la base de datos | 2 |

### 3.2 Eficiencia de desempeño

| ID | Requisito | Verificación | Sprint |
|---|---|---|---|
| NFR-13 | El registro de ingreso y el de salida responden en menos de 500 ms en el percentil 95, con 20 usuarios concurrentes. | Prueba de carga en AWS | 3 |
| NFR-14 | La consulta del historial con filtros responde en menos de 2 s en el percentil 95, con 100.000 estadías registradas (cerca de un año de un parqueadero con 300 vehículos diarios). | Prueba de carga con datos sintéticos | 3 |
| NFR-15 | Bajo la carga de NFR-13, la tasa de errores es menor al 1 %. | Prueba de carga | 3 |

### 3.3 Fiabilidad

| ID | Requisito | Verificación | Sprint |
|---|---|---|---|
| NFR-16 | La disponibilidad mensual es de al menos 99 % (unas 7 horas de caída al mes como máximo). | Monitoreo de disponibilidad durante el periodo de evaluación | 3 |
| NFR-17 | Si el proceso de la API falla, se reinicia automáticamente en menos de 1 minuto. | Detener el proceso y medir la recuperación | 3 |
| NFR-18 | La base de datos tiene respaldos automáticos diarios, con retención de 7 días y recuperación a un punto en el tiempo. Una restauración completa toma menos de 2 horas. | Simulacro de restauración documentado | 3 |

### 3.4 Mantenibilidad

| ID | Requisito | Verificación | Sprint |
|---|---|---|---|
| NFR-19 | Todo cambio entra a main por pull request; desde el Sprint 2, además, con la integración continua en verde. | Protección de rama e integración continua | 1 a 3 |
| NFR-20 | Cada ejemplo de la sección 5 de las reglas de negocio es una prueba automatizada, y la lógica de negocio tiene al menos 80 % de cobertura de líneas. | Reporte de cobertura en CI | 2 |

### 3.5 Capacidad de interacción

| ID | Requisito | Verificación | Sprint |
|---|---|---|---|
| NFR-21 | Un operador registra un ingreso desde una sola pantalla, sin recargar la página, en menos de 15 segundos. | Prueba con 3 usuarios | 3 |
| NFR-22 | La interfaz funciona en las dos últimas versiones de Chrome, Edge y Firefox, en pantallas desde 1024 px de ancho. | Prueba manual | 3 |

### 3.6 Costo

| ID | Requisito | Verificación | Sprint |
|---|---|---|---|
| NFR-23 | El costo mensual de la infraestructura en AWS no supera USD 30. AWS Budgets alerta al 80 % y ejecuta una acción automática al 100 %. | Reportes de AWS Budgets | 2 y 3 |

## 4. Historias de usuario

Formato: "Como… quiero… para…", con criterios de aceptación "Dado… cuando…
entonces…". Priorización MoSCoW. Las historias Must del núcleo del registro y la facturación se entregan desplegadas en el Sprint 2; las demás Must y las Should se desarrollan en el Sprint 3. Mientras tanto, el script de arranque crea las cuentas y carga la tarifa, y el periodo de gracia queda con un valor inicial. En el Sprint 2, US-07 entrega la lista de vehículos dentro; la búsqueda por placa se completa en el Sprint 3.
Las Should son importantes pero no imprescindibles: si la capacidad del Sprint 3 no alcanza, pasan al backlog del producto, y esa decisión se informa en la revisión del sprint.

### 4.1 Resumen

| ID | Historia | Requisitos | Prioridad | Sprint |
|---|---|---|---|---|
| US-01 | Iniciar y cerrar sesión | FR-01, FR-02 | Must | 2 |
| US-02 | Crear cuentas de operador | FR-03 | Must | 3 |
| US-03 | Desactivar y reactivar cuentas | FR-04 | Must | 3 |
| US-04 | Restablecer la contraseña de un operador | FR-05 | Should | 3 |
| US-05 | Cambiar mi contraseña | FR-06 | Should | 3 |
| US-06 | Registrar el ingreso de un vehículo | FR-07, FR-08, FR-09, FR-25 | Must | 2 y 3 |
| US-07 | Ver los vehículos que están dentro y buscar por placa | FR-10, FR-11 | Must | 2 y 3 |
| US-08 | Registrar la salida y calcular el cobro | FR-12, FR-13 | Must | 2 |
| US-09 | Emitir el comprobante de pago | FR-14 | Must | 2 |
| US-10 | Anular o corregir una estadía | FR-15, FR-21, FR-22 | Must | 3 |
| US-11 | Configurar la tarifa por minuto | FR-16 | Must | 2 |
| US-12 | Configurar el periodo de gracia | FR-17 | Must | 2 |
| US-13 | Consultar el historial | FR-18 | Should | 3 |
| US-14 | Consultar la bitácora de auditoría | FR-19 | Should | 3 |
| US-15 | Ver y exportar el resumen de recaudo | FR-20 | Should | 3 |
| US-16 | Configurar el tope por periodo | FR-23 | Must | 3 |
| US-17 | Ver y configurar los cupos del parqueadero | FR-24 | Should | 3 |

### 4.2 Historias y criterios de aceptación

#### US-01 Iniciar y cerrar sesión

**Como** operador o administrador, **quiero** iniciar y cerrar sesión **para**
que solo yo pueda actuar con mi cuenta.

- **Dado** una cuenta activa, **cuando** ingreso el correo y la contraseña correctos, **entonces** accedo a las funciones de mi rol.
- **Dado** una cuenta desactivada, **cuando** intento iniciar sesión, **entonces** el acceso se rechaza con el mismo mensaje que una contraseña incorrecta, para no revelar qué cuentas existen.
- **Dado** 5 intentos fallidos en 15 minutos, sin un inicio de sesión exitoso ni un restablecimiento de la contraseña entre ellos, **cuando** intento de nuevo, aun con la contraseña correcta, **entonces** el acceso se rechaza con el mismo mensaje durante 15 minutos desde el quinto intento (NFR-03).
- **Dado** que cerré sesión, **cuando** se reutiliza la sesión anterior, **entonces** la API responde 401.

#### US-02 Crear cuentas de operador

**Como** administrador, **quiero** crear cuentas de operador **para** que cada
persona opere con su propia identidad.

- **Dado** un correo no registrado y una contraseña válida, **cuando** creo la cuenta, **entonces** el operador puede iniciar sesión, y el sistema le exige cambiar la contraseña antes de permitir cualquier otra acción.
- **Dado** una contraseña de menos de 15 caracteres, que está en la lista de contraseñas comunes o filtradas o igual al correo de la cuenta, **cuando** creo la cuenta, **entonces** se rechaza y no se crea nada (NFR-02).
- **Dado** un correo ya registrado, aunque cambien las mayúsculas, **cuando** creo la cuenta, **entonces** se rechaza y no se crea nada (RI-15).
- **Dado** que soy operador, **cuando** intento crear una cuenta, **entonces** la API responde 403.

En el Sprint 3 (S3-07), la cuenta se crea con el cambio de contraseña pendiente
(RI-16), y desde S3-16 (US-05) el sistema exige cambiarla antes de cualquier
otra acción. Desde el #50, también se rechazan las contraseñas comunes o
filtradas y la igual al correo (NFR-02). Desde la aplicación solo se
crean cuentas de operador: las de administrador las crea el script de arranque
(decisión 3 de la sección 1.3).

#### US-03 Desactivar y reactivar cuentas

**Como** administrador, **quiero** desactivar la cuenta de un operador **para**
cortar su acceso sin perder el rastro de sus registros.

- **Dado** un operador con sesión abierta, **cuando** desactivo su cuenta, **entonces** su siguiente petición responde 401 (NFR-04).
- **Dado** una cuenta desactivada, **cuando** se consultan sus registros, **entonces** la cuenta y sus registros se conservan.
- **Dado** una cuenta desactivada, **cuando** la reactivo, **entonces** el operador puede volver a iniciar sesión.
- **Dado** una cuenta reactivada, **cuando** se usa una sesión abierta antes de desactivarla, **entonces** la API responde 401: desactivar cerró esas sesiones.
- **Dado** una cuenta de administrador, **cuando** intento desactivarla, **entonces** se rechaza, para que el único administrador no pueda bloquearse.

#### US-04 Restablecer la contraseña de un operador

**Como** administrador, **quiero** restablecer la contraseña de un operador
**para** que recupere el acceso si la olvida.

- **Dado** un operador, **cuando** restablezco su contraseña con una temporal de 15 a 64 caracteres, **entonces** sus sesiones abiertas se invalidan, un bloqueo por intentos fallidos se levanta y el evento queda en la bitácora con mi usuario y mi IP.
- **Dado** que restablecí la contraseña de un operador, **cuando** él inicia sesión con ella, **entonces** el sistema le exige cambiarla antes de permitir cualquier otra acción (RI-16).
- **Dado** una cuenta de operador desactivada, **cuando** restablezco su contraseña, **entonces** sigue desactivada.
- **Dado** una contraseña temporal que está en la lista de contraseñas comunes o filtradas o igual al correo del operador, **cuando** la restablezco, **entonces** se rechaza y no cambia nada (NFR-02).
- **Dado** una cuenta de administrador, incluida la mía, **cuando** intento restablecer su contraseña desde la aplicación, **entonces** la API lo rechaza: la de un administrador se restablece con el script de recuperación (sección 1.3, decisión 3), y la propia se cambia con US-05.
- **Dado** que soy operador, **cuando** intento restablecer la contraseña de otro usuario, **entonces** la API responde 403.

#### US-05 Cambiar mi contraseña

**Como** operador o administrador, **quiero** cambiar mi contraseña **para** mantener mi cuenta segura.

- **Dado** que ingreso mi contraseña actual y una nueva válida, **cuando** confirmo, **entonces** la contraseña cambia, mis demás sesiones se cierran y la sesión desde la que la cambié sigue abierta.
- **Dado** que la contraseña actual es incorrecta, **cuando** confirmo, **entonces** el cambio se rechaza y mi sesión sigue abierta; el intento no cuenta para el bloqueo de NFR-03, y el límite estricto de NFR-08 acota cuántos se pueden hacer.
- **Dado** una contraseña nueva de menos de 15 o más de 64 caracteres, que está en la lista de contraseñas comunes o filtradas, igual a mi correo o igual a la actual, **cuando** confirmo, **entonces** el cambio se rechaza (NFR-02, RI-16).
- **Dado** que mi contraseña fue asignada por otra persona, **cuando** inicio sesión, **entonces** el sistema me exige cambiarla antes de permitir cualquier otra acción; solo puedo cambiarla o cerrar sesión (RI-16, sección 1.3, decisión 4).

Que la contraseña nueva sea distinta de la actual no es una regla de
composición (NFR-02): si fuera la misma, quien la asignó la seguiría
conociendo. La contraseña nueva se revisa antes que la actual, como su
longitud: una contraseña común se rechaza aunque la actual sea incorrecta.

#### US-06 Registrar el ingreso de un vehículo

**Como** operador, **quiero** registrar el ingreso de un vehículo **para** que
su estadía se cuente desde ese momento.

- **Dado** una placa con estadía activa, **cuando** intento registrar su ingreso, **entonces** se rechaza con una alerta de posible placa clonada (BR-03), y el intento queda en la bitácora con los datos del vehículo rechazado.
- **Dado** que escribo `abc-123`, **cuando** registro el ingreso, **entonces** la placa se guarda como `ABC123`.
- **Dado** una placa con formato inválido para su tipo de vehículo, **cuando** registro el ingreso, **entonces** se rechaza.
- **Dado** que la petición incluye una hora de ingreso, **cuando** se registra, **entonces** el sistema la ignora y usa la del servidor (BR-16).
- **Dado** que la última bicicleta recibió B23, **cuando** registro una bicicleta sin placa, **entonces** recibe B24, que veo en grande para entregárselo al cliente (BR-20, S3-20).
- **Dado** que el administrador no ha fijado la tarifa de bicicletas, **cuando** registro una bicicleta, **entonces** se rechaza con un aviso, y no gasta un código.
- **Dado** una bicicleta dentro, **cuando** el administrador corrige su color o su marca, **entonces** el reemplazo conserva el código; corregirla a carro o moto, o al revés, se rechaza (BR-17).

#### US-07 Ver los vehículos que están dentro y buscar por placa

**Como** operador, **quiero** ver los vehículos que están dentro y buscarlos
por placa **para** encontrar rápido la estadía al momento de la salida.

- **Dado** varias estadías activas, **cuando** abro la lista, **entonces** veo placa, tipo, color y hora de ingreso de cada una.
- **Dado** que busco `abc123` o `ABC-123`, **cuando** existe una estadía activa de `ABC123`, **entonces** aparece como resultado.
- **Dado** que escribo una parte de la placa, como `bc 1`, **cuando** busco, **entonces** veo los vehículos dentro cuya placa la contiene, como `ABC123` y `ABC12D`.
- **Dado** que ningún vehículo dentro coincide, **cuando** busco, **entonces** se indica con la placa buscada.

#### US-08 Registrar la salida y calcular el cobro

**Como** operador, **quiero** registrar la salida y que el sistema calcule el
cobro **para** no hacer cálculos a mano.

- **Dado** una estadía activa, **cuando** inicio la salida, **entonces** veo los datos del ingreso para verificarlos antes de confirmar (BR-04).
- **Dado** un carro con tarifa de $230 y gracia de 5 minutos que estuvo 37 min 50 s, **cuando** confirmo la salida, **entonces** el cobro es $8.500 (caso 4 de las reglas de negocio).
- **Dado** una moto que estuvo 3 minutos, **cuando** confirmo la salida, **entonces** el cobro es $0 (caso 1).
- **Dado** que la tarifa cambió mientras el vehículo estaba dentro, **cuando** confirmo la salida, **entonces** se cobra con la tarifa vigente al ingreso (BR-11).
- **Dado** una tarifa de $33, un tope de $11.000 cada 12 horas y una estadía de 15 horas, **cuando** confirmo la salida, **entonces** el cobro es $16.900 (caso 12 de las reglas de negocio, BR-18).

#### US-09 Emitir el comprobante de pago

**Como** operador, **quiero** entregar un comprobante **para** que el cliente
tenga constancia de lo que pagó.

- **Dado** una salida confirmada, **cuando** se emite el comprobante, **entonces** muestra su número consecutivo, placa, ingreso, salida, minutos cobrados, tarifa aplicada, el tope por periodo y su descuento si se aplicó, ajuste por redondeo y total (BR-14).
- **Dado** un comprobante en pantalla, **cuando** lo imprimo desde el navegador, **entonces** sale completo en una página.

#### US-10 Anular o corregir una estadía

**Como** administrador, **quiero** anular o corregir una estadía registrada por error, **para** que el cobro sea correcto sin borrar evidencia.

- **Dado** una estadía, **cuando** la anulo con un motivo, **entonces** queda anulada con mi usuario y la hora del servidor, y se conserva en el historial.
- **Dado** que no escribo un motivo, **cuando** intento anular o corregir, **entonces** se rechaza.
- **Dado** una estadía activa registrada con la placa ABC128 a las 8:02, **cuando** la corrijo a ABC123 con un motivo, **entonces** ABC128 queda anulada y se crea una estadía activa ABC123 con ingreso a las 8:02, vinculada a la anulada (BR-17).
- **Dado** una estadía registrada como moto que en realidad es un carro, **cuando** corrijo el tipo, **entonces** el reemplazo usa la tarifa de carro vigente a la hora de ingreso original (BR-11) y, si la estadía estaba cerrada, recibe un comprobante nuevo con el cobro recalculado.
- **Dado** una estadía cerrada con su comprobante, **cuando** corrijo su placa, su tipo, su color o su marca con un motivo, **entonces** queda anulada con su comprobante, y el reemplazo queda cerrado con las mismas horas de ingreso y salida, el operador que registró la salida y un comprobante nuevo con otro número, aunque la placa corregida esté dentro otra vez (BR-17).
- **Dado** una salida registrada a la estadía de un carro que sigue dentro, **cuando** la corrijo indicando la estadía del carro que salió, **entonces** la primera se anula con su comprobante y se reemplaza por una activa con su misma hora de ingreso, y la segunda queda cerrada con la hora de esa salida, el operador que la registró y un comprobante nuevo, aunque no queden cupos para la primera (BR-17, BR-19).
- **Dado** que la placa corregida ya tiene una estadía activa, **cuando** intento corregir una estadía activa, **entonces** se rechaza con 409 y no cambia nada (RI-02).
- **Dado** una estadía activa de moto que en realidad es un carro y que no quedan cupos de carros, **cuando** corrijo el tipo, **entonces** la corrección se hace, porque el vehículo ya está dentro (BR-19).
- **Dado** que soy operador, **cuando** intento anular o corregir, **entonces** la API responde 403.

La primera parte se entrega en el Sprint 3 (S3-10): corregir la placa, el tipo,
el color o la marca de una estadía activa (FR-21 para estadías activas), con los
criterios segundo, tercero, cuarto (sin el comprobante nuevo), séptimo, octavo y
noveno. La segunda parte (S3-11) anula sin reemplazo una estadía activa o
cerrada, con su comprobante, desde el historial (FR-15), con los criterios
primero, segundo y último. La tercera parte (S3-21) corrige una estadía cerrada
desde el historial, con un comprobante nuevo (FR-21 para estadías cerradas),
con los criterios segundo, cuarto (con el comprobante nuevo), quinto y último.
La cuarta parte (S3-22) corrige desde el historial una salida registrada a la
estadía equivocada (FR-22), con los criterios segundo, sexto y último. Con ella,
US-10 queda completa.

#### US-11 Configurar la tarifa por minuto

**Como** administrador, **quiero** configurar la tarifa por minuto de cada tipo
de vehículo **para** fijar el precio de mi parqueadero dentro de la ley.

- **Dado** un tope de $230 para carro, **cuando** configuro $200, **entonces** se crea una versión nueva, vigente desde ese momento.
- **Dado** un tope de $230 para carro, **cuando** configuro $250, **entonces** se rechaza indicando el tope vigente (BR-10).
- **Dado** una tarifa anterior, **cuando** creo una nueva, **entonces** la anterior se conserva sin cambios (BR-11).

#### US-12 Configurar el periodo de gracia

**Como** administrador, **quiero** configurar el periodo de gracia **para**
no cobrar a quienes salen en pocos minutos.

- **Dado** una gracia de 5 minutos, **cuando** la cambio a 10, **entonces** se crea una versión nueva que solo aplica a los ingresos posteriores (BR-11).
- **Dado** un valor negativo o no entero, **cuando** lo guardo, **entonces** se rechaza.

#### US-13 Consultar el historial

**Como** operador o administrador, **quiero** consultar el historial de
estadías y comprobantes **para** revisar la operación y encontrar un vehículo
que ya salió.

- **Dado** estadías de varios días, **cuando** elijo un día, **entonces** veo las que ingresaron ese día en hora de Bogotá, de la más reciente a la más antigua, con su estado (dentro, cerrada o anulada) y, si se cerró, el número y el total de su comprobante.
- **Dado** que escribo la placa completa o una parte de ella sin elegir un día, **cuando** busco, **entonces** veo sus estadías de todos los días, activas, cerradas y anuladas.
- **Dado** que elijo carro o moto, **cuando** busco, **entonces** solo veo ese tipo de vehículo.
- **Dado** más de 500 resultados, **cuando** busco, **entonces** veo los 500 más recientes y un aviso para filtrar más.
- **Dado** que el vehículo que busco en la lista de vehículos dentro ya salió, **cuando** no aparece, **entonces** se sugiere buscarlo en el historial.
- **Dado** estadías de varios días, **cuando** filtro por fechas, placa, operador o estado, **entonces** veo solo las que cumplen el filtro.
- **Dado** que elijo un rango de días, **cuando** busco, **entonces** veo las estadías que ingresaron desde el primer día hasta el último en hora de Bogotá, los dos incluidos, sin un máximo de días; si falta una de las dos fechas o la primera es posterior a la segunda, se rechaza.
- **Dado** que elijo un estado (dentro, cerrada o anulada), **cuando** busco, **entonces** solo veo las estadías en ese estado, y una estadía anulada que se corrigió indica que fue corregida (BR-17).
- **Dado** que soy administrador y elijo un operador, **cuando** busco, **entonces** veo las estadías cuyo ingreso o cuya salida registró esa cuenta, también si la cuenta está desactivada.
- **Dado** que soy operador, **cuando** intento filtrar por operador, **entonces** la API responde 403.
- **Dado** 100.000 estadías registradas, **cuando** filtro, **entonces** el resultado llega en menos de 2 segundos (NFR-14).

La primera parte se entrega en el Sprint 3 (S3-06): la pestaña Historial, con
un día, la placa y el tipo de vehículo, y los cinco primeros criterios. La
segunda parte (S3-23) agrega el rango de días, el estado y el operador, con los
criterios sexto a décimo. Con ella, US-13 queda completa. La medición de NFR-14
con todos los filtros se reporta en `docs/evaluacion.md` (objetivo 4). Exportar
o imprimir el historial no hace parte de esta historia (decisión 5 de la
sección 1.3).

#### US-14 Consultar la bitácora de auditoría

**Como** administrador, **quiero** consultar la bitácora **para** saber quién
hizo qué y cuándo.

- **Dado** eventos registrados, **cuando** consulto la bitácora, **entonces** veo el usuario, la acción, la fecha y la IP de cada uno.
- **Dado** que elijo un rango de días, **cuando** consulto, **entonces** veo los eventos ocurridos desde el primer día hasta el último en hora de Bogotá, los dos incluidos, sin un máximo de días, del más reciente al más antiguo; si falta una de las dos fechas o la primera es posterior a la segunda, se rechaza.
- **Dado** un evento sobre una estadía o una cuenta, **cuando** lo veo, **entonces** veo también la placa o el código de la estadía, o el nombre de la cuenta; un evento del sistema (un script) aparece sin usuario.
- **Dado** que elijo una acción, **cuando** consulto, **entonces** solo veo los eventos de esa acción.
- **Dado** que elijo un usuario, **cuando** consulto, **entonces** veo los eventos que hizo esa cuenta, también si está desactivada, y no los que solo la afectan (como un inicio de sesión fallido con su correo).
- **Dado** más de 500 eventos, **cuando** consulto, **entonces** veo los 500 más recientes y un aviso para filtrar más.
- **Dado** que soy operador, **cuando** intento consultar la bitácora, **entonces** la API responde 403 y el intento queda en la bitácora.
- **Dado** cualquier usuario, **cuando** intenta modificar o borrar un evento, **entonces** no es posible (NFR-12).

Se entrega en el Sprint 3 (S3-24), en dos partes: la consulta en la API y la
sección "Bitácora" de la web, solo para el administrador. Con ellas, US-14
queda completa. La consulta de la bitácora no queda registrada en ella
(`docs/modelo-datos.md`, sección 4.1, eventos descartados). Exportar la
bitácora o filtrar por el registro afectado (una placa o una cuenta) no hace
parte de esta historia.

#### US-15 Ver y exportar el resumen de recaudo

**Como** administrador, **quiero** ver el dinero recaudado y los vehículos
cobrados en un periodo **para** llevar la contabilidad del parqueadero, cuadrar
caja con lo que entrega cada operador y saber si el parqueadero se está
moviendo.

- **Dado** comprobantes de varios operadores en un día, **cuando** abro el resumen, **entonces** veo el total por operador y el total del día.
- **Dado** que elijo un periodo de hasta 31 días ("Desde" y "Hasta", en la hora de Bogotá), **cuando** consulto, **entonces** veo el dinero y los vehículos del periodo en total, por tipo de vehículo, por operador y por cada día, también los días sin cobros.
- **Dado** un comprobante de $0 dentro del periodo de gracia, **cuando** se calcula el resumen, **entonces** cuenta como vehículo (BR-08).
- **Dado** una estadía que salió en un día y se anuló después, **cuando** se calcula el resumen, **entonces** su comprobante no se suma y se muestra aparte, con los demás anulados del periodo.
- **Dado** un vehículo que sigue dentro, **cuando** se calcula el resumen, **entonces** no cuenta.
- **Dado** un periodo de más de 31 días o que termina antes de empezar, **cuando** consulto, **entonces** se rechaza.
- **Dado** que soy operador, **cuando** intento ver el resumen, **entonces** la API responde 403 y el intento queda en la bitácora.
- **Dado** un resumen en pantalla, **cuando** lo exporto, **entonces** descargo un archivo CSV con el resumen y el detalle de cada comprobante del periodo, por número: fecha y hora de ingreso y de salida, tipo de vehículo, minutos, total, quién registró la salida y estado, con el motivo si está anulado.
- **Dado** el archivo exportado, **cuando** lo reviso, **entonces** no tiene placas ni correos.
- **Dado** un nombre de operador o un motivo que empieza con `=`, `+`, `-` o `@`, **cuando** se exporta, **entonces** la hoja de cálculo lo muestra como texto y no lo ejecuta como fórmula.

Cada comprobante cuenta en el día de su salida, y "vehículos" son los
comprobantes emitidos. El operador de cada cobro es quien registró la salida,
que puede ser un administrador. El máximo de 31 días cubre cualquier mes, el
periodo con el que el parqueadero cierra sus cuentas; mantiene acotada cada
consulta (unos 9.300 comprobantes con 300 vehículos al día, NFR-14) y deja
legible el detalle por día. Para un trimestre o un año se suman los meses.
Ampliar el máximo es cambiar un parámetro; para rangos muy largos convendría un
índice en la hora de salida y una vista por mes.

El archivo exportado es para que el administrador se lo entregue al contador:
RoloPark no lo envía, y qué se entrega lo decide el responsable del
parqueadero (Ley 1581 de 2012, decisión 5 de la sección 1.3). No lleva placas
ni correos, porque la contabilidad no los necesita (minimización de datos), pero
sí la hora de ingreso y la de salida de cada comprobante, para que cualquiera
pueda comprobar los minutos cobrados. La numeración puede tener huecos sin que
falte un comprobante: la aplicación no puede borrarlos (RI-13), pero el número
que tomó una salida que falló no se vuelve a usar. El resumen se imprime desde el navegador.

#### US-16 Configurar el tope por periodo

**Como** administrador, **quiero** configurar un valor máximo por periodo de
horas **para** cobrar las estadías largas como lo hace mi parqueadero, sin
dejar de cobrar por minuto.

- **Dado** que no hay un tope vigente, **cuando** configuro 12 horas y $11.000, **entonces** se crea una versión vigente desde ese momento, y el cambio queda en la bitácora con mi usuario y mi IP.
- **Dado** un tope vigente, **cuando** lo cambio a 13 horas, **entonces** la versión anterior se cierra y se conserva sin cambios (BR-11).
- **Dado** un tope vigente, **cuando** lo desactivo, **entonces** los ingresos posteriores se cobran sin tope, y los vehículos que ya están dentro conservan el suyo (BR-11).
- **Dado** un periodo de 0 o de 25 horas, o un valor de $0, **cuando** lo guardo, **entonces** se rechaza y no cambia nada.
- **Dado** que soy operador, **cuando** intento consultar o cambiar el tope, **entonces** la API responde 403.

#### US-17 Ver y configurar los cupos del parqueadero

**Como** operador, **quiero** ver cuántos cupos quedan libres para carros y
motos **para** no recibir más vehículos de los que caben. **Como**
administrador, **quiero** fijar los cupos de cada tipo de vehículo **para**
ampliarlos cuando se habiliten más espacios.

- **Dado** que fijo 30 cupos de carros, **cuando** guardo, **entonces** se crea una versión vigente desde ese momento, y el cambio queda en la bitácora con mi usuario y mi IP.
- **Dado** que hay 26 carros dentro y 30 cupos, **cuando** miro el marcador, **entonces** veo 4 libres, 26 ocupados y 30 cupos; las estadías cerradas y anuladas no cuentan.
- **Dado** que no quedan cupos de carros, **cuando** registro el ingreso de un carro, **entonces** se rechaza con un aviso, el intento queda en la bitácora con los datos del vehículo, y las motos siguen entrando.
- **Dado** que hay más carros dentro que cupos, **cuando** el administrador baja los cupos, **entonces** los carros dentro no se afectan y los nuevos se rechazan hasta que haya cupo.
- **Dado** un tipo sin cupos configurados, **cuando** registro un ingreso, **entonces** entra sin límite, y el marcador muestra solo los ocupados.
- **Dado** -1 o 10.001 cupos, **cuando** los guardo, **entonces** se rechazan y no cambia nada.
- **Dado** que soy operador, **cuando** intento cambiar los cupos, **entonces** la API responde 403.

## 5. Matriz de trazabilidad

### 5.1 Objetivos específicos

| Objetivo específico | Se cumple con | Requisitos relacionados |
|---|---|---|
| OE1. Diseñar el modelo de datos y la arquitectura | Reglas de negocio, requisitos, modelo de datos y arquitectura (Sprint 1) | Todos los FR (el modelo debe soportarlos); integridad y trazabilidad: BR-03, BR-11, BR-12, BR-15, BR-16, NFR-12 |
| OE2. Desarrollar los módulos de registro y facturación | Historias de usuario (Sprints 2 y 3) | FR-01 a FR-25; NFR-01 a NFR-08, NFR-20 |
| OE3. Desplegar en AWS con buenas prácticas de seguridad | Despliegue (Sprint 2) | NFR-09 a NFR-11, NFR-16 a NFR-18, NFR-23 |
| OE4. Evaluar el desempeño y la confiabilidad | Pruebas de carga, disponibilidad, restauración y usabilidad (Sprint 3), con los resultados en `docs/evaluacion.md` | NFR-13 a NFR-18, NFR-21, NFR-22 |

### 5.2 Requisitos funcionales

| Requisito | Origen | Historia |
|---|---|---|
| FR-01 | Sección 1.3 | US-01 |
| FR-02 | NFR-04 | US-01 |
| FR-03 | Sección 1.3 | US-02 |
| FR-04 | Sección 1.3, BR-12 | US-03 |
| FR-05 | Sección 1.3 | US-04 |
| FR-06 | Sección 1.3 | US-05 |
| FR-07 | BR-01, BR-02, BR-11, BR-16 | US-06 |
| FR-08 | BR-02 | US-06 |
| FR-09 | BR-03 | US-06 |
| FR-10 | Necesidad operativa | US-07 |
| FR-11 | BR-13 | US-07 |
| FR-12 | BR-04 | US-08 |
| FR-13 | BR-05, BR-06, BR-07, BR-08, BR-11, BR-16, BR-18 | US-08 |
| FR-14 | BR-14 | US-09 |
| FR-15 | BR-12, BR-16 | US-10 |
| FR-16 | BR-09, BR-10, BR-11, BR-15 | US-11 |
| FR-17 | BR-08, BR-11 | US-12 |
| FR-18 | BR-12 | US-13 |
| FR-19 | BR-03, BR-12 | US-14 |
| FR-20 | BR-12, sección 1.3 | US-15 |
| FR-21 | BR-11, BR-12, BR-16, BR-17 | US-10 |
| FR-22 | BR-12, BR-16, BR-17 | US-10 |
| FR-23 | BR-11, BR-18 | US-16 |
| FR-24 | BR-19 | US-17 |
| FR-25 | BR-20 | US-06 |

Cobertura: las 19 reglas de negocio (BR-01 a BR-19) aparecen en al menos un
requisito funcional, y los 24 requisitos funcionales tienen al menos una
historia de usuario. En el Sprint 2 se agrega una columna con las pruebas que
verifican cada requisito.

### 5.3 Origen y validación

Cada requisito y cada decisión de diseño tiene uno de cuatro orígenes. Los que
salen del diagnóstico exploratorio (`docs/diagnostico.md`) y los que son
propuesta del estudiante se validan en la visita a los parqueaderos, después de
la Entrega 2 (`docs/diagnostico.md`, sección 6).

| Origen | Requisitos y decisiones | Validación |
|---|---|---|
| Norma verificada | Cobro por minuto y sin permanencia mínima (BR-05), redondeo al múltiplo de $50 inferior (BR-07), tarifa con IVA por tipo de vehículo (BR-09), tope legal (BR-10, BR-15) y contenido del comprobante (BR-14) | Contrastados con el Decreto 652 de 2025 y el Decreto 026 de 2026 (`docs/reglas-de-negocio.md`, sección 3) |
| Observado en el diagnóstico | Verificación de la placa a la salida (BR-04, parqueadero A), tiquete perdido sin recargo (BR-13, B), comprobante con las dos horas (BR-14, A y B), tope por periodo (BR-18 y FR-23; B, C y D), capacidad por tipo de vehículo (BR-19 y FR-24; A y B) y operación sin conexión (#54, D) | Se confirman en la visita |
| Revisado con la asesora | Alcance de la Entrega 2 y flujo mínimo que debe funcionar para la Semana TIC: iniciar sesión, registrar un ingreso, ver los vehículos dentro, registrar la salida, cobrar y emitir el comprobante | Reunión del 7 de noviembre de 2026; flujo en producción desde el 11 de noviembre (S2-12) |
| Propuesta del estudiante | Solo minutos completos (BR-06), alerta de posible placa clonada (BR-03), periodo de gracia (BR-08), versiones de tarifa y gracia (BR-11), anulación sin borrado (BR-12), horas asignadas por el servidor (BR-16) y corrección por reemplazo (BR-17) | Pendientes de validar en la visita |

## 6. Referencias

Congreso de la República de Colombia. (2012, 17 de octubre). *Ley Estatutaria
1581 de 2012, por la cual se dictan disposiciones generales para la protección
de datos personales*. Diario Oficial No. 48.587.
https://www.funcionpublica.gov.co/eva/gestornormativo/norma.php?i=49981

International Organization for Standardization & International Electrotechnical
Commission. (2023). *Systems and software engineering — Systems and software
Quality Requirements and Evaluation (SQuaRE) — Product quality model*
(ISO/IEC Standard No. 25010:2023).

National Institute of Standards and Technology. (2025). *Digital identity
guidelines: Authentication and authenticator management* (NIST Special
Publication 800-63B-4). https://doi.org/10.6028/NIST.SP.800-63B-4

OWASP Foundation. (2025). *OWASP Application Security Verification Standard
5.0.0*. https://owasp.org/www-project-application-security-verification-standard/

## 7. Historial de cambios

| Versión | Fecha | Cambio |
|---|---|---|
| 1.0 | 8 de octubre de 2026 | Versión inicial |
| 1.1 | 10 de octubre de 2026 | Toda contraseña asignada por otra persona debe cambiarse en el primer inicio de sesión (sección 1.3, FR-03, FR-05, US-02 y US-04). Los ingresos rechazados por placa con estadía activa y los accesos denegados quedan en la bitácora (FR-09, FR-19 y US-06). Hallazgos del modelo de datos, S1-04. |
| 1.2 | 16 de octubre de 2026 | Sprints alineados con el plan de 3 sprints: US-02, US-03, US-10 y US-12 pasan al Sprint 3; NFR-09, NFR-12 y NFR-23 se verifican desde el Sprint 2; NFR-19 aclara que la integración continua aplica desde el Sprint 2. |
| 1.3 | 20 de octubre de 2026 | FR-21 y FR-22: corrección de estadías por reemplazo (BR-17). US-10 pasa a "Anular o corregir una estadía", con cuatro criterios nuevos. Nueva fila en la matriz de permisos. Origen de FR-02 (NFR-04) y FR-10 (necesidad operativa). Regla para las historias Should, y dependencia de NFR-14 respecto de US-13. |
| 1.4 | 22 de octubre de 2026 | El administrador también corrige registros (BR-17). US-05 usa los actores definidos. US-09: el comprobante muestra su número consecutivo. |
| 1.5 | 30 de octubre de 2026 | Replaneación del Sprint 2 del 26 de octubre, según la capacidad medida: US-11, NFR-03, NFR-08 y NFR-22 pasan al Sprint 3, y US-07, NFR-02 y NFR-05 se completan en el Sprint 3. El script de arranque carga la tarifa. Correcciones: frase duplicada en la sección 3, criterio de US-04 fuera de lugar, criterio repetido en US-06 y referencias de la sección 6 partidas por el historial. |
| 1.6 | 12 de noviembre de 2026 | Nombre visible del producto: RoloPark (ADR 0010). (#71) |
| 1.7 | 14 de noviembre de 2026 | Origen y validación de los requisitos (sección 5.3), con el diagnóstico en `docs/diagnostico.md`. US-11 y US-12 se entregaron en el Sprint 2 (S2-25, #48). Se quita la referencia de OWASP repetida después del historial. S3-01 (#45) |
| 1.8 | 15 de noviembre de 2026 | Tope por periodo (BR-18): FR-23 y US-16, fila nueva en la matriz de permisos y actor administrador con el tope. FR-13, US-08 y US-09 incluyen el tope. Cobertura con 18 reglas y 23 requisitos (decía 17 reglas, de BR-01 a BR-16). S3-04 (#14) |
| 1.9 | 15 de noviembre de 2026 | El operador también consulta el historial: decisión 5 de la sección 1.3 (exportarlo sería solo del administrador; Ley 1581 de 2012), matriz de permisos, actor operador, FR-18 con el tipo de vehículo y US-13 para los dos actores, con los criterios de su primera parte (S3-06). FR-11 y US-07: búsqueda por la placa completa o por una parte de ella. S3-05 (#49) |
| 1.10 | 16 de noviembre de 2026 | FR-04 y US-03: desactivar cierra las sesiones abiertas, y una cuenta de administrador no se desactiva desde la aplicación. US-02: correo repetido, y una nota sobre lo que llega con US-05 (cambio obligatorio, RI-16) y con el endurecimiento del inicio de sesión (contraseñas filtradas, NFR-02). S3-07 (#105) y S3-08 (#106) |
| 1.11 | 19 de noviembre de 2026 | Cupos por tipo de vehículo (BR-19): FR-24 y US-17 (Should), dos filas nuevas en la matriz de permisos y actor administrador con los cupos. Cobertura con 19 reglas y 24 requisitos; origen de BR-19 en la sección 5.3. S3-09 (#110) |
| 1.12 | 22 de noviembre de 2026 | US-10 en dos partes: la primera (S3-10) corrige una estadía activa, y quedan pendientes anular, corregir una estadía cerrada y corregir una salida. Criterio nuevo: la corrección del tipo no se rechaza por cupos (BR-19). S3-10 (#116) |
| 1.13 | 22 de noviembre de 2026 | US-10: la segunda parte (S3-11) anula una estadía activa o cerrada sin reemplazo (FR-15). Quedan pendientes corregir una estadía cerrada y corregir una salida. S3-11 (#121) |
| 1.14 | 26 de noviembre de 2026 | La fila del OE4 en la matriz de trazabilidad (sección 5.1) remite a `docs/evaluacion.md`, con los resultados de la restauración, la carga y el monitoreo. El texto de los requisitos no cambia. S3-13 (#127) |
| 1.15 | 26 de noviembre de 2026 | Decisión 3 de la sección 1.3: si nadie puede iniciar sesión como administrador, la contraseña de una cuenta de administrador se restablece con el script de recuperación por Session Manager; la recuperación por correo sigue fuera del alcance. S3-15 (#131) |
| 1.16 | 27 de noviembre de 2026 | US-05: criterios del cambio de la propia contraseña (cierra las demás sesiones, longitud, distinta de la actual) y del cambio obligatorio antes de cualquier otra acción (RI-16). Decisión 4 de la sección 1.3: qué permite la API mientras el cambio está pendiente, e incluye el script de recuperación. US-02: el cambio obligatorio ya existe. S3-16 (#134) |
| 1.17 | 28 de noviembre de 2026 | US-04: criterios del restablecimiento de la contraseña de un operador desde la web (longitud de la temporal, el bloqueo se levanta, una cuenta desactivada sigue desactivada, una cuenta de administrador se rechaza). S3-17 (#135) |
| 1.18 | 28 de noviembre de 2026 | FR-20 y US-15: el resumen del recaudo es de un periodo de hasta 31 días, con el dinero y los vehículos en total, por tipo de vehículo, por operador y por día, y los comprobantes anulados aparte (BR-12). Criterios nuevos (comprobantes de $0, anulados, vehículos dentro, periodo inválido, 403) y por qué el máximo es de 31 días. S3-18 (#140) |
| 1.19 | 28 de noviembre de 2026 | FR-20 y US-15: el administrador exporta el resumen del recaudo en un archivo CSV con el detalle de cada comprobante, sin placas ni correos. Criterios de la exportación, fila del recaudo en la matriz de permisos (sección 1.2), decisión 5 de la sección 1.3 y por qué la numeración puede tener huecos. S3-19 (#143) |
| 1.20 | 28 de noviembre de 2026 | US-15: el detalle exportado también trae la fecha y la hora de ingreso de cada comprobante, para comprobar los minutos cobrados. S3-19 (#143) |
| 1.21 | 29 de noviembre de 2026 | Bicicletas: FR-25 (código consecutivo asignado por el sistema), FR-07 sin placa para una bicicleta y con el rechazo de un tipo sin tarifa, FR-23 igual para todos los tipos, y tres criterios nuevos en US-06. Matriz de trazabilidad con FR-25 (OE2 cubre FR-01 a FR-25). S3-20 (#147) |
| 1.22 | 1 de diciembre de 2026 | NFR-03 y US-01: los intentos fallidos se cuentan desde el último inicio de sesión exitoso o restablecimiento de la contraseña, y los hechos durante el bloqueo no cuentan ni lo prolongan; con la cuenta bloqueada, también la contraseña correcta se rechaza con el mismo mensaje. #50 |
| 1.23 | 1 de diciembre de 2026 | NFR-08 con el límite estricto: 10 peticiones cada 15 minutos por IP, compartidas por el inicio de sesión y el cambio de la propia contraseña, y el tiempo de espera en la respuesta 429. US-05: una contraseña actual incorrecta no cuenta para el bloqueo de NFR-03. #50 |
| 1.24 | 3 de diciembre de 2026 | NFR-02 completo: la fuente y el tamaño de la lista de contraseñas comunes o filtradas, la lista corta propia, el rechazo de una contraseña igual al correo, cómo se compara y a qué contraseñas aplica. US-02, US-04 y US-05 con el rechazo; las notas de US-02 y US-05 ya no lo dejan para después. #50 |
| 1.25 | 6 de diciembre de 2026 | US-10 en tres partes: la tercera (S3-21) corrige una estadía cerrada con un comprobante nuevo. Criterio nuevo: el reemplazo de una estadía cerrada queda cerrado con las mismas horas, el operador de la salida y un comprobante nuevo, aunque la placa esté dentro otra vez; el rechazo por placa activa (RI-02) aplica a la corrección de una estadía activa. S3-21 (#154) |
| 1.26 | 7 de diciembre de 2026 | US-10 en cuatro partes: la cuarta (S3-22) corrige una salida registrada a la estadía equivocada, y US-10 queda completa. El criterio de la salida dice que la estadía cerrada por error se anula con su comprobante y que la del vehículo que salió toma el operador de esa salida y un comprobante nuevo, aunque no queden cupos. S3-22 (#157) |
| 1.27 | 8 de diciembre de 2026 | FR-18: el filtro por fechas es un día o un rango de días de ingreso, el operador es la cuenta que registró el ingreso o la salida, y solo el administrador filtra por operador (fila nueva en la matriz de permisos y decisión 5 de la sección 1.3). US-13 en dos partes: la segunda (S3-23) agrega el rango de días sin máximo, el estado (con las estadías corregidas) y el operador, con cuatro criterios nuevos; US-13 queda completa. S3-23 (#162) |
| 1.28 | 8 de diciembre de 2026 | FR-19: la bitácora se consulta por un rango de días en hora de Bogotá, sin un máximo, con filtros opcionales por acción y por la cuenta que la hizo, y muestra los 500 eventos más recientes; incluye los ingresos rechazados por falta de cupo. US-14 con seis criterios nuevos (rango, registro afectado y eventos del sistema, acción, usuario, límite de 500 y 403) y la nota de que queda completa con S3-24. S3-24 (#163) |
| 1.29 | 8 de diciembre de 2026 | La tarea S3-23 se cita con su issue (#162) y no con su primer pull request (#160), en la línea Tarea y en la fila 1.27. S3-25 (#166) |
