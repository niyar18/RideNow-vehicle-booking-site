# Rider live tracking

The authenticated `/ride/[id]` page uses a booking snapshot followed by the existing Socket.IO gateway. It only treats the push feed as live after the gateway acknowledges the private booking room. Location and trip changes arrive as pushes; the API is not queried after each GPS update.

- On a healthy room, reconcile missed events against the authenticated status endpoint every 25–35 seconds, jittered per rider. A reconnect reauthorizes room membership and requests a fresh snapshot.
- If the room has not been acknowledged or disconnects, poll at a jittered 4–6 seconds and back off to 30 seconds after failed requests. The page de-duplicates requests, pauses polling when hidden, and stops at trip end. An in-flight snapshot cannot overwrite a newer booking update or a recent live GPS point.
- At 10,000 healthy rider tabs, the steady-state periodic booking snapshot rate is about 333 requests/second rather than 3,333. This excludes startup, reconnects, route lookups and shared-link traffic. This is an estimate, not a capacity test.
- HTTP fallback can only show the last location available from the database. This change does not make new GPS coordinates available when the gateway or the driver is offline.
- Public share links and driver screens are unchanged. No deployment settings, paid plans, database migrations or new runtime dependencies are required.

## Loopback verification

From `jatri/`, build with `NEXT_PUBLIC_SOCKET_SERVER=http://127.0.0.1:3921 npm run build`. Start locally with `AUTH_SECRET=local-fixture-only npm run start -- --hostname 127.0.0.1 --port 3920`. Set `AUDIT_DEPS` to a separate directory containing `playwright-core` and `socket.io`, and set `AUDIT_CHROMIUM` to a local Chromium path. Run `node e2e/rider-realtime.mjs`. It uses an isolated WebSocket gateway and mocked HTTP endpoints; never point it at production. Unit tests cover the recovery timer and the status API authorization separately.
