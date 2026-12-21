// Simulates UART TX -> LED (on when line low) -> IR receiver envelope, and checks
// that the recovered mark/space timings and carrier match what each encoder intended.
// Run: node test/simulate.mjs
import { nec, samsung, rc5, sony, parsePronto, parseRaw, uartConfig, timingsToBytes } from '../js/ir.js';
import { readFileSync } from 'node:fs';

function lineBits(bytes, cfg) {
  const bits = [];
  for (const b of bytes) {
    bits.push(0); // start
    for (let i = 0; i < cfg.dataBits; i++) bits.push((b >> i) & 1);
    bits.push(1); // stop
  }
  return bits;
}

// Receiver model: LED pulses closer than `mult` bits belong to one burst;
// bursts shorter than minCycles carrier cycles are ignored (TSOP needs ~6-10).
function demod(bits, cfg, baud, minCycles = 6) {
  const on = [];
  bits.forEach((b, i) => { if (b === 0) on.push(i); });
  const groups = [];
  let g = null;
  for (const i of on) {
    if (g && i - g.last <= cfg.mult) { g.last = i; g.n++; }
    else { if (g) groups.push(g); g = { first: i, last: i, n: 1 }; }
  }
  if (g) groups.push(g);
  const bitUs = 1e6 / baud;
  const marks = groups.filter((x) => x.n >= minCycles);
  const timings = [];
  marks.forEach((m, k) => {
    timings.push((m.last + 1 - m.first) * bitUs);
    if (k < marks.length - 1) timings.push((marks[k + 1].first - m.last - 1) * bitUs);
  });
  // carrier check inside marks
  let periodsOk = true;
  for (const m of marks) {
    let prev = null;
    for (const i of on) if (i >= m.first && i <= m.last) {
      if (prev !== null && i - prev !== cfg.mult) periodsOk = false;
      prev = i;
    }
  }
  return { timings, periodsOk, stray: groups.length - marks.length };
}

function check(name, timings, carrier, dataBits, actualBaud) {
  const cfg = uartConfig(carrier, dataBits);
  const baud = actualBaud ?? cfg.baud;
  const bytes = timingsToBytes(timings, cfg, baud);
  const r = demod(lineBits(bytes, cfg), cfg, baud);
  const want = timings.slice(0, -1); // trailing space is just idle
  const byteUs = (cfg.bitsPerByte * 1e6) / baud;
  let worst = 0;
  const lenOk = r.timings.length === want.length;
  if (lenOk) for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(r.timings[i] - want[i]));
  const ok = lenOk && r.periodsOk && worst <= byteUs * 1.6;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(28)} ${dataBits}N1 ${(baud / cfg.mult / 1000).toFixed(2)} kHz  ` +
    `edges ${r.timings.length}/${want.length}  worst err ${worst.toFixed(0)} us  bytes ${bytes.length}  stray ${r.stray}`);
  return ok;
}

const pronto = readFileSync(new URL('../raw.html', import.meta.url), 'utf8').match(/pronto: '([^']+)'/)[1];
const p = parsePronto(pronto);

const cases = [
  ['NEC 0x04/0x08 +1 repeat', nec(0x04, 0x08, { repeats: 1 }), 38000],
  ['NEC ext 0xBF40/0x12', nec(0xbf40, 0x12), 38000],
  ['Samsung 7/2', samsung(7, 2, { repeats: 1 }), 38000],
  ['RC5 0/12 toggle0', rc5(0, 12), 36000],
  ['RC5 0/16 toggle1', rc5(0, 16, { toggle: 1 }), 36000],
  ['RC5X 0/70', rc5(0, 70), 36000],
  ['Sony12 1/21', sony(1, 21), 40000],
  ['Pronto sample', p.timings, p.carrierHz],
  ['Raw signed', parseRaw('+9000 -4500 +560 -560 +560 -1690 +560 -40000'), 38000],
];

let all = true;
for (const [name, t, hz] of cases)
  for (const bits of [7, 8]) all = check(name, t, hz, bits) && all;

// FTDI actual-baud rounding (FT232R: 3 MHz base, 1/8 steps)
const ftdi = (baud) => 24e6 / Math.round(24e6 / baud);
for (const hz of [36000, 38000, 40000])
  for (const bits of [7, 8]) all = check(`FTDI rounding ${hz}`, nec(1, 2), hz, bits, ftdi(uartConfig(hz, bits).baud)) && all;

// RC5 structural check: decode Manchester back to bits
function rc5decode(t) {
  const H = 889, levels = [];
  t.forEach((us, i) => { for (let k = 0; k < Math.round(us / H); k++) levels.push(i % 2 === 0 ? 1 : 0); });
  levels.unshift(0); // implicit leading half-bit space of first '1'
  levels.push(0);    // trailing half-bit space merges into the inter-frame gap
  const bits = [];
  for (let i = 0; i + 1 < levels.length && bits.length < 14; i += 2) bits.push(levels[i] === 0 && levels[i + 1] === 1 ? 1 : 0);
  return bits.join('');
}
const full = rc5(0, 12, { toggle: 1 });
const r = rc5decode(full.slice(0, full.findIndex((v, i) => i % 2 === 1 && v > 2000)));
const exp = '11' + '1' + '00000' + '001100';
console.log(`${r === exp ? 'PASS' : 'FAIL'}  RC5 bit pattern ${r} (expected ${exp})`);
all = all && r === exp;

console.log(all ? '\nALL PASS' : '\nSOME FAILED');
process.exit(all ? 0 : 1);
