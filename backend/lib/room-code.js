'use strict';

// Unguessable 8-char room codes from an unambiguous alphabet (no 0/O/1/I/L), used by
// Chat Room (/chat-ws) and Screen Share (/share-ws). 31^8 ≈ 8.5e11 combinations — not
// enumerable, unlike a 6-digit File Drop code.
//
//   const code = roomCode(c => rooms.has(c));   // retries while `exists(code)` is true

const crypto = require('crypto');

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 8;

function roomCode(exists = () => false) {
  let code;
  do {
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  } while (exists(code));
  return code;
}

module.exports = { roomCode, ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH };
