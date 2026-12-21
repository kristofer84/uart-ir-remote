// IR protocol encoders + "UART as carrier generator" byte encoder.
//
// Wiring assumed: VCC -> resistor -> IR LED anode, LED cathode -> TXD.
// The LED is ON while TXD is LOW (start bit and 0-bits).
//
// Two framings are supported:
//   7N1: baud = 3 x carrier. Byte 0x5B -> line 0 1 1 0 1 1 0 1 1  => perfect
//        period-3 square wave, 33 % duty. Space byte 0x7F -> only start bit low.
//   8N1: baud = 2 x carrier. Byte 0x55 -> line 0 1 0 1 0 1 0 1 0 1 => 50 % duty.
//        Space byte 0xFF -> only start bit low.
// The short start-bit pulse during "space" lands far outside the receiver's
// 36-40 kHz band-pass and is ignored by TSOP-style receivers.

export const FRAMINGS = {
  7: { dataBits: 7, bitsPerByte: 9, mult: 3, mark: 0x5b, space: 0x7f },
  8: { dataBits: 8, bitsPerByte: 10, mult: 2, mark: 0x55, space: 0xff },
};

export function uartConfig(carrierHz, dataBits = 7) {
  const f = FRAMINGS[dataBits];
  return { ...f, baud: Math.round(carrierHz * f.mult), carrierHz };
}

// timings: array of microseconds, alternating mark, space, mark, ...
// (first entry is a mark). Returns Uint8Array to write to the UART.
export function timingsToBytes(timings, cfg, actualBaud = cfg.baud) {
  const byteUs = (cfg.bitsPerByte * 1e6) / actualBaud;
  const out = [];
  let t = 0; // ideal elapsed time
  let n = 0; // bytes emitted so far
  timings.forEach((us, i) => {
    t += us;
    const target = Math.round(t / byteUs);
    const count = Math.max(0, target - n);
    const b = i % 2 === 0 ? cfg.mark : cfg.space;
    for (let k = 0; k < count; k++) out.push(b);
    n += count;
  });
  return new Uint8Array(out);
}

export const durationUs = (timings) => timings.reduce((a, b) => a + b, 0);

// Merge [{mark:bool, us}] into alternating timings starting with a mark.
function merge(segs) {
  const res = [];
  let level = null;
  for (const s of segs) {
    if (s.us <= 0) continue;
    if (res.length === 0 && !s.mark) continue; // leading idle is implicit
    if (s.mark === level) res[res.length - 1] += s.us;
    else { res.push(s.us); level = s.mark; }
  }
  return res;
}

const M = (us) => ({ mark: true, us });
const S = (us) => ({ mark: false, us });

function padTo(segs, periodUs) {
  const used = segs.reduce((a, s) => a + s.us, 0);
  segs.push(S(Math.max(periodUs - used, 5000)));
  return segs;
}

// ---------------------------------------------------------------- NEC
// addr <= 0xFF: classic NEC (addr, ~addr). addr > 0xFF: extended (16-bit addr).
export function nec(addr, cmd, { repeats = 0 } = {}) {
  const bytes = addr > 0xff
    ? [addr & 0xff, (addr >> 8) & 0xff, cmd & 0xff, ~cmd & 0xff]
    : [addr & 0xff, ~addr & 0xff, cmd & 0xff, ~cmd & 0xff];
  return pulseDistance(bytes, {
    hdrMark: 9000, hdrSpace: 4500, bitMark: 562, one: 1687, zero: 562,
    period: 108000, repeats,
    repeatFrame: [M(9000), S(2250), M(562)],
  });
}

// Samsung32: 4.5/4.5 ms header, address byte sent twice (not inverted).
export function samsung(addr, cmd, { repeats = 0 } = {}) {
  const bytes = [addr & 0xff, addr & 0xff, cmd & 0xff, ~cmd & 0xff];
  return pulseDistance(bytes, {
    hdrMark: 4500, hdrSpace: 4500, bitMark: 560, one: 1690, zero: 560,
    period: 108000, repeats, repeatFrame: null,
  });
}

