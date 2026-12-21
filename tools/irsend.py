#!/usr/bin/env python3
"""IR remote over a USB-UART adapter (laptop / CLI variant).

Wiring: VCC -> 330-470 ohm -> IR LED anode, LED cathode -> TXD.
The LED is lit while TXD is low; the UART itself generates the carrier.

Examples:
  python irsend.py -p /dev/ttyUSB0 rc5 0 16           # RC5 TV volume up
  python irsend.py -p COM5 nec 0x04 0x08              # NEC addr 4 cmd 8
  python irsend.py -p /dev/ttyUSB0 scan rc5 0-31 12   # find RC5 address (power)
  python irsend.py -p /dev/ttyUSB0 pronto "0000 006D ..."
  python irsend.py -p /dev/ttyUSB0 test               # 2 s carrier, check with phone camera

Requires: pip install pyserial
"""
import argparse
import math
import re
import sys
import time

FRAMINGS = {
    7: dict(bits=7, bits_per_byte=9, mult=3, mark=0x5B, space=0x7F),
    8: dict(bits=8, bits_per_byte=10, mult=2, mark=0x55, space=0xFF),
}


def timings_to_bytes(timings, framing, baud):
    byte_us = framing["bits_per_byte"] * 1e6 / baud
    out = bytearray()
    t = 0.0
    n = 0
    for i, us in enumerate(timings):
        t += us
        count = max(0, math.floor(t / byte_us + 0.5) - n)  # same rounding as JS Math.round
        out += bytes([framing["mark"] if i % 2 == 0 else framing["space"]]) * count
        n += count
    return bytes(out)


def merge(segs):
    res, level = [], None
    for mark, us in segs:
        if us <= 0 or (not res and not mark):
            continue
        if mark == level:
            res[-1] += us
        else:
            res.append(us)
            level = mark
    return res


def pad(segs, period):
    used = sum(us for _, us in segs)
    return segs + [(False, max(period - used, 5000))]


def pulse_distance(data, hdr_mark, hdr_space, bit_mark, one, zero, period, repeats, repeat_frame):
    frame = [(True, hdr_mark), (False, hdr_space)]
    for byte in data:
        for i in range(8):
            frame += [(True, bit_mark), (False, one if (byte >> i) & 1 else zero)]
    frame.append((True, bit_mark))
    segs = pad(frame, period)
    for _ in range(repeats):
        segs += pad(list(repeat_frame or frame), period)
    return merge(segs)


def nec(addr, cmd, repeats=1, **_):
    if addr > 0xFF:
        data = [addr & 0xFF, (addr >> 8) & 0xFF, cmd & 0xFF, ~cmd & 0xFF]
    else:
        data = [addr & 0xFF, ~addr & 0xFF, cmd & 0xFF, ~cmd & 0xFF]
    return pulse_distance(data, 9000, 4500, 562, 1687, 562, 108000, repeats,
                          [(True, 9000), (False, 2250), (True, 562)])


def samsung(addr, cmd, repeats=1, **_):
    data = [addr & 0xFF, addr & 0xFF, cmd & 0xFF, ~cmd & 0xFF]
    return pulse_distance(data, 4500, 4500, 560, 1690, 560, 108000, repeats, None)


def rc5(addr, cmd, repeats=2, toggle=0, **_):
    bits = [1, 0 if (cmd >> 6) & 1 else 1, toggle & 1]
    bits += [(addr >> i) & 1 for i in range(4, -1, -1)]
    bits += [(cmd >> i) & 1 for i in range(5, -1, -1)]
    h = 889
    frame = []
    for b in bits:
        frame += [(False, h), (True, h)] if b else [(True, h), (False, h)]
    segs = []
    for _ in range(repeats + 1):
        segs += pad(list(frame), 113778)
    return merge(segs)


def sony(addr, cmd, repeats=2, bits=12, **_):
    addr_bits = {12: 5, 15: 8, 20: 13}[bits]
    value = (cmd & 0x7F) | ((addr & ((1 << addr_bits) - 1)) << 7)
    frame = [(True, 2400), (False, 600)]
    for i in range(bits):
        frame += [(True, 1200 if (value >> i) & 1 else 600), (False, 600)]
    segs = []
    for _ in range(repeats + 1):
        segs += pad(list(frame), 45000)
    return merge(segs)


PROTOCOLS = {
    "nec": (nec, 38000),
    "samsung": (samsung, 38000),
    "rc5": (rc5, 36000),
    "sony12": (lambda a, c, **k: sony(a, c, bits=12, **k), 40000),
    "sony15": (lambda a, c, **k: sony(a, c, bits=15, **k), 40000),
}


