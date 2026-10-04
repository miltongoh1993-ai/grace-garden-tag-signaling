export const PROTOCOL_VERSION = 6;
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([2, 3, 4, 5, 6]);
export const MAX_ROOM_PEERS = 4;
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const ROOM_CODE_LENGTH = 4;
export const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const TYPES = Object.freeze({
  CREATE_ROOM: "create_room",
  ROOM_CREATED: "room_created",
  JOIN_ROOM: "join_room",
  ROOM_JOINED: "room_joined",
  LEAVE_ROOM: "leave_room",
  ROOM_LEFT: "room_left",
  PEER_JOINED: "peer_joined",
  PEER_LEFT: "peer_left",
  HOST_LEFT: "host_left",
  OFFER: "offer",
  ANSWER: "answer",
  ICE_CANDIDATE: "ice_candidate",
  SET_ROOM_STATE: "set_room_state",
  ROOM_STATE: "room_state",
  ERROR: "error",
});

export const CLIENT_MESSAGE_TYPES = new Set([
  TYPES.CREATE_ROOM,
  TYPES.JOIN_ROOM,
  TYPES.LEAVE_ROOM,
  TYPES.OFFER,
  TYPES.ANSWER,
  TYPES.ICE_CANDIDATE,
  TYPES.SET_ROOM_STATE,
]);

export const ROOM_STATES = Object.freeze({
  LOBBY: "lobby",
  MATCH: "match",
  RESULTS: "results",
});

export function normalizeRoomCode(value) {
  return String(value ?? "")
    .trim()
    .toUpperCase()
    .split("")
    .filter((character) => ROOM_ALPHABET.includes(character))
    .join("")
    .slice(0, 6);
}

export function isValidRoomCode(value) {
  const normalized = normalizeRoomCode(value);
  return normalized.length >= 4 && normalized.length <= 6 && normalized === String(value ?? "").trim().toUpperCase();
}

export function validateClientMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return "INVALID_MESSAGE";
  }
  if (!CLIENT_MESSAGE_TYPES.has(message.type)) {
    return "INVALID_MESSAGE_TYPE";
  }
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(message.protocol_version)) {
    return "PROTOCOL_MISMATCH";
  }
  return "";
}

export function errorMessage(code, message, protocolVersion = PROTOCOL_VERSION) {
  return { type: TYPES.ERROR, code, message, protocol_version: protocolVersion };
}
