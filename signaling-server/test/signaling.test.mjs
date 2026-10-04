import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { PROTOCOL_VERSION, ROOM_ALPHABET, SUPPORTED_PROTOCOL_VERSIONS, TYPES } from "../protocol.mjs";
import { RoomStore } from "../room-store.mjs";
import {
  SERVICE_NAME,
  SERVICE_VERSION,
  WEBSOCKET_PATH,
  createSignalingServer,
  readRuntimeOptions,
} from "../server.mjs";

function attachQueue(socket, protocolVersion = PROTOCOL_VERSION) {
  const queue = [];
  const waiters = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      clearTimeout(waiter.timeout);
      waiter.resolve(message);
    } else {
      queue.push(message);
    }
  });
  return {
    socket,
    send(message) {
      socket.send(JSON.stringify({ protocol_version: protocolVersion, ...message }));
    },
    next(type, predicate = () => true, timeoutMs = 2000) {
      const queueIndex = queue.findIndex((message) => message.type === type && predicate(message));
      if (queueIndex >= 0) return Promise.resolve(queue.splice(queueIndex, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate: (message) => message.type === type && predicate(message),
          resolve,
          timeout: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`Timed out waiting for ${type}`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
  };
}

async function connectClient(url, protocolVersion = PROTOCOL_VERSION) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  return attachQueue(socket, protocolVersion);
}

async function withServer(callback, options = {}) {
  const signaling = createSignalingServer({ logger: null, heartbeatIntervalMs: 0, ...options });
  const address = await signaling.start(0, "127.0.0.1");
  const clients = [];
  try {
    const url = `ws://127.0.0.1:${address.port}${WEBSOCKET_PATH}`;
    const createClient = async (protocolVersion = PROTOCOL_VERSION) => {
      const client = await connectClient(url, protocolVersion);
      clients.push(client);
      return client;
    };
    await callback({ signaling, createClient, address, url });
  } finally {
    for (const client of clients) client.socket.close();
    await signaling.stop();
  }
}

function attemptUpgrade(port, path, origin) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13",
        Origin: origin,
      },
    });
    request.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.once("response", (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once("error", reject);
    request.end();
  });
}

async function createRoom(createClient, protocolVersion = PROTOCOL_VERSION) {
  const host = await createClient(protocolVersion);
  host.send({ type: TYPES.CREATE_ROOM });
  const created = await host.next(TYPES.ROOM_CREATED);
  return { host, created };
}

async function joinRoom(createClient, roomCode, protocolVersion = PROTOCOL_VERSION) {
  const client = await createClient(protocolVersion);
  client.send({ type: TYPES.JOIN_ROOM, room_code: roomCode });
  return { client, joined: await client.next(TYPES.ROOM_JOINED) };
}

test("creates a four-character human-readable room code", async () => {
  await withServer(async ({ createClient }) => {
    const { created } = await createRoom(createClient);
    assert.equal(created.room_code.length, 4);
    assert.ok([...created.room_code].every((character) => ROOM_ALPHABET.includes(character)));
  });
});

test("keeps active room codes unique", async () => {
  await withServer(async ({ createClient }) => {
    const first = await createRoom(createClient);
    const second = await createRoom(createClient);
    assert.notEqual(first.created.room_code, second.created.room_code);
  });
});

test("joins a valid room and notifies the host", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient);
    const { joined } = await joinRoom(createClient, created.room_code.toLowerCase());
    const notice = await host.next(TYPES.PEER_JOINED);
    assert.equal(joined.host_peer_id, created.peer_id);
    assert.equal(notice.peer_id, joined.peer_id);
  });
});

test("rejects a missing room", async () => {
  await withServer(async ({ createClient }) => {
    const client = await createClient();
    client.send({ type: TYPES.JOIN_ROOM, room_code: "ZZZZ" });
    const error = await client.next(TYPES.ERROR);
    assert.equal(error.code, "ROOM_NOT_FOUND");
  });
});

test("rejects a fifth human from a full room", async () => {
  await withServer(async ({ createClient }) => {
    const { created } = await createRoom(createClient);
    await joinRoom(createClient, created.room_code);
    await joinRoom(createClient, created.room_code);
    await joinRoom(createClient, created.room_code);
    const extra = await createClient();
    extra.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
    const error = await extra.next(TYPES.ERROR);
    assert.equal(error.code, "ROOM_FULL");
  });
});

test("relays SDP offers only to a room peer", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient);
    const { client, joined } = await joinRoom(createClient, created.room_code);
    host.send({ type: TYPES.OFFER, target_peer_id: joined.peer_id, sdp: "offer-sdp" });
    const relay = await client.next(TYPES.OFFER);
    assert.equal(relay.sdp, "offer-sdp");
    assert.equal(relay.from_peer_id, created.peer_id);
  });
});