def parse_raw(text):
    nums = [float(x) for x in re.findall(r"[+-]?\d+(?:\.\d+)?", text)]
    if any(n < 0 for n in nums):
        return merge([(n >= 0, abs(n)) for n in nums])
    return [abs(n) for n in nums]


def parse_pronto(text):
    w = [int(x, 16) for x in text.split()]
    if len(w) < 4 or w[0] != 0:
        raise ValueError("Only learned Pronto codes (0000 ...) are supported")
    unit = w[1] * 0.241246
    once, rep = w[2], w[3]
    data = w[4:]
    if len(data) < 2 * (once + rep):
        raise ValueError("Pronto code is truncated")
    timings = [c * unit for c in data[: 2 * once]] + [c * unit for c in data[2 * once: 2 * (once + rep)]]
    return [round(t) for t in timings], round(1e6 / unit)


def parse_list(text):
    out = []
    for part in filter(None, (p.strip() for p in text.split(","))):
        if "-" in part[1:]:
            a, b = part.split("-", 1)
            out += range(int(a, 0), int(b, 0) + 1)
        else:
            out.append(int(part, 0))
    return out


class Sender:
    def __init__(self, port, data_bits, fixed_carrier):
        import serial  # pyserial

        self.serial = serial
        self.framing = FRAMINGS[data_bits]
        self.fixed = fixed_carrier
        self.ser = serial.Serial(port, 115200, bytesize=data_bits, parity="N", stopbits=1)

    def send(self, timings, carrier):
        carrier = self.fixed or carrier
        baud = round(carrier * self.framing["mult"])
        if self.ser.baudrate != baud:
            self.ser.baudrate = baud
        data = timings_to_bytes(timings, self.framing, baud)
        self.ser.write(data)
        self.ser.flush()
        return len(data)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-p", "--port", required=True, help="/dev/ttyUSB0, COM5, /dev/cu.usbserial-...")
    ap.add_argument("--bits", type=int, choices=[7, 8], default=7, help="UART framing (7N1 default, 8N1 fallback)")
    ap.add_argument("--carrier", type=int, help="force carrier Hz (default: per protocol)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    for name in PROTOCOLS:
        sp = sub.add_parser(name, help=f"send {name} code")
        sp.add_argument("addr", type=lambda x: int(x, 0))
        sp.add_argument("command", type=lambda x: int(x, 0))
        sp.add_argument("-r", "--repeats", type=int)

    sp = sub.add_parser("scan", help="scan addresses/commands")
    sp.add_argument("protocol", choices=list(PROTOCOLS))
    sp.add_argument("addrs", help="e.g. 0-31")
    sp.add_argument("commands", help="e.g. 12,16 or 0x00-0x1F")
    sp.add_argument("--pause", type=float, default=0.25)

    sp = sub.add_parser("raw", help="send raw timings (+9000 -4500 ...)")
    sp.add_argument("timings")
    sp.add_argument("--hz", type=int, default=38000)

    sp = sub.add_parser("pronto", help="send learned Pronto hex")
    sp.add_argument("code")

    sub.add_parser("test", help="2 s continuous carrier")

    a = ap.parse_args()
    s = Sender(a.port, a.bits, a.carrier)

    if a.cmd in PROTOCOLS:
        fn, hz = PROTOCOLS[a.cmd]
        kw = {"repeats": a.repeats} if a.repeats is not None else {}
        n = s.send(fn(a.addr, a.command, **kw), hz)
        print(f"sent {a.cmd} addr={a.addr} cmd={a.command} ({n} bytes)")
    elif a.cmd == "scan":
        fn, hz = PROTOCOLS[a.protocol]
        print("Ctrl+C when the TV reacts; the last codes stay on screen.")
        toggle = 0
        try:
            for addr in parse_list(a.addrs):
                for c in parse_list(a.commands):
                    toggle ^= 1
                    s.send(fn(addr, c, repeats=1, toggle=toggle), hz)
                    print(f"  {a.protocol} addr={addr} (0x{addr:02X}) cmd={c} (0x{c:02X})", flush=True)
                    time.sleep(a.pause)
        except KeyboardInterrupt:
            print("\nstopped")
    elif a.cmd == "raw":
        n = s.send(parse_raw(a.timings), a.hz)
        print(f"sent raw ({n} bytes)")
    elif a.cmd == "pronto":
        t, hz = parse_pronto(a.code)
        n = s.send(t, hz)
        print(f"sent pronto @ {hz} Hz ({n} bytes)")
    elif a.cmd == "test":
        s.send([2_000_000, 1000], 38000)
        print("carrier test done")


if __name__ == "__main__":
    sys.exit(main())
