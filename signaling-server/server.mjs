import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import {
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  TYPES,
  errorMessage,
  isValidRoomCode,
  normalizeRoomCode,
  validateClientMessage,
  ROOM_STATES,
} from "./protocol.mjs";
import { RoomStore } from "./room-store.mjs";

export const SERVICE_NAME = "grace-garden-tag-signaling";
export const SERVICE_VERSION = "1.5.0";
export const WEBSOCKET_PATH = "/ws";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_CLIENT_TIMEOUT_MS = 90_000;
const DEFAULT_ABANDONED_ROOM_TIMEOUT_MS = 120_000;

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeOrigin(value) {
  try {
    return new URL(String(value)).origin.toLowerCase();
  } catch {
    return String(value ?? "").trim().replace(/\/$/, "").toLowerCase();
  }
}

export function parseAllowedOrigins(value = "") {
  return [...new Set(String(value)
    .split(",")
    .map((entry) => normalizeOrigin(entry))
    .filter(Boolean))];
}

export function isOriginAllowed(origin, allowedOrigins) {
  if (allowedOrigins.length === 0) return true;
  if (!origin) return false;
  return allowedOrigins.includes(normalizeOrigin(origin));
}

export function readRuntimeOptions(environment = process.env) {
  return {
    port: positiveInteger(environment.PORT, 9080),
    host: String(environment.HOST || "0.0.0.0"),
    nodeEnvironment: String(environment.NODE_ENV || "development"),
    allowedOrigins: parseAllowedOrigins(environment.ALLOWED_ORIGINS || ""),
    heartbeatIntervalMs: positiveInteger(environment.HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS),
    clientTimeoutMs: positiveInteger(environment.CLIENT_TIMEOUT_MS, DEFAULT_CLIENT_TIMEOUT_MS),
    abandonedRoomTimeoutMs: positiveInteger(environment.ABANDONED_ROOM_TIMEOUT_MS, DEFAULT_ABANDONED_ROOM_TIMEOUT_MS),
  };
}

function defaultLogger(event, details = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
}

function encodeFrame(payload, opcode = 0x1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  let header;
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, body.length]);
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, body]);
}

function closePayload(code, reason = "") {
  const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 120);
  const body = Buffer.alloc(2 + reasonBytes.length);
  body.writeUInt16BE(code, 0);
  reasonBytes.copy(body, 2);
  return body;
}

class FrameDecoder {
  constructor(onFrame, onError) {
    this.buffer = Buffer.alloc(0);
    this.onFrame = onFrame;
    this.onError = onError;
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const final = Boolean(first & 0x80);
      const opcode = first & 0x0f;
      const masked = Boolean(second & 0x80);
      let payloadLength = second & 0x7f;
      let offset = 2;
      if (!final || !masked) return this.onError("Unsupported WebSocket frame");
      if (payloadLength === 126) {
        if (this.buffer.length < 4) return;
        payloadLength = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this.buffer.length < 10) return;
        const largeLength = this.buffer.readBigUInt64BE(2);
        if (largeLength > BigInt(MAX_MESSAGE_BYTES)) return this.onError("Message too large");
        payloadLength = Number(largeLength);
        offset = 10;
      }
      if (payloadLength > MAX_MESSAGE_BYTES) return this.onError("Message too large");
      if (this.buffer.length < offset + 4 + payloadLength) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLength));
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      this.buffer = this.buffer.subarray(offset + payloadLength);
      this.onFrame(opcode, payload);
    }
  }
}

function writeJson(response, statusCode, body) {
  const encoded = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(encoded),
  });
  response.end(encoded);
}

function rejectUpgrade(socket, statusCode, statusText) {
  socket.end(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    "Connection: close\r\n" +
    "Content-Length: 0\r\n\r\n"
  );
}

