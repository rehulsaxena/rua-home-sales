# RUA HOME Sales catalogue pilot

Run with Node.js 24 and `npm start`. The server listens on port 3000 locally.
On Render use a Node Web Service in Singapore, build command `npm install`,
start command `npm start`, and health check path `/healthz`.

Set these values in the hosting service's secret environment settings.

- `RUA_PILOT_PASSWORD` is a random password of at least 24 characters. Sign in
  as `pilot`. Use the hosted HTTPS URL.
- `RUA_WP_USER` and `RUA_WP_APP_PASSWORD` are the dedicated, read-only
  WordPress bridge account credentials. The server sends authenticated GET
  requests to ruahome.in. Credentials stay on the server.
- `OTP_PROVIDER` selects how the customer OTP is delivered: `console`
  (default, logs a simulated OTP), `interakt` (WhatsApp only), `msg91`
  (SMS only), or `both` (WhatsApp + SMS, OTP still sent if one channel fails).
- `INTERAKT_API_KEY` is the Interakt account's API key (Basic auth token).
- `INTERAKT_WA_TEMPLATE_NAME` is the approved Interakt **Authentication**
  template carrying only the OTP code, e.g. `order_verification_otp`.
  Required whenever `OTP_PROVIDER` is `interakt` or `both`.
- `INTERAKT_WA_ORDER_TEMPLATE_NAME` is the approved Interakt **Utility**
  template carrying the order items/total and the "an OTP follows" note,
  e.g. `order_confirmation_details`. Optional -- if unset, only the OTP
  template is sent. When set, it is sent first, then the OTP template
  always follows as a separate message (Meta's Authentication template body
  is locked and can never carry order details itself).
- `INTERAKT_WA_LANGUAGE_CODE` is the template language code (default `en`).
- `MSG91_AUTH_KEY`, `MSG91_TEMPLATE_ID`, and `MSG91_OTP_VAR_NAME` (default
  `OTP`) configure the SMS fallback. Required whenever `OTP_PROVIDER` is
  `msg91` or `both`.

The pilot shows the matched WooCommerce catalogue and supports demo carts,
simulated OTP, and session-only orders. Enter fictional customer information.
The pilot sign-in is shared. Employee accounts, PostgreSQL order storage,
production pricing, WhatsApp/SMS OTP, accounting, and an Android APK are
pending. No write requests are sent to WooCommerce.
