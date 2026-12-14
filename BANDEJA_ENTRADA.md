# Bandeja de Entrada IMAP

La lectura de correo usa IMAP del buzón cPanel; las respuestas se envían mediante la API de Brevo. El remitente verificado configurado para Brevo se conserva y `IMAP_USER` se utiliza como dirección `Reply-To`.

Configura estas variables en el `.env` local y en **Render → Environment**:

| Variable | Uso |
| --- | --- |
| `IMAP_HOST` | Host IMAP indicado por cPanel, normalmente `mail.tudominio.com` (no necesariamente el dominio raíz). |
| `IMAP_USER` | Dirección del buzón; también se usa como `Reply-To`. |
| `IMAP_PASS` | Contraseña del buzón. |
| `IMAP_PORT` | Puerto IMAP; opcional, por defecto `993`. |
| `IMAP_TLS` | TLS implícito; opcional, por defecto `true` para el puerto `993` y `false` para otros puertos. Para `143`, el cliente solicita STARTTLS automáticamente. |

En Render, revisa **Environment** y configura los valores del servidor de entrada que proporciona cPanel. La configuración SMTP de Brevo no determina ni valida estos valores. Para el puerto `993`, usa TLS implícito; para `143`, deja `IMAP_TLS=false` para negociar STARTTLS. Después de cambiar variables, reinicia/redeploya el servicio y comprueba los logs `[BandejaEntrada]` al actualizar la bandeja. Los errores registran endpoint, carpeta, host, puerto, origen/código y mensaje, pero nunca la contraseña.

La conexión de bandeja usa timeout de 30 segundos, lectura de 60 segundos y hasta dos reintentos con backoff para fallos de conexión transitorios. La interfaz no usa el loader global durante estas consultas, conserva la lista visible y presenta el detalle HTTP/IMAP del fallo y la hora de la última sincronización correcta de la sesión.

No publiques las credenciales ni las agregues al repositorio. Brevo debe tener verificada la dirección de remitente configurada para el envío saliente.
