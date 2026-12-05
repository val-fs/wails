# Documentación de Wails

Las guías explican cómo conectar Wails, guardar una sesión y utilizar sus funciones de mensajería, medios, grupos, eventos y llamadas.

## Recorrido recomendado

1. [Instalación y conexión](01-instalacion-y-conexion.md)
2. [Autenticación y sesiones](02-autenticacion-y-sesiones.md)
3. [Configuración de makeWASocket](03-configuracion-makewasocket.md)
4. [Mensajes](04-mensajes.md)
5. [Medios](05-medios.md)
6. [Relay avanzado: only y selective](06-relay-avanzado.md)
7. [Eventos y almacenamiento](07-eventos-y-almacenamiento.md)
8. [Grupos y comunidades](08-grupos-y-comunidades.md)
9. [Llamadas experimentales](09-llamadas-experimentales.md)
10. [API adicional](10-api-adicional.md)
11. [Seguridad y soporte](11-seguridad-y-soporte.md)
12. [Diagnóstico, errores y rendimiento](12-diagnostico-y-rendimiento.md)

> **Estado del proyecto:** Wails parte de Baileys de WhiskeySockets. El rendimiento aún está en prueba y no se garantiza una mejora de velocidad o consumo de memoria. Las llamadas y varias API internas siguen siendo experimentales. Los detalles están en [Seguridad y soporte](11-seguridad-y-soporte.md).

## Convenciones

- Los ejemplos usan módulos ES. Importa desde `@wails/core`; evita depender de archivos internos de `src/`.
- Usa los JID que devuelve Wails. No construyas manualmente JID de dispositivos ni conviertas PN y LID por tu cuenta.
- Espera las operaciones asíncronas con `await` y maneja sus errores.
- Las opciones indicadas como predeterminadas corresponden al código de esta base. Al actualizar Wails, revisa los cambios y la guía de configuración de la versión que uses.
- Los métodos que acceden a operaciones internas de WhatsApp (MEX, GraphQL, interop, pagos, IA y otros servicios) pueden depender de experimentos o permisos de cuenta y pueden cambiar sin aviso.

## Alcance

Las guías cubren las operaciones habituales de una aplicación: conexión, autenticación, eventos, mensajes, medios, grupos, relay y llamadas. No documentan cada método interno ni cada campo de `WAProto` como parte de una API estable. Para construir mensajes de bajo nivel, consulta el esquema incluido en la misma versión de Wails que estés usando.
