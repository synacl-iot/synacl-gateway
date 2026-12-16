// Modbus RTU framing: the bytes on a serial line. Pure functions, no I/O.
//
//   request   unit · function · address (2) · count or value (2) · CRC16 (2, low byte first)
//   reply     FC01-04: unit · function · byte count · data · CRC
//             FC05/06: the request, echoed
//             refusal: unit · function|0x80 · exception code · CRC
//
// RTU has no transaction id: a reply is matched to its request only by unit, function and
// length. So the matcher below is strict about all three and about the CRC, and the bus
// (modbus-rtu.js) throws away whatever is in the receive buffer before every request.
// Only the six single-item functions exist here: there is no FC15/16 and no broadcast.

/** Functions this gateway sends: four reads, two single writes. */
export const RTU_READ_FUNCTIONS = Object.freeze([1, 2, 3, 4]);
/** Most registers (FC03/04) and bits (FC01/02) one request may ask for, per the Modbus specification. */
export const RTU_MAX_COUNT = Object.freeze({ 1: 2000, 2: 2000, 3: 125, 4: 125 });

/**
 * CRC-16/MODBUS (polynomial 0xA001 reflected, initial value 0xFFFF).
 * @param {Uint8Array} bytes
 * @param {number} [end]  Bytes to cover (default: all).
 * @returns {number}  0..65535; on the wire the LOW byte goes first.
 */
export function crc16(bytes, end = bytes.length) {
  let crc = 0xffff;
  for (let i = 0; i < end; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

/** Append the CRC to a frame body. */
function seal(body) {
  const out = Buffer.alloc(body.length + 2);
  Buffer.from(body).copy(out);
  out.writeUInt16LE(crc16(out, body.length), body.length);
  return out;
}

const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];

/**
 * A read request (FC01-04).
 * @param {number} unit  1..247
 * @param {1|2|3|4} fc
 * @param {number} address  0-based protocol address
 * @param {number} count  Bits (FC01/02) or registers (FC03/04)
 * @returns {Buffer}
 */
export function readRequest(unit, fc, address, count) {
  return seal([unit, fc, ...u16(address), ...u16(count)]);
}

/**
 * A single write request: FC05 (coil; `value` true/false) or FC06 (register; `value` a 16-bit word).
 * @param {number} unit
 * @param {5|6} fc
 * @param {number} address
 * @param {number|boolean} value
 * @returns {Buffer}
 */
export function writeRequest(unit, fc, address, value) {
  const word = fc === 5 ? (value ? 0xff00 : 0x0000) : Number(value) & 0xffff;
  return seal([unit, fc, ...u16(address), ...u16(word)]);
}

/**
 * How long the answer to `request` is, when the unit answers normally.
 * @param {Buffer} request
 * @returns {number} bytes, CRC included
 */
export function replyLength(request) {
  const fc = request[1];
  const n = request.readUInt16BE(4);
  if (fc === 1 || fc === 2) return 3 + Math.ceil(n / 8) + 2;
  if (fc === 3 || fc === 4) return 3 + 2 * n + 2;
  return 8; // FC05/06 echo the request
}

/**
 * Look for the answer to `request` in what has been received so far.
 *
 * The buffer is searched from every offset, because a line that is switching direction often
 * delivers a stray byte before the frame. A frame counts only when unit, function, the declared
 * length and the CRC all agree with the request.
 *
 * @param {Buffer} rx  Everything received since the request was sent.
 * @param {Buffer} request
 * @returns {{kind: 'reply', frame: Buffer, end: number}
 *   | {kind: 'exception', code: number, end: number}
 *   | {kind: 'pending', damaged: boolean}}
 *   `end` is the offset just past the frame. `damaged` means a frame-shaped run of bytes for this
 *   request was complete but failed its CRC.
 */
export function findReply(rx, request) {
  const unit = request[0];
  const fc = request[1];
  const want = replyLength(request);
  let damaged = false;
  for (let i = 0; i + 5 <= rx.length; i++) {
    if (rx[i] !== unit) continue;
    if (rx[i + 1] === (fc | 0x80)) {
      if (crc16(rx.subarray(i, i + 3)) === rx.readUInt16LE(i + 3)) return { kind: 'exception', code: rx[i + 2], end: i + 5 };
      continue;
    }
    if (rx[i + 1] !== fc) continue;
    // A read reply declares its own length; it must be the one the request implies.
    if (fc <= 4 && rx[i + 2] !== want - 5) continue;
    if (i + want > rx.length) continue;
    if (crc16(rx.subarray(i, i + want - 2)) === rx.readUInt16LE(i + want - 2)) {
      return { kind: 'reply', frame: Buffer.from(rx.subarray(i, i + want)), end: i + want };
    }
    damaged = true;
  }
  return { kind: 'pending', damaged };
}

/**
 * The registers of an FC03/04 reply.
 * @param {Buffer} frame
 * @returns {number[]}
 */
export function replyWords(frame) {
  const out = [];
  for (let i = 3; i + 1 < frame.length - 2; i += 2) out.push(frame.readUInt16BE(i));
  return out;
}

/**
 * The bits of an FC01/02 reply, lowest address first.
 * @param {Buffer} frame
 * @param {number} count
 * @returns {number[]}  0 or 1 each
 */
export function replyBits(frame, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push((frame[3 + (i >> 3)] >> (i & 7)) & 1);
  return out;
}

/**
 * The silence that ends an RTU frame: 3.5 character times (11 bits each), and a fixed 1.75 ms
 * above 19200 baud. Rounded up to whole milliseconds, never under 2.
 * @param {number} baudRate
 * @returns {number} ms
 */
export function frameGapMs(baudRate) {
  if (!(baudRate > 0)) return 5;
  return Math.max(2, Math.ceil(baudRate > 19200 ? 1.75 : (3.5 * 11 * 1000) / baudRate));
}
