import crypto from "crypto";

export const EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
export const EDGE_CHROMIUM_FULL_VERSION = "143.0.3650.75";
export const EDGE_CHROMIUM_MAJOR = "143";
export const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
export const EDGE_WSS_URL = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}`;

const WIN_EPOCH_SEC = 11644473600n;

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
];

const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
];

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_K = [...SHA256_K.slice(0, 14), SHA256_ADJUSTMENT, ...SHA256_K.slice(15)];
const SHA256_SIGMA0_ADJ = 0x059c0b80;
const SHA256_SIGMA1_ADJ = 0x000b92c0;

const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJ0 = 0xf2f90b1a;
const CS64_ADJ1 = 0x0b1a0000;

const u32 = (v) => v >>> 0;
const rotr = (v, n) => u32((v >>> n) | (v << (32 - n)));
const rol16 = (v) => u32((v << 16) | (v >>> 16));
const sigma0 = (v) => u32(rotr(v, 7) ^ rotr(v, 18) ^ (v >>> 3));
const sigma1 = (v) => u32(rotr(v, 17) ^ rotr(v, 19) ^ (v >>> 10));
const Sigma0 = (v) => u32(rotr(v, 2) ^ rotr(v, 13) ^ rotr(v, 22));
const Sigma1 = (v) => u32(rotr(v, 6) ^ rotr(v, 11) ^ rotr(v, 25));

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const K = firstRound === 14 ? SHA256_BLOCK_K : SHA256_K;
  for (let i = firstRound; i < 64; i++) {
    const ch = u32((e & f) ^ (~e & g));
    const maj = u32((a & b) ^ (a & c) ^ (b & c));
    const t1 = u32(h + Sigma1(e) + ch + K[i] + words[i]);
    const t2 = u32(Sigma0(a) + maj);
    h = g;
    g = f;
    f = e;
    e = u32(d + t1);
    d = c;
    c = b;
    b = a;
    a = u32(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}

function expandSchedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    words[i] = u32(sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]);
  }
}

function sha256Init(data7) {
  const words = new Array(64).fill(0);
  words[14] = u32((data7[0] << 16) | (data7[1] << 8) | data7[2]);
  words[15] = data7.readUInt32BE(3);
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      val = u32(val + (i === 16 ? u32(sigma1(words[i - 2]) ^ SHA256_SIGMA1_ADJ) : sigma1(words[i - 2])));
    }
    if (i - 7 >= 14) val = u32(val + words[i - 7]);
    if (i - 15 >= 14) {
      val = u32(val + (i === 29 ? u32(sigma0(words[i - 15]) ^ SHA256_SIGMA0_ADJ) : sigma0(words[i - 15])));
    }
    words[i] = u32(val);
  }
  words[30] = u32(
    sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_K[14]
  );
  expandSchedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => u32(x + working[idx]));
}

function sha256Digest(data) {
  const totalLen = 57 + data.length;
  const zeroPadLen = (55 - (totalLen % 64) + 64) % 64;
  const rest = data.subarray(7);
  const padded = Buffer.alloc(rest.length + 1 + zeroPadLen + 8);
  rest.copy(padded, 0);
  padded[rest.length] = 0x80;
  padded.writeBigUInt64BE(BigInt(totalLen) * 8n, padded.length - 8);

  let state = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array(64).fill(0);
    for (let i = 0; i < 16; i++) {
      words[i] = padded.readUInt32BE(offset + i * 4);
    }
    expandSchedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((x, idx) => u32(x + working[idx]));
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function wordsLe4Even(buf) {
  const padLen = (4 - (buf.length % 4)) % 4;
  const padded = padLen > 0 ? Buffer.concat([buf, Buffer.alloc(padLen)]) : buf;
  const words = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i));
  }
  if (words.length % 2 === 1) words.push(0);
  return words;
}

function cs64Digest(data, digest) {
  const keyA = u32(digest.readUInt32LE(0) | 1);
  const keyB = u32(digest.readUInt32LE(4) | 1);
  const factors = [u32(Math.imul(keyA, CS64_FACTOR)), u32(Math.imul(keyB, CS64_FACTOR))];
  const terms = CS64_COEFFICIENTS.map(([coeff], idx) => u32(Math.imul(coeff, factors[idx % 2])));
  const offsets = CS64_COEFFICIENTS.map(([, off]) => u32(off));

  const words = wordsLe4Even(Buffer.concat([Buffer.from([0]), data]));
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let term = u32(Math.imul(w, i % 2 === 0 ? keyA : keyB));
    let off = u32(Math.imul(rol16(w), i % 2 === 0 ? 0xef0569fb : 0xc31713db));
    if (i === 0) {
      term = u32(term + Math.imul(CS64_ADJ0, factors[0]));
      off = u32(off + CS64_ADJ1);
    }
    terms.push(term);
    offsets.push(off);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;

  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let t = rol16(u32(offsets[i] + x));
    let q = u32(Math.imul(t, 0x76f50f34));
    swapAcc = u32(swapAcc + u32(Math.imul(rol16(q), 0xc3efea97) + q));

    t = rol16(u32(offsets[i + 1] + y));
    q = u32(Math.imul(t, 0x1881ce3c));
    swapLast = u32(Math.imul(rol16(q), 0x35bd1ec9) + q);
    swapAcc = u32(swapAcc + swapLast);

    state = u32(Math.imul(state, keyA) + x);
    state = u32(Math.imul(rol16(state), 0xcf98b111));
    state = u32(Math.imul(rol16(state), 0x87085b9f));
    state = u32(Math.imul(rol16(state), 0x12ceb96d));
    state = u32(Math.imul(rol16(state), 0x257e1d83));
    acc = u32(acc + state);

    t = u32(Math.imul(state, keyB) + y);
    t = u32(Math.imul(rol16(t), 0xa27416f5));
    t = u32(Math.imul(rol16(t), 0xd38396ff));
    state = u32(Math.imul(rol16(u32(Math.imul(rol16(t), 0x7c932b89))), 0xbfa49f69));
    acc = u32(acc + state);
  }

  const out = Buffer.alloc(8);
  out.writeUInt32LE(u32(swapLast ^ state), 0);
  out.writeUInt32LE(u32(swapAcc ^ acc), 4);
  return out;
}

export function generateSecMsGecV2(clockSkewSec = 0) {
  let ticks = BigInt(Math.floor(Date.now() / 1000) + Math.round(clockSkewSec)) + WIN_EPOCH_SEC;
  ticks -= ticks % 300n;
  ticks *= 10000000n;
  const data = Buffer.from(`${ticks.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = sha256Digest(data);
  const cs64 = cs64Digest(data, digest);
  return `${cs64.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}

export function generateMuid() {
  return crypto.randomBytes(16).toString("hex").toUpperCase();
}