test("relays SDP answers to the host", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient);
    const { client } = await joinRoom(createClient, created.room_code);
    client.send({ type: TYPES.ANSWER, target_peer_id: created.peer_id, sdp: "answer-sdp" });
    const relay = await host.next(TYPES.ANSWER);
    assert.equal(relay.sdp, "answer-sdp");
  });
});

test("relays ICE candidates", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient);
    const { client, joined } = await joinRoom(createClient, created.room_code);
    host.send({
      type: TYPES.ICE_CANDIDATE,
      target_peer_id: joined.peer_id,
      media: "0",
      index: 0,
      candidate: "candidate:example",
    });
    const relay = await client.next(TYPES.ICE_CANDIDATE);
    assert.equal(relay.candidate, "candidate:example");
  });
});

test("notifies the host when a client leaves and frees the slot", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient);
    const { client, joined } = await joinRoom(createClient, created.room_code);
    client.send({ type: TYPES.LEAVE_ROOM });
    const notice = await host.next(TYPES.PEER_LEFT);
    assert.equal(notice.peer_id, joined.peer_id);
  });
});

test("host leave destroys the room and returns clients cleanly", async () => {
  await withServer(async ({ signaling, createClient }) => {
    const { host, created } = await createRoom(createClient);
    const { client } = await joinRoom(createClient, created.room_code);
    host.send({ type: TYPES.LEAVE_ROOM });
    await client.next(TYPES.HOST_LEFT);
    assert.equal(signaling.rooms.get(created.room_code), undefined);
  });
});

test("rejects invalid message types", async () => {
  await withServer(async ({ createClient }) => {
    const client = await createClient();
    client.send({ type: "execute_arbitrary_code" });
    const error = await client.next(TYPES.ERROR);
    assert.equal(error.code, "INVALID_MESSAGE_TYPE");
  });
});

test("rejects incompatible protocol versions", async () => {
  await withServer(async ({ createClient }) => {
    const client = await createClient();
    client.socket.send(JSON.stringify({ type: TYPES.CREATE_ROOM, protocol_version: 999 }));
    const error = await client.next(TYPES.ERROR);
    assert.equal(error.code, "PROTOCOL_MISMATCH");
  });
});

test("uses protocol v6 for the current field-based client", async () => {
	assert.equal(PROTOCOL_VERSION, 6);
	await withServer(async ({ createClient }) => {
		const { created } = await createRoom(createClient);
		assert.equal(created.protocol_version, 6);
	});
});

test("keeps existing protocol v5 rooms isolated from field-based v6 clients", async () => {
	await withServer(async ({ createClient }) => {
		const { host, created } = await createRoom(createClient, 5);
		const { joined } = await joinRoom(createClient, created.room_code, 5);
		assert.equal(joined.protocol_version, 5);
		assert.equal((await host.next(TYPES.PEER_JOINED)).protocol_version, 5);
		const v6Client = await createClient(6);
		v6Client.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
		assert.equal((await v6Client.next(TYPES.ERROR)).code, "PROTOCOL_MISMATCH");
	});
});

test("keeps existing protocol v4 rooms available and isolated during rollout", async () => {
	await withServer(async ({ createClient }) => {
		const { host, created } = await createRoom(createClient, 4);
		assert.equal(created.protocol_version, 4);
		const { joined } = await joinRoom(createClient, created.room_code, 4);
		assert.equal(joined.protocol_version, 4);
		assert.equal((await host.next(TYPES.PEER_JOINED)).protocol_version, 4);
		const v5Client = await createClient(5);
		v5Client.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
		assert.equal((await v5Client.next(TYPES.ERROR)).code, "PROTOCOL_MISMATCH");
	});
});

test("keeps protocol v3 rooms available during the transition", async () => {
	await withServer(async ({ createClient }) => {
		const { host, created } = await createRoom(createClient, 3);
		assert.equal(created.protocol_version, 3);
		const { joined } = await joinRoom(createClient, created.room_code, 3);
		assert.equal(joined.protocol_version, 3);
		assert.equal((await host.next(TYPES.PEER_JOINED)).protocol_version, 3);
	});
});

test("keeps protocol v2 rooms available during the transition", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient, 2);
    assert.equal(created.protocol_version, 2);
    const { joined } = await joinRoom(createClient, created.room_code, 2);
    assert.equal(joined.protocol_version, 2);
    assert.equal((await host.next(TYPES.PEER_JOINED)).protocol_version, 2);
  });
});

test("never mixes protocol versions in one room", async () => {
  await withServer(async ({ createClient }) => {
    const { created } = await createRoom(createClient, 2);
    const v3Client = await createClient(3);
    v3Client.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
    assert.equal((await v3Client.next(TYPES.ERROR)).code, "PROTOCOL_MISMATCH");
  });
});

test("rejects a protocol v1 client cleanly", async () => {
  await withServer(async ({ createClient }) => {
    const client = await createClient();
    client.socket.send(JSON.stringify({ type: TYPES.CREATE_ROOM, protocol_version: 1 }));
    assert.equal((await client.next(TYPES.ERROR)).code, "PROTOCOL_MISMATCH");
  });
});