function pulseDistance(bytes, p) {
  const frame = [M(p.hdrMark), S(p.hdrSpace)];
  for (const byte of bytes)
    for (let i = 0; i < 8; i++)
      frame.push(M(p.bitMark), S((byte >> i) & 1 ? p.one : p.zero));
  frame.push(M(p.bitMark));
  const segs = padTo([...frame], p.period);
  for (let r = 0; r < p.repeats; r++) {
    const rep = p.repeatFrame ? [...p.repeatFrame] : [...frame];
    segs.push(...padTo(rep, p.period));
  }
  return merge(segs);
}

// ---------------------------------------------------------------- RC5
// 14 bits Manchester, 889 us half-bit, MSB first. cmd 0-127 (RC5X for >= 64).
export function rc5(addr, cmd, { toggle = 0, repeats = 2 } = {}) {
  const bits = [1, (cmd >> 6) & 1 ? 0 : 1, toggle & 1];
  for (let i = 4; i >= 0; i--) bits.push((addr >> i) & 1);
  for (let i = 5; i >= 0; i--) bits.push((cmd >> i) & 1);
  const H = 889;
  const frame = [];
  for (const b of bits) frame.push(...(b ? [S(H), M(H)] : [M(H), S(H)]));
  const segs = [];
  for (let r = 0; r <= repeats; r++) segs.push(...padTo([...frame], 113778));
  return merge(segs);
}

// ---------------------------------------------------------------- Sony SIRC
// bits = 12, 15 or 20. 40 kHz carrier. Sent 3 times (45 ms period).
export function sony(addr, cmd, { bits = 12, repeats = 2 } = {}) {
  const addrBits = bits === 12 ? 5 : bits === 15 ? 8 : 13;
  const value = (cmd & 0x7f) | ((addr & ((1 << addrBits) - 1)) << 7);
  const frame = [M(2400), S(600)];
  for (let i = 0; i < bits; i++) frame.push(M((value >> i) & 1 ? 1200 : 600), S(600));
  const segs = [];
  for (let r = 0; r <= repeats; r++) segs.push(...padTo([...frame], 45000));
  return merge(segs);
}

// ---------------------------------------------------------------- Raw / Pronto
// Accepts "+9000 -4500 +560 ..." or plain alternating numbers.
export function parseRaw(text) {
  const nums = (text.match(/[+-]?\d+(\.\d+)?/g) || []).map(Number);
  if (!nums.length) throw new Error('No timings found');
  const signed = nums.some((n) => n < 0);
  if (signed) {
    const segs = nums.map((n) => (n >= 0 ? M(n) : S(-n)));
    return merge(segs);
  }
  return nums.map(Math.abs);
}

// Pronto hex (learned, 0000 type). Returns { timings, carrierHz }.
export function parsePronto(text) {
  const w = text.trim().split(/\s+/).map((h) => parseInt(h, 16));
  if (w.length < 4 || w.some(Number.isNaN)) throw new Error('Invalid Pronto hex');
  if (w[0] !== 0) throw new Error('Only learned Pronto codes (0000 ...) are supported');
  const unit = w[1] * 0.241246; // us per carrier cycle
  const carrierHz = Math.round(1e6 / unit);
  const once = w[2], rep = w[3];
  const data = w.slice(4);
  if (data.length < 2 * (once + rep)) throw new Error('Pronto code is truncated');
  const pick = (start, pairs) => data.slice(start, start + 2 * pairs).map((c) => c * unit);
  let timings = once ? pick(0, once) : [];
  if (rep) timings = timings.concat(pick(2 * once, rep));
  return { timings: timings.map(Math.round), carrierHz };
}

export const PROTOCOLS = {
  nec:     { label: 'NEC (38 kHz)',       carrier: 38000, encode: (a, c, o) => nec(a, c, o) },
  samsung: { label: 'Samsung32 (38 kHz)', carrier: 38000, encode: (a, c, o) => samsung(a, c, o) },
  rc5:     { label: 'RC5 Philips (36 kHz)', carrier: 36000, encode: (a, c, o) => rc5(a, c, o) },
  sony12:  { label: 'Sony SIRC-12 (40 kHz)', carrier: 40000, encode: (a, c, o) => sony(a, c, { ...o, bits: 12 }) },
  sony15:  { label: 'Sony SIRC-15 (40 kHz)', carrier: 40000, encode: (a, c, o) => sony(a, c, { ...o, bits: 15 }) },
};
