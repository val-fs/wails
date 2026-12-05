# 11 — Seguridad, estado del proyecto y soporte

## Origen y relación con Baileys

Wails parte del código y la arquitectura de [Baileys, de WhiskeySockets](https://github.com/WhiskeySockets/Baileys). Mantiene cambios propios, pero conserva la atribución y los avisos de licencia del proyecto original.

Wails no está afiliado a WhatsApp ni a Meta. Se conecta mediante protocolos no oficiales de WhatsApp Web, que pueden cambiar sin aviso.

## Estado actual: base de prueba y rendimiento en evaluación

Wails sigue en fase de prueba y el rendimiento todavía se está midiendo. Las optimizaciones actuales son trabajo en curso; no podemos asegurar que la biblioteca sea más rápida o consuma menos memoria que Baileys u otras implementaciones.

El rendimiento puede variar según:

- La versión de Node.js, el sistema operativo y la arquitectura.
- La CPU, memoria disponible, almacenamiento y presión del event loop.
- La red, el estado del servicio y la cantidad de eventos/notificaciones pendientes.
- El tamaño de los grupos, la cantidad de dispositivos, el volumen del historial y los medios procesados.
- Las dependencias opcionales/nativas y la configuración elegida.
- Los cambios del protocolo, las capacidades experimentales y las decisiones del servidor de WhatsApp.

Según la carga y el entorno, Wails puede rendir igual o peor que otras alternativas. No afirmaremos que una optimización funciona hasta medirla. En cada actualización buscaremos mejorar el rendimiento y corregir regresiones, aunque no todas las versiones serán más rápidas en todos los casos.

## Matriz de funciones experimentales o dependientes del servidor

| Área | Estado | Advertencia |
|---|---|---|
| Conexión y autenticación | API principal disponible | Los cambios de WhatsApp pueden requerir actualizaciones y volver a vincular una sesión. |
| Mensajería habitual | Implementada en la base | El servidor puede rechazar envíos por reglas, privacidad, estado o restricciones de la cuenta. |
| `only` y `selective` en grupos | Funciones avanzadas específicas de Wails | La selección depende de mapeos PN/LID y resolución de dispositivos; no es una garantía de privacidad ni de entrega. |
| Llamadas privadas y grupales | **Experimental/no estable** | No se promete que todas las llamadas, cuentas, dispositivos o redes funcionen. |
| Audio y vídeo de llamadas | **Experimental/no estable** | La negociación, el relay, el formato de medios, FFmpeg y el entorno pueden impedir que funcione. |
| Chats de voz grupales silenciosos | No expuesto como API pública en esta base | No confundir un chat de voz grupal con una llamada grupal normal. |
| MEX y GraphQL internos | **Experimental/dependiente de WhatsApp** | Consultas, IDs, permisos y experimentos del servidor pueden cambiar sin aviso. |
| Interoperabilidad | Parcial | La recepción de mensajes de ciertos contactos interop en dispositivos vinculados no está soportada de extremo a extremo en esta base. |
| Rendimiento y optimización | **En prueba/evaluación** | No se garantiza una mejora medible de velocidad, memoria o eficiencia. |

Las APIs internas, las consultas MEX/GraphQL, las funciones basadas en experimentos de cuenta y las capacidades de interoperabilidad deben aislarse detrás de adaptadores propios y validarse antes de utilizarlas en producción.

## Protección de credenciales

El estado de autenticación contiene claves privadas, credenciales y otros datos que permiten acceder a la cuenta vinculada.

- Usa permisos de filesystem restrictivos.
- No registres `auth.state`, claves Signal, tokens ni contenido sensible.
- Separa sesiones de distintos usuarios/procesos.
- No abras la misma sesión desde varios procesos simultáneamente.
- Cierra el AuthStore al terminar el proceso.
- Protege las copias de seguridad y limita quién puede restaurarlas.

El AuthStore compacto serializa y comprime datos, pero **no cifra el archivo en reposo**. Utiliza cifrado de disco/volumen o una solución de almacenamiento protegida si el entorno lo requiere.

## Privacidad y datos

Los mensajes, contactos, grupos, perfiles, recibos y medios pueden incluir información personal. Tu aplicación debe:

- Recoger y conservar solo los datos necesarios.
- Definir plazos de retención y mecanismos de borrado.
- Controlar acceso a logs y dumps de memoria.
- No compartir archivos recibidos sin autorización.
- Validar MIME y tamaño antes de abrir/convertir archivos.
- Proteger rutas de destino para evitar traversal y sobrescrituras.
- Evitar escribir contenido completo de mensajes en logs de producción.

## Límites y rendimiento

Wails expone límites configurables de mensajes pendientes, medios, subidas, cachés y tiempo de conexión. Aumentarlos indiscriminadamente puede elevar consumo de RAM, CPU y tráfico o agravar la presión de servidor.

Configura límites de concurrencia, timeouts y tamaños según métricas reales del entorno. Para medios grandes, prefiere streams. Para sincronizaciones históricas, procesa por lotes y no bloquees el event loop. Si vas a comparar rendimiento, utiliza el mismo hardware, versión de Node, cuenta de prueba, red, historial y carga de trabajo; mide tanto `heapUsed` como `external`, `arrayBuffers` y RSS.

## Cómo queremos mantener Wails

No queremos publicar un simple fork más de Baileys y dejarlo sin mantenimiento. Vamos a mantener las modificaciones propias, atender errores que se puedan reproducir y actualizar la documentación junto con el código. Las prioridades son la estabilidad, el uso responsable de recursos, la compatibilidad de dispositivos y una descripción clara de las funciones experimentales.

El compromiso es mantener el proyecto y buscar mejoras en cada versión. No podemos garantizar que todas las funciones de WhatsApp funcionen siempre ni controlar los cambios que haga el servidor.
