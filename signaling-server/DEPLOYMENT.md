# Production signaling deployment

Grace Garden Tag is a static Godot Web game plus a separate, vendor-neutral signaling service. The signaling process only creates rooms and relays WebRTC SDP/ICE setup messages. Gameplay stays on host-authoritative WebRTC data channels.

Current production endpoints:

- Game: `https://grace-garden-tag.netlify.app`
- Health: `https://grace-garden-tag-signaling.onrender.com/health`
- WebSocket: `wss://grace-garden-tag-signaling.onrender.com/ws`

Phase 14.4 changes the current protocol to v6 for the field-based Invasion attack. Service 1.5.0 temporarily supports isolated v2, v3, v4, v5, and v6 rooms, so existing clients remain usable with same-version peers during rollout. A projectile-based v5 client cannot join a field-based v6 room. Redeploy the existing Render service and pass the v6 checker before publishing the new Netlify client.

## Runtime contract

- Node.js: 22 or newer.
- Startup command: `node server.mjs` from `signaling-server/`.
- Listener: `HOST` defaults to `0.0.0.0`; `PORT` defaults to `9080` and accepts the provider-assigned port.
- WebSocket path: `/ws`.
- Health: `GET /health`.
- Version: `GET /version`.
- Persistence: none; rooms and their protocol versions are intentionally ephemeral and held in memory.
- Instance count: exactly **1**. Multiple replicas would split rooms because Phase 11 adds no shared database or sticky-session design.
- TLS: terminate HTTPS/WSS at the hosting provider. The Node process may listen with plain HTTP internally.

## Environment variables

| Variable | Production value | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `production` | Enables the production startup guard. |
| `PORT` | Provider supplied | Internal listener port. Do not assume external port 9080. |
| `HOST` | `0.0.0.0` | Accept reverse-proxy traffic. |
| `ALLOWED_ORIGINS` | `https://grace-garden-tag.netlify.app` | Comma-separated exact Web origins allowed to upgrade. Required in production. Add deploy-preview origins explicitly when testing them. |
| `HEARTBEAT_INTERVAL_MS` | `30000` | Ping cadence used to find dead browser sockets. |
| `CLIENT_TIMEOUT_MS` | `90000` | Removes peers that no longer answer traffic or pings. |
| `ABANDONED_ROOM_TIMEOUT_MS` | `120000` | Cleans a room whose host is no longer connected. Active-host rooms are never expired by age. |

Do not put TURN passwords, room codes, SDP bodies, ICE candidates, or user identifiers in environment values or logs.

## Deploy on a WebSocket-capable Node host

1. Create one service from the `signaling-server/` directory. Do not create more than one replica.
2. Select Node 22+ and use `node server.mjs` as the startup command, or deploy the included `Dockerfile`.
3. Configure the production environment variables above. A platform-assigned `PORT` takes precedence over the fallback.
4. Enable the provider's public HTTPS domain and WebSocket upgrades. No vendor SDK is required.
5. Keep minimum/maximum instance count at one and disable scale-to-multiple-replicas behavior.
6. Visit `https://REAL-SIGNALING-HOST/health`. It must return HTTP 200 with `service_version: "1.5.0"`, `protocol_version: 6`, and `supported_protocol_versions: [2,3,4,5,6]`.
7. Run the full WSS integration check; health alone is not sufficient:

   ```text
   node tools/check-signaling.mjs https://REAL-SIGNALING-HOST https://grace-garden-tag.netlify.app
   ```

   This verifies `/health`, the `wss://REAL-SIGNALING-HOST/ws` upgrade, room creation, a second client joining, offer/answer relay, leave, and cleanup.

8. Inspect service logs. They should contain concise lifecycle events without SDP, candidates, room codes, or peer IDs.

Version 2–5 clients may use the same service during rollout, but only peers with the same version may share a room. A cross-version join must return `PROTOCOL_MISMATCH`. No paid service, account, or billable infrastructure should be created without explicit authorization.

## Configure and export the Godot client

Only after the real endpoint passes the protocol-v6 integration check:

1. Open `resources/multiplayer/local_party_config.tres`.
2. Set `production_signaling_server_url` to `wss://grace-garden-tag-signaling.onrender.com/ws`.
3. Leave `development_signaling_server_url` as `ws://127.0.0.1:9080/ws` for local debug builds.
4. Run all Godot and Node tests.
5. Export the release Web preset:

   ```text
   godot --headless --path . --export-release Web build/web/index.html
   ```

6. Confirm the release selector resolves the production WSS URL. The development string remains in the shared resource for debug builds but cannot be selected by a release build.
7. Deploy the contents of `build/web/` to Netlify. The root `netlify.toml` already publishes that directory.
8. Load the production game, open Local Party, create a room, join from a second browser, leave, and re-enter Local Party.

The rollout order is strict: push the Phase 14.4 `signaling-server/` changes to the private repository Render tracks; wait for Render's single instance to deploy; verify `/health` and the production checker; then publish the v6 Godot client. Do not publish the Phase 14.4 Netlify client while Render still reports protocol 5.

Invite links continue to derive the active Web page origin and append `?room=CODE`; they prefill Join and never auto-join.

## Local development

From `signaling-server/`:

```text
node server.mjs
```

The debug Godot build selects `ws://127.0.0.1:9080/ws`. For a browser served from `http://127.0.0.1:8765`, optional local origin enforcement can be tested with:

```text
ALLOWED_ORIGINS=http://127.0.0.1:8765,http://localhost:8765
```

## Physical-device acceptance

### Test A — same Wi-Fi

1. Desktop or phone opens the production Netlify game and creates a room.
2. A second iPhone/Android device joins using the room code or invite link.
3. Verify every human sees instructions independently, countdown waits for all acknowledgements, then verify movement, tags, IT state, Freeze Flower, timer, results, rematch, and return to lobby.

### Test B — reverse host

Let the phone create the room and the desktop join. Repeat movement, tagging, Freeze Flower, background/foreground, results, and rematch.

### Test C — different networks

Put one device on Wi-Fi and the other on cellular. If signaling/create/join succeeds but WebRTC reports `COULD NOT CONNECT TO HOST`, record the browser/device/network pair. That is evidence of an ICE/NAT path problem and likely need for TURN, not a signaling outage.

### iPhone Safari

Check room-code keyboard, Copy Code/Invite Link, joystick multitouch, audio unlock, portrait/landscape behavior, background/foreground handling, host pause, client focus loss, results, Play Again, and Safari's fullscreen limitations.

### Android Chrome

Check Local Party, joystick and keyboard where available, audio, background/foreground behavior, WebRTC establishment, synchronized gameplay, and rematch.

## STUN and TURN

The committed ICE list contains Google STUN and supports multiple entries. STUN-only may fail on restrictive or symmetric NATs. TURN is not deployed in Phase 11. Do not commit a long-lived TURN password into this static Web client; browser-visible TURN credentials should be short-lived credentials issued by an authenticated service. Add that only after cross-network results demonstrate the need.