test("match-started room rejects late join and returning to lobby permits it", async () => {
  await withServer(async ({ createClient }) => {
    const { host, created } = await createRoom(createClient);
    host.send({ type: TYPES.SET_ROOM_STATE, room_state: "match" });
    await host.next(TYPES.ROOM_STATE);
    const late = await createClient();
    late.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
    assert.equal((await late.next(TYPES.ERROR)).code, "MATCH_IN_PROGRESS");
    host.send({ type: TYPES.SET_ROOM_STATE, room_state: "lobby" });
    await host.next(TYPES.ROOM_STATE);
    late.send({ type: TYPES.JOIN_ROOM, room_code: created.room_code });
    assert.equal((await late.next(TYPES.ROOM_JOINED)).room_code, created.room_code);
  });
});

test("does not accept gameplay payloads on signaling", async () => {
  await withServer(async ({ createClient }) => {
    const client = await createClient();
    client.send({ type: "tag_event", old_it_slot: 0, new_it_slot: 1 });
    assert.equal((await client.next(TYPES.ERROR)).code, "INVALID_MESSAGE_TYPE");
  });
});

test("health endpoint reports safe production diagnostics", async () => {
  await withServer(async ({ address }) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const health = await response.json();
    assert.equal(response.status, 200);
    assert.equal(health.ok, true);
    assert.equal(health.service, SERVICE_NAME);
    assert.equal(health.protocol_version, PROTOCOL_VERSION);
    assert.deepEqual(health.supported_protocol_versions, SUPPORTED_PROTOCOL_VERSIONS);
    assert.equal(health.service_version, SERVICE_VERSION);
    assert.equal(health.active_rooms, 0);
    assert.equal(health.connected_peers, 0);
    assert.equal(JSON.stringify(health).includes("room_code"), false);
  });
});

test("version endpoint exposes only service and protocol versions", async () => {
  await withServer(async ({ address }) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/version`);
    const version = await response.json();
    assert.deepEqual(version, {
      service: SERVICE_NAME,
      protocol_version: PROTOCOL_VERSION,
      supported_protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
      service_version: SERVICE_VERSION,
    });
  });
});

test("provider-assigned runtime port and host are honored", () => {
  const runtime = readRuntimeOptions({
    PORT: "4321",
    HOST: "0.0.0.0",
    NODE_ENV: "production",
    ALLOWED_ORIGINS: "https://grace-garden-tag.netlify.app",
  });
  assert.equal(runtime.port, 4321);
  assert.equal(runtime.host, "0.0.0.0");
  assert.deepEqual(runtime.allowedOrigins, ["https://grace-garden-tag.netlify.app"]);
});

test("WebSocket upgrades are centralized on /ws", async () => {
  await withServer(async ({ address }) => {
    assert.equal(await attemptUpgrade(address.port, "/not-websocket", "http://127.0.0.1:8765"), 404);
    assert.equal(await attemptUpgrade(address.port, WEBSOCKET_PATH, "http://127.0.0.1:8765"), 101);
  });
});

test("origin allowlist accepts an explicitly configured production origin", async () => {
  await withServer(async ({ address }) => {
    assert.equal(await attemptUpgrade(address.port, WEBSOCKET_PATH, "https://grace-garden-tag.netlify.app"), 101);
  }, { allowedOrigins: ["https://grace-garden-tag.netlify.app"] });
});

test("origin allowlist rejects an unapproved Web origin", async () => {
  await withServer(async ({ address }) => {
    assert.equal(await attemptUpgrade(address.port, WEBSOCKET_PATH, "https://malicious.example"), 403);
  }, { allowedOrigins: ["https://grace-garden-tag.netlify.app"] });
});

test("stale cleanup removes an abandoned room", () => {
  let currentTime = 1_000;
  const rooms = new RoomStore({ now: () => currentTime });
  const room = rooms.create("HOST");
  currentTime = 5_000;
  const removed = rooms.cleanupAbandoned(new Set(), 2_000, currentTime);
  assert.equal(removed.length, 1);
  assert.equal(rooms.get(room.roomCode), undefined);
});

test("stale cleanup never expires a room whose host is connected", () => {
  let currentTime = 1_000;
  const rooms = new RoomStore({ now: () => currentTime });
  const room = rooms.create("HOST");
  currentTime = 5_000_000;
  assert.equal(rooms.cleanupAbandoned(new Set(["HOST"]), 2_000, currentTime).length, 0);
  assert.ok(rooms.get(room.roomCode));
});

test("graceful stop closes peers, rooms, and the HTTP listener", async () => {
  await withServer(async ({ signaling, createClient }) => {
    const { created } = await createRoom(createClient);
    assert.ok(signaling.rooms.get(created.room_code));
    await signaling.stop();
    assert.equal(signaling.clients.size, 0);
    assert.equal(signaling.rooms.rooms.size, 0);
    assert.equal(signaling.server.listening, false);
  });
});
