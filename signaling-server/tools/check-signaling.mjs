#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { PROTOCOL_VERSION, TYPES } from "../protocol.mjs";

const targetArgument = process.argv[2];
const origin = process.argv[3] || process.env.TEST_ORIGIN || "";

if (!targetArgument || !origin) {
  console.error("Usage: node tools/check-signaling.mjs <https://host|wss://host/ws> <allowed-game-origin>");
  process.exit(2);
}

function resolveEndpoints(value) {
  const target = new URL(value);
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  if (!["http:", "https:", "ws:", "wss:"].includes(target.protocol)) {
    throw new Error("Target must use http, https, ws, or wss.");
  }
  const httpProtocol = secure ? "https:" : "http:";
  const webSocketProtocol = secure ? "wss:" : "ws:";
  return {
    healthUrl: `${httpProtocol}//${target.host}/health`,
    websocketUrl: `${webSocketProtocol}//${target.host}/ws`,
  };
}

function encodeClientFrame(text, opcode = 0x1) {
  const payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text), "utf8");
  const mask = randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    throw new Error("Diagnostic message exceeds 65,535 bytes.");
  }
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index] ^ mask[index % 4];
  return Buffer.concat([header, mask, masked]);
}

class DiagnosticWebSocket {
  constructor(url, requestOrigin) {
    this.url = new URL(url);
    this.origin = requestOrigin;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.queue = [];
    this.waiters = [];
  }

  async open(timeoutMs = 8_000) {
    const secure = this.url.protocol === "wss:";
    const port = Number(this.url.port || (secure ? 443 : 80));
    this.socket = secure
      ? tlsConnect({ host: this.url.hostname, port, servername: this.url.hostname })
      : netConnect({ host: this.url.hostname, port });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out opening signaling socket.")), timeoutMs);
      const onError = (error) => {
        clearTimeout(timeout);
        reject(error);
      };
      this.socket.once("error", onError);
      this.socket.once(secure ? "secureConnect" : "connect", () => {
        const key = randomBytes(16).toString("base64");
        const path = `${this.url.pathname || "/ws"}${this.url.search}`;
        this.socket.write(
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${this.url.host}\r\n` +
          "Connection: Upgrade\r\n" +
          "Upgrade: websocket\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Origin: ${this.origin}\r\n\r\n`
        );
      });
      const onHandshakeData = (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const end = this.buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const headers = this.buffer.subarray(0, end).toString("utf8");
        this.buffer = this.buffer.subarray(end + 4);
        this.socket.off("data", onHandshakeData);
        this.socket.off("error", onError);
        clearTimeout(timeout);
        if (!headers.startsWith("HTTP/1.1 101")) {
          reject(new Error(`WebSocket upgrade failed: ${headers.split("\r\n")[0]}`));
          return;
        }
        this.socket.on("data", (data) => {
          this.buffer = Buffer.concat([this.buffer, data]);
          this.#decodeFrames();
        });
        this.#decodeFrames();
        resolve();
      };
      this.socket.on("data", onHandshakeData);
    });
  }

  send(message) {
    this.socket.write(encodeClientFrame(JSON.stringify({ protocol_version: PROTOCOL_VERSION, ...message })));
  }

  next(type, timeoutMs = 5_000) {
    const index = this.queue.findIndex((message) => message.type === type);
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = {
        type,
        resolve,
        timeout: setTimeout(() => {
          const waiterIndex = this.waiters.indexOf(waiter);
          if (waiterIndex >= 0) this.waiters.splice(waiterIndex, 1);
          reject(new Error(`Timed out waiting for ${type}.`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  close() {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(encodeClientFrame(Buffer.from([0x03, 0xe8]), 0x8));
    this.socket.end();
  }

  #deliver(message) {
    const index = this.waiters.findIndex((waiter) => waiter.type === message.type);
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      clearTimeout(waiter.timeout);
      waiter.resolve(message);
    } else {
      this.queue.push(message);
    }
  }

  #decodeFrames() {
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      let length = this.buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buffer.length < offset + length) return;
      const payload = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 0x1) this.#deliver(JSON.parse(payload.toString("utf8")));
      else if (opcode === 0x9) this.socket.write(encodeClientFrame(payload, 0xA));
      else if (opcode === 0x8) this.socket.end();
    }
  }
}

async function main() {
  const endpoints = resolveEndpoints(targetArgument);
  const healthResponse = await fetch(endpoints.healthUrl, { signal: AbortSignal.timeout(8_000) });
  if (!healthResponse.ok) throw new Error(`Health endpoint returned HTTP ${healthResponse.status}.`);
  const health = await healthResponse.json();
  if (health.ok !== true || health.protocol_version !== PROTOCOL_VERSION) {
    throw new Error(`Unexpected health response: ${JSON.stringify(health)}`);
  }

  const host = new DiagnosticWebSocket(endpoints.websocketUrl, origin);
  const client = new DiagnosticWebSocket(endpoints.websocketUrl, origin);
  try {
    await host.open();
    host.send({ type: TYPES.CREATE_ROOM });
    const created = await host.next(TYPES.ROOM_CREATED);
    await client.open();
    client.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
    const joined = await client.next(TYPES.ROOM_JOINED);
    await host.next(TYPES.PEER_JOINED);
    host.send({ type: TYPES.OFFER, target_peer_id: joined.peer_id, sdp: "phase11-diagnostic-offer" });
    const relay = await client.next(TYPES.OFFER);
    if (relay.sdp !== "phase11-diagnostic-offer") throw new Error("Offer relay verification failed.");
    client.send({ type: TYPES.ANSWER, target_peer_id: joined.host_peer_id, sdp: "phase11-diagnostic-answer" });
    const answerRelay = await host.next(TYPES.ANSWER);
    if (answerRelay.sdp !== "phase11-diagnostic-answer") throw new Error("Answer relay verification failed.");
    client.send({ type: TYPES.LEAVE_ROOM });
    await host.next(TYPES.PEER_LEFT);
    host.send({ type: TYPES.LEAVE_ROOM });
    await host.next(TYPES.ROOM_LEFT);
    const cleanupResponse = await fetch(endpoints.healthUrl, { signal: AbortSignal.timeout(8_000) });
    const cleanupHealth = await cleanupResponse.json();
    if (!cleanupResponse.ok || cleanupHealth.active_rooms !== 0) {
      throw new Error(`Room cleanup verification failed: ${JSON.stringify(cleanupHealth)}`);
    }
    console.log(JSON.stringify({
      ok: true,
      health: endpoints.healthUrl,
      websocket: endpoints.websocketUrl,
      protocol_version: health.protocol_version,
      create_room: true,
      join_room: true,
      offer_relay: true,
      answer_relay: true,
      cleanup: cleanupHealth.active_rooms === 0,
    }, null, 2));
  } finally {
    client.close();
    host.close();
  }
}

main().catch((error) => {
  console.error(`Production signaling check failed: ${error.message}`);
  process.exitCode = 1;
});
