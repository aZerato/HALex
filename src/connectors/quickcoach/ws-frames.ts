/**
 * Codec minimal de trames WebSocket (RFC 6455) — le transport du DDP
 * QuickCoach est le **WebSocket SockJS** de l'app réelle
 * (`wss://app.quickcoach.fit/sockjs/104/<sid>/websocket` — le segment
 * `104` ne sert PAS le transport `xhr` : refusé `404` en direct).
 *
 * Le codec est partagé par le **client** (`ddp.ts` — trames sortantes
 * MASQUÉES, trames entrantes démasquées) et le **serveur émulé**
 * (tests : trames entrantes masquées du client, trames sortantes
 * non-masquées) : une seule source de vérité pour l'encodage.
 *
 * Pas de fragmentation ni de `permessage-deflate` (l'app ne négocie ni
 * l'un ni l'autre) : chaque trame text est une trame complète, FIN=1.
 */

export const OPCODE_TEXT = 0x1;
export const OPCODE_CLOSE = 0x8;
export const OPCODE_PING = 0x9;
export const OPCODE_PONG = 0xa;

/** Trame WebSocket décodée (opcode + payload brut). */
export interface DecodedFrame {
  /** Bit FIN de la trame (toujours 1 côté QuickCoach). */
  fin: boolean;
  /** Opcode : 1 text, 8 close, 9 ping, 12 pong. */
  opcode: number;
  /** Le payload (démasqué si la trame était masquée). */
  data: Buffer;
}

/**
 * Encode UNE trame : `masked` = le bit MASK + 4 octets de clé (imposé par
 * le RFC sur les trames CLIENT→serveur ; le serveur n'en met PAS).
 */
export function encodeFrame(opcode: number, data: Buffer, masked: boolean): Buffer {
  const b0 = 0x80 | opcode; // FIN + opcode
  const len = data.length;
  // Le bit MASK (0x80) est porté par l'octet de LONGUEUR : `b1 & 0x80` est
  // le signal de décodage d'une trame masquée (les 4 octets de clé suivent
  // immédiatement le header). Les longueurs étendues (126/127) sont en
  // **big-endian** (l'ordre réseau du RFC 6455).
  let head: Buffer;
  if (len < 126) {
    head = Buffer.from([b0, masked ? 0x80 | len : len]);
  } else if (len < 0x10000) {
    head = Buffer.from([b0, masked ? 0x80 | 126 : 126, (len >> 8) & 0xff, len & 0xff]);
  } else {
    head = Buffer.alloc(10);
    head[0] = b0;
    head[1] = masked ? 0x80 | 127 : 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([head, data]);
  const maskKey = randomMaskKey();
  const payload = Buffer.alloc(len);
  for (let i = 0; i < len; i++) payload[i] = data[i]! ^ maskKey[i % 4]!;
  return Buffer.concat([head, maskKey, payload]);
}

/**
 * Décode les trames **complètes** d'un tampon d'octets : renvoie les trames
 * + le **reste** (le fragment partiel à concaténer au prochain chunk).
 * Défensif : une trame incohérente (longueur impossible) renvoie le vide
 * avec le tampon tel quel (le socket sera fermé par le `close` suivant).
 */
export function decodeFrames(buf: Buffer): { frames: DecodedFrame[]; rest: Buffer } {
  const frames: DecodedFrame[] = [];
  let off = 0;
  for (;;) {
    if (buf.length - off < 2) break;
    const b0 = buf[off]!;
    const b1 = buf[off + 1]!;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      const big = buf.readBigUInt64BE(p);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) break; // trame anormale : on arrête
      len = Number(big);
      p += 8;
    }
    const maskKey = masked ? buf.subarray(p, p + 4) : null;
    if (maskKey) p += 4;
    if (buf.length - p < len) break; // trame incomplète : attendre la suite
    const data = Buffer.from(buf.subarray(p, p + len)); // copie (le `rest` bouge)
    if (maskKey) for (let i = 0; i < data.length; i++) data[i]! ^= maskKey[i % 4]!;
    frames.push({ fin, opcode, data });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

/** Clé de masque aléatoire (4 octets) — trames client→serveur. */
function randomMaskKey(): Buffer {
  return Buffer.from([
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
  ]);
}
