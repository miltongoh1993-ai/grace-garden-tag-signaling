# Grace Garden Tag signaling service

This is a small, dependency-free Node.js 22+ WebSocket signaling service. It stores rooms only in memory and relays WebRTC SDP/ICE setup messages; gameplay movement never travels through it.

Requirements: Node.js 22 or newer.

```powershell
cd signaling-server
npm start
```

Because there are no package dependencies, `node server.mjs` is equivalent and does not require `npm install`. The default listener is `0.0.0.0:9080`. Provider-assigned `PORT` and `HOST` environment variables override it. WebSocket upgrades use `/ws`; `GET /health` and `GET /version` provide safe operational diagnostics.

Run the automated protocol/room/relay suite with:

```powershell
node --test test/*.test.mjs
```

Debug Godot builds use `ws://127.0.0.1:9080/ws`. Release builds select `wss://grace-garden-tag-signaling.onrender.com/ws` from `resources/multiplayer/local_party_config.tres`; the endpoint passed the production health/WSS/create/join/relay/cleanup checker from the exact Netlify origin. Static Netlify hosts only the game, and the Godot export excludes this folder.

Production supports an exact comma-separated `ALLOWED_ORIGINS` allowlist, heartbeat cleanup, graceful SIGTERM/SIGINT shutdown, concise privacy-respecting logs, and exactly one in-memory instance. Phase 14.2 makes protocol v5 current because every connected human must acknowledge Gameplay Instructions before the host starts the countdown. Transitional `SUPPORTED_PROTOCOL_VERSIONS = [2, 3, 4, 5]` keeps older rooms available but isolated by exact protocol. Deploy service 1.4.0 before publishing the v5 Netlify client. See `DEPLOYMENT.md` for the complete deployment and real-device procedure.