export function createSignalingServer({
  allowedOrigins = [],
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  clientTimeoutMs = DEFAULT_CLIENT_TIMEOUT_MS,
  abandonedRoomTimeoutMs = DEFAULT_ABANDONED_ROOM_TIMEOUT_MS,
  logger = defaultLogger,
  now = () => Date.now(),
} = {}) {
  const rooms = new RoomStore({ now });
  const clients = new Map();
  const startedAt = now();
  let heartbeatTimer = null;
  let stopping = false;
  const log = (event, details = {}) => {
    if (typeof logger === "function") logger(event, details);
  };

  const httpServer = createServer((request, response) => {
    const requestUrl = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && requestUrl.pathname === "/health") {
      writeJson(response, 200, {
        ok: true,
        service: SERVICE_NAME,
        protocol_version: PROTOCOL_VERSION,
        supported_protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
        service_version: SERVICE_VERSION,
        uptime_seconds: Math.max(0, Math.floor((now() - startedAt) / 1000)),
        active_rooms: rooms.rooms.size,
        connected_peers: clients.size,
      });
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/version") {
      writeJson(response, 200, {
        service: SERVICE_NAME,
        protocol_version: PROTOCOL_VERSION,
        supported_protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
        service_version: SERVICE_VERSION,
      });
      return;
    }
    writeJson(response, 404, { ok: false, error: "NOT_FOUND" });
  });

  function send(client, message) {
    if (!client || client.socket.destroyed || !client.socket.writable) return;
    client.socket.write(encodeFrame(JSON.stringify(message)));
  }

  function clientProtocolVersion(client) {
    return client?.protocolVersion ?? PROTOCOL_VERSION;
  }

  function sendError(client, code, message) {
    send(client, errorMessage(code, message, clientProtocolVersion(client)));
  }

  function leaveRoom(client, notifySelf = false) {
    if (!client.roomCode) return;
    const previousRoomCode = client.roomCode;
    const previousRoom = rooms.get(previousRoomCode);
    const result = rooms.leave(previousRoomCode, client.peerId);
    client.roomCode = "";
    if (result.hostLeft) {
      for (const peerId of result.remainingPeerIds) {
        const remainingClient = clients.get(peerId);
        if (remainingClient) {
          remainingClient.roomCode = "";
          send(remainingClient, { type: TYPES.HOST_LEFT, protocol_version: clientProtocolVersion(remainingClient) });
        }
      }
      log("room_destroyed", { reason: "host_left", remaining_peers: result.remainingPeerIds.length });
    } else {
      for (const peerId of result.remainingPeerIds) {
        send(clients.get(peerId), {
          type: TYPES.PEER_LEFT,
          peer_id: client.peerId,
          protocol_version: clientProtocolVersion(clients.get(peerId)),
        });
      }
      if (previousRoom) log("peer_left", { remaining_peers: result.remainingPeerIds.length });
    }
    if (notifySelf) send(client, { type: TYPES.ROOM_LEFT, protocol_version: clientProtocolVersion(client) });
  }

  function handleMessage(client, text) {
    client.lastSeenAt = now();
    if (Buffer.byteLength(text, "utf8") > MAX_MESSAGE_BYTES) {
      sendError(client, "MESSAGE_TOO_LARGE", "Message exceeds 16 KiB.");
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      sendError(client, "INVALID_JSON", "Messages must be valid JSON.");
      return;
    }
    const validationError = validateClientMessage(message);
    if (validationError) {
      if (validationError === "PROTOCOL_MISMATCH") log("protocol_mismatch");
      sendError(
        client,
        validationError,
        validationError === "PROTOCOL_MISMATCH" ? "Incompatible multiplayer protocol version." : "Invalid signaling message."
      );
      return;
    }
    if (client.protocolVersion !== null && client.protocolVersion !== message.protocol_version) {
      sendError(client, "PROTOCOL_MISMATCH", "A connection cannot switch protocol versions.");
      return;
    }
    client.protocolVersion = message.protocol_version;
    if (client.roomCode) rooms.touch(client.roomCode);

    switch (message.type) {
      case TYPES.CREATE_ROOM: {
        leaveRoom(client);
        const room = rooms.create(client.peerId, client.protocolVersion);
        client.roomCode = room.roomCode;
        send(client, {
          type: TYPES.ROOM_CREATED,
          room_code: room.roomCode,
          peer_id: client.peerId,
          host_peer_id: client.peerId,
          protocol_version: room.protocolVersion,
        });
        log("room_created", { active_rooms: rooms.rooms.size });
        break;
      }
      case TYPES.JOIN_ROOM: {
        const roomCode = normalizeRoomCode(message.room_code);
        if (!isValidRoomCode(roomCode)) {
          sendError(client, "INVALID_ROOM_CODE", "Room codes use 4–6 unambiguous letters or digits.");
          break;
        }
        const existingRoom = rooms.get(roomCode);
        const previousPeers = existingRoom ? [...existingRoom.peerIds] : [];
        const result = rooms.join(roomCode, client.peerId, client.protocolVersion);
        if (!result.ok) {
          const errorText = result.code === "ROOM_FULL" ? "ROOM FULL" : result.code === "MATCH_IN_PROGRESS" ? "MATCH ALREADY IN PROGRESS" : result.code === "PROTOCOL_MISMATCH" ? "INCOMPATIBLE ROOM VERSION" : "ROOM NOT FOUND";
          sendError(client, result.code, errorText);
          break;
        }
        client.roomCode = roomCode;
        send(client, {
          type: TYPES.ROOM_JOINED,
          room_code: roomCode,
          peer_id: client.peerId,
          host_peer_id: result.room.hostPeerId,
          peers: [...result.room.peerIds],
          protocol_version: result.room.protocolVersion,
        });
        for (const peerId of previousPeers) {
          send(clients.get(peerId), {
            type: TYPES.PEER_JOINED,
            peer_id: client.peerId,
            protocol_version: result.room.protocolVersion,
          });
        }
        log("peer_joined", { room_peers: result.room.peerIds.length });
        break;
      }
      case TYPES.LEAVE_ROOM:
        leaveRoom(client, true);
        break;
      case TYPES.SET_ROOM_STATE: {
        const desiredState = String(message.room_state ?? "");
        const result = rooms.setState(client.roomCode, client.peerId, desiredState);
        if (!result.ok) {
          sendError(client, result.code, "Only the room host may change a valid room state.");
          break;
        }
        for (const peerId of result.room.peerIds) {
          send(clients.get(peerId), {
            type: TYPES.ROOM_STATE,
            room_state: desiredState,
            joinable: desiredState === ROOM_STATES.LOBBY,
            protocol_version: result.room.protocolVersion,
          });
        }
        break;
      }
      case TYPES.OFFER:
      case TYPES.ANSWER:
      case TYPES.ICE_CANDIDATE: {
        const targetPeerId = String(message.target_peer_id ?? "");
        if (!targetPeerId || targetPeerId === client.peerId || !rooms.peersShareRoom(client.peerId, targetPeerId, client.roomCode)) {
          sendError(client, "INVALID_TARGET", "Relay target is not in the same room.");
          break;
        }
        const relay = {
          type: message.type,
          from_peer_id: client.peerId,
          protocol_version: clientProtocolVersion(client),
        };
        if (message.type === TYPES.OFFER || message.type === TYPES.ANSWER) {
          relay.sdp = String(message.sdp ?? "").slice(0, MAX_MESSAGE_BYTES);
        } else {
          relay.media = String(message.media ?? "").slice(0, 256);
          relay.index = Number.isInteger(message.index) ? message.index : 0;
          relay.candidate = String(message.candidate ?? "").slice(0, 4096);
        }
        send(clients.get(targetPeerId), relay);
        break;
      }
    }
  }

  function dropClient(client, reason) {
    if (!client || !clients.has(client.peerId)) return;
    leaveRoom(client);
    clients.delete(client.peerId);
    if (!client.socket.destroyed) client.socket.destroy();
    log("peer_disconnected", { reason, connected_peers: clients.size });
  }

  function sweepNow() {
    const currentTime = now();
    for (const client of [...clients.values()]) {
      if (currentTime - client.lastSeenAt > clientTimeoutMs) {
        dropClient(client, "heartbeat_timeout");
      } else if (!client.socket.destroyed && client.socket.writable) {
        client.socket.write(encodeFrame(Buffer.alloc(0), 0x9));
      }
    }
    const removedRooms = rooms.cleanupAbandoned(new Set(clients.keys()), abandonedRoomTimeoutMs, currentTime);
    for (const removed of removedRooms) {
      for (const peerId of removed.remainingPeerIds) {
        const client = clients.get(peerId);
        if (client) {
          client.roomCode = "";
          send(client, { type: TYPES.HOST_LEFT, protocol_version: clientProtocolVersion(client) });
        }
      }
      log("room_destroyed", { reason: "abandoned", remaining_peers: removed.remainingPeerIds.length });
    }
    return removedRooms.length;
  }

  httpServer.on("upgrade", (request, socket) => {
    const requestUrl = new URL(request.url || "/", "http://localhost");
    if (requestUrl.pathname !== WEBSOCKET_PATH) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    const origin = String(request.headers.origin ?? "");
    if (!isOriginAllowed(origin, allowedOrigins)) {
      log("origin_rejected", { origin: normalizeOrigin(origin) || "missing" });
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const key = request.headers["sec-websocket-key"];
    const upgrade = String(request.headers.upgrade ?? "").toLowerCase();
    if (stopping || upgrade !== "websocket" || typeof key !== "string") {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const accept = createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    const peerId = `P${randomBytes(6).toString("hex").toUpperCase()}`;
    const client = { peerId, socket, roomCode: "", protocolVersion: null, lastSeenAt: now() };
    clients.set(peerId, client);
    const decoder = new FrameDecoder(
      (opcode, payload) => {
        client.lastSeenAt = now();
        if (opcode === 0x1) handleMessage(client, payload.toString("utf8"));
        else if (opcode === 0x8) {
          if (!socket.destroyed) socket.end(encodeFrame(payload, 0x8));
        } else if (opcode === 0x9) {
          socket.write(encodeFrame(payload, 0xA));
        }
      },
      (reason) => {
        sendError(client, "INVALID_FRAME", reason);
        socket.end();
      }
    );
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.on("close", () => dropClient(client, "socket_closed"));
    socket.on("error", () => {
      log("websocket_error");
      dropClient(client, "socket_error");
    });
  });

  return {
    rooms,
    clients,
    server: httpServer,
    sweepNow,
    getStats() {
      return { activeRooms: rooms.rooms.size, connectedPeers: clients.size };
    },
    async start(port = 9080, host = "127.0.0.1") {
      await new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, host, resolve);
      });
      if (heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(sweepNow, heartbeatIntervalMs);
        heartbeatTimer.unref();
      }
      return httpServer.address();
    },
    async stop() {
      if (stopping) return;
      stopping = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const client of [...clients.values()]) {
        client.roomCode = "";
        if (!client.socket.destroyed && client.socket.writable) {
          client.socket.write(encodeFrame(closePayload(1001, "Service restarting"), 0x8));
        }
        client.socket.destroy();
      }
      clients.clear();
      rooms.rooms.clear();
      if (!httpServer.listening) return;
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const runtime = readRuntimeOptions();
  if (runtime.nodeEnvironment === "production" && runtime.allowedOrigins.length === 0) {
    console.error("ALLOWED_ORIGINS is required when NODE_ENV=production.");
    process.exitCode = 1;
  } else {
    const signaling = createSignalingServer(runtime);
    let shutdownStarted = false;
    const shutdown = async (signal) => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      defaultLogger("service_stopping", { signal });
      await signaling.stop();
      defaultLogger("service_stopped");
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
    signaling.start(runtime.port, runtime.host).then((address) => {
      defaultLogger("service_started", {
        host: runtime.host,
        port: address.port,
        websocket_path: WEBSOCKET_PATH,
        protocol_version: PROTOCOL_VERSION,
        instance_count: 1,
      });
    }).catch((error) => {
      console.error(`Signaling startup failed: ${error.message}`);
      process.exitCode = 1;
    });
  }
}
