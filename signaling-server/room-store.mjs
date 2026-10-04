import { randomBytes } from "node:crypto";
import { MAX_ROOM_PEERS, PROTOCOL_VERSION, ROOM_ALPHABET, ROOM_CODE_LENGTH } from "./protocol.mjs";

export class RoomStore {
  constructor({ now = () => Date.now() } = {}) {
    this.rooms = new Map();
    this.now = now;
  }

  create(hostPeerId, protocolVersion = PROTOCOL_VERSION) {
    let roomCode = "";
    for (let attempt = 0; attempt < 128; attempt += 1) {
      roomCode = this.#generateCode();
      if (!this.rooms.has(roomCode)) break;
    }
    if (!roomCode || this.rooms.has(roomCode)) throw new Error("Could not allocate a unique room code");
    const room = {
      roomCode,
      hostPeerId,
      peerIds: [hostPeerId],
      state: "lobby",
      lastActivityAt: this.now(),
      protocolVersion,
    };
    this.rooms.set(roomCode, room);
    return room;
  }

  get(roomCode) {
    return this.rooms.get(roomCode);
  }

  join(roomCode, peerId, protocolVersion = PROTOCOL_VERSION) {
    const room = this.rooms.get(roomCode);
    if (!room) return { ok: false, code: "ROOM_NOT_FOUND" };
    if (room.protocolVersion !== protocolVersion) return { ok: false, code: "PROTOCOL_MISMATCH" };
    if (room.state !== "lobby") return { ok: false, code: "MATCH_IN_PROGRESS" };
    if (room.peerIds.length >= MAX_ROOM_PEERS) return { ok: false, code: "ROOM_FULL" };
    if (!room.peerIds.includes(peerId)) room.peerIds.push(peerId);
    room.lastActivityAt = this.now();
    return { ok: true, room };
  }

  leave(roomCode, peerId) {
    const room = this.rooms.get(roomCode);
    if (!room) return { hostLeft: false, remainingPeerIds: [] };
    const hostLeft = room.hostPeerId === peerId;
    const remainingPeerIds = room.peerIds.filter((candidate) => candidate !== peerId);
    if (hostLeft || remainingPeerIds.length === 0) {
      this.rooms.delete(roomCode);
    } else {
      room.peerIds = remainingPeerIds;
      room.lastActivityAt = this.now();
    }
    return { hostLeft, remainingPeerIds };
  }

  peersShareRoom(firstPeerId, secondPeerId, roomCode) {
    const room = this.rooms.get(roomCode);
    return Boolean(room && room.peerIds.includes(firstPeerId) && room.peerIds.includes(secondPeerId));
  }

  setState(roomCode, hostPeerId, state) {
    const room = this.rooms.get(roomCode);
    if (!room) return { ok: false, code: "ROOM_NOT_FOUND" };
    if (room.hostPeerId !== hostPeerId) return { ok: false, code: "HOST_ONLY" };
    if (!["lobby", "match", "results"].includes(state)) return { ok: false, code: "INVALID_ROOM_STATE" };
    room.state = state;
    room.lastActivityAt = this.now();
    return { ok: true, room };
  }

  touch(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room) room.lastActivityAt = this.now();
  }

  cleanupAbandoned(activePeerIds, staleAfterMs, now = this.now()) {
    const removed = [];
    for (const [roomCode, room] of this.rooms) {
      const hostIsConnected = activePeerIds.has(room.hostPeerId);
      if (!hostIsConnected && now - room.lastActivityAt >= staleAfterMs) {
        this.rooms.delete(roomCode);
        removed.push({ roomCode, remainingPeerIds: [...room.peerIds] });
      }
    }
    return removed;
  }

  #generateCode() {
    const bytes = randomBytes(ROOM_CODE_LENGTH);
    let code = "";
    for (const byte of bytes) code += ROOM_ALPHABET[byte % ROOM_ALPHABET.length];
    return code;
  }
}
