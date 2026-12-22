# UART IR Remote

A makeshift TV remote built from a **USB-UART adapter and an IR LED**, controlled from a web page on your phone or laptop.
There's no microcontroller. The UART generates the IR carrier itself.

**Live:** https://kristofer84.github.io/uart-ir-remote/

| Page | What it does |
|---|---|
| [Remote](index.html) | Menu pad with profiles (Vestel/Andersson/Finlux RC5 from irdb, Philips RC5 standard), every key re-assignable, RC5 TV keypad, manual send (NEC, Samsung32, RC5/RC5X, Sony SIRC), saved buttons |
| [Scanner](scan.html) | Steps through addresses/commands until the TV reacts. Press **Hit!** to log the last 3 codes, then save them as buttons or assign them to a menu key |
| [Raw / Pronto](raw.html) | Sends raw µs timings or learned Pronto hex (from Flipper-IRDB, LIRC or RemoteCentral) |
| [`tools/irsend.py`](tools/irsend.py) | Same encoders as a Python CLI (pyserial) for a laptop terminal |

## Wiring

```
 adapter VCC (red, 5 V) ──[ 330–470 Ω ]──►|── adapter TXD (green)
                                       IR LED
                                  anode    cathode
```

- Set the VCC switch to **5 V**. The LED lights when TXD is **low**.
- A bare TXD pin sinks only about 8 mA, so expect about 1–2 m of range when you aim at the TV.
  For more range, drive the LED with a PNP transistor: emitter to VCC, base through about 1 kΩ to TXD, and about 33 Ω in series with the LED.
- To check that it works, press **Carrier test** and look at the LED through a phone camera. It glows purple.

## How the carrier trick works

| Framing | Baud | Byte for "mark" | Line pattern (start…stop) | Result |
|---|---|---|---|---|
| 7N1 (default) | 3 × carrier (115 200 for 38.4 kHz) | `0x5B` | `0 1 1 0 1 1 0 1 1` | perfect period-3 square wave, 33 % duty |
| 8N1 (fallback) | 2 × carrier (76 800 for 38.4 kHz) | `0x55` | `0 1 0 1 0 1 0 1 0 1` | 50 % duty |

For "space" the encoder sends `0x7F` (7N1) or `0xFF` (8N1). Only the start bit goes low, which gives a single short pulse per byte.
That pulse rate (7.7–12.8 kHz) is well outside the receiver's 36–40 kHz band-pass filter, so the receiver ignores it.
Timing resolution is one byte: 78 µs at 7N1 and 38 kHz. That's well within what IR receivers tolerate.
`test/simulate.mjs` simulates UART → LED → receiver envelope for every protocol and checks the recovered timings.

## Browser support

| Device | Transport | Notes |
|---|---|---|
| Android + Chrome (USB-OTG adapter) | **WebUSB** | Built-in drivers for FTDI FT232R, CP210x and CH340 (CH340 is untested) |
| Laptop + Chrome / Edge | **Web Serial** | Uses the OS driver. WebUSB usually can't claim the device on a laptop because the OS driver already owns it |
| Firefox, Safari, iPhone | — | No WebUSB or Web Serial |

Both APIs need HTTPS, which GitHub Pages provides, or `localhost`.

## Finding codes for an unknown TV

1. On the **Remote** page, try the RC5 keypad (address 0). Many older European budget TVs use Philips RC5.
2. If nothing happens, go to **Scanner** and run *RC5 – find TV address*, then *NEC – find address*.
3. When the TV reacts, press **Hit!**. Then use **Try** on each logged code to find the right one, and **Save** it as a button.
4. Scan all commands on that address to fill in the rest of the remote.

## CLI

```sh
pip install pyserial
python tools/irsend.py -p /dev/ttyUSB0 test            # carrier test
python tools/irsend.py -p /dev/ttyUSB0 rc5 0 16        # RC5 volume up
python tools/irsend.py -p COM5 nec 0x04 0x08
python tools/irsend.py -p /dev/ttyUSB0 scan nec 0-255 0x00-0x1F --pause 0.15
python tools/irsend.py -p /dev/ttyUSB0 pronto "0000 006D 0022 0002 ..."
```

## Tests

```sh
node test/simulate.mjs
```
