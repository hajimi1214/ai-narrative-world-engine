# World resolution preflight guard

- Target: synthetic run at `/projects/synthetic-project/director/volume` on local Next dev server, port 3115.
- Data boundary: all API responses were intercepted and supplied as synthetic JSON; no author database, ledger, credentials, or model endpoint was accessed.
- Unknown-spend path: one preflight GET returned `eligible=false` with `USAGE_UNKNOWN`; the page showed the reason and did not send a recovery POST.
- Unsupported-contract path: a v0 checkpoint disabled the confirmation button; preflight GET and recovery POST counts were both zero.
- Responsive check: 390 CSS px viewport; document scroll width was 390 px, with no horizontal overflow.
- Limitation: the first mock pass returned JSON for the event-stream request and produced a browser MIME warning; this did not affect the tested confirmation guard. The API flow was synthetic, not a live-service test.
- The browser session and dev server were closed after the checks; no screenshot was captured.
