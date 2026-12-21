// Transports: WebUSB (own drivers for FTDI / CP210x / CH340) and Web Serial (OS driver).
//
// - Android Chrome: WebUSB (Web Serial has no wired-USB support on most phones).
// - Desktop Chrome/Edge: Web Serial. WebUSB usually fails there because the OS
//   driver (ftdi_sio, FTDI VCP, AppleUSBFTDI) already owns the device.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const support = {
  webusb: typeof navigator !== 'undefined' && 'usb' in navigator,
  webserial: typeof navigator !== 'undefined' && 'serial' in navigator,
};

export function preferredTransport() {
  const android = /Android/i.test(navigator.userAgent);
  if (android && support.webusb) return 'webusb';
  if (support.webserial) return 'webserial';
  if (support.webusb) return 'webusb';
  return null;
}

// --------------------------------------------------------------- WebUSB chips
const vendor = (recipient, request, value, index = 0) =>
  ({ requestType: 'vendor', recipient, request, value, index });

const CHIPS = {
  // FTDI FT232R / FT232BM / FT231X (3 MHz base clock, 1/8 fractional divisor)
  0x0403: {
    name: 'FTDI',
    async init(dev, cfg) {
      const out = (req, val, idx = 0) => dev.controlTransferOut(vendor('device', req, val, idx));
      await out(0x00, 0);                 // reset
      await out(0x02, 0);                 // no flow control
      const actual = await this.setBaud(dev, cfg.baud);
      await out(0x04, cfg.dataBits);      // N, 1 stop
      return actual;
    },
    async setBaud(dev, baud) {
      const d8 = Math.round(24e6 / baud); // divisor in 1/8 units
      const frac = [0, 3, 2, 4, 1, 5, 6, 7][d8 & 7];
      const enc = (d8 >> 3) | (frac << 14);
      await dev.controlTransferOut(vendor('device', 0x03, enc & 0xffff, enc >> 16));
      return 24e6 / d8;
    },
  },
  // Silicon Labs CP210x
  0x10c4: {
    name: 'CP210x',
    async init(dev, cfg) {
      const out = (req, val, data) => dev.controlTransferOut(vendor('interface', req, val, 0), data);
      await out(0x00, 1);                 // IFC_ENABLE
      await out(0x03, cfg.dataBits << 8); // SET_LINE_CTL: N, 1 stop
      return this.setBaud(dev, cfg.baud);
    },
    async setBaud(dev, baud) {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, baud, true);
      await dev.controlTransferOut(vendor('interface', 0x1e, 0, 0), b);
      return baud; // CP2102 rounds to its own table; assume requested
    },
  },
  // WCH CH340 / CH341 (based on Linux ch341.c) - experimental
  0x1a86: {
    name: 'CH340 (experimental)',
    version: 0,
    async init(dev, cfg) {
      const r = await dev.controlTransferIn(vendor('device', 0x5f, 0, 0), 2);
      this.version = r.data?.getUint8(0) ?? 0;
      await dev.controlTransferOut(vendor('device', 0xa1, 0, 0)); // serial init
      const actual = await this.setBaud(dev, cfg.baud);
      const lcr = 0xc0 | (cfg.dataBits === 7 ? 0x02 : 0x03); // RX/TX enable + CS7/CS8
      await dev.controlTransferOut(vendor('device', 0x9a, 0x2518, lcr));
      return actual;
    },
    async setBaud(dev, baud) {
      const BASE = 1532620800;
      let factor = Math.floor(BASE / baud);
      let div = 3;
      while (factor > 0xfff0 && div) { factor >>= 3; div--; }
      factor = 0x10000 - factor;
      let val = (factor & 0xff00) | div;
      if (this.version > 0x27) val |= 0x80;
      await dev.controlTransferOut(vendor('device', 0x9a, 0x1312, val));
      const kept = 0x10000 - (factor & 0xff00);
      return BASE / (kept * 8 ** (3 - div));
    },
  },
};

export const USB_FILTERS = Object.keys(CHIPS).map((v) => ({ vendorId: Number(v) }));

class UsbTransport {
  constructor(dev) {
    this.dev = dev;
    this.chip = CHIPS[dev.vendorId];
    this.name = `${this.chip.name} via WebUSB`;
  }
  async open(cfg) {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    const iface = d.configuration.interfaces[0];
    if (!iface.claimed) await d.claimInterface(iface.interfaceNumber);
    const ep = iface.alternate.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
    this.ep = ep ? ep.endpointNumber : 2;
    this.actualBaud = await this.chip.init(d, cfg);
    this.cfg = cfg;
  }
  async reconfigure(cfg) {
    if (cfg.dataBits !== this.cfg?.dataBits) return this.open(cfg);
    this.actualBaud = await this.chip.setBaud(this.dev, cfg.baud);
    this.cfg = cfg;
  }
  async write(bytes) {
    const r = await this.dev.transferOut(this.ep, bytes);
    if (r.status !== 'ok') throw new Error(`USB transfer: ${r.status}`);
  }
  async close() {
    try { await this.dev.close(); } catch {}
  }
}

class SerialTransport {
  constructor(port) {
    this.port = port;
    const info = port.getInfo?.() || {};
    const chip = CHIPS[info.usbVendorId];
    this.name = `${chip ? chip.name.replace(' (experimental)', '') : 'Serial port'} via Web Serial`;
  }
  async open(cfg) {
    await this.close();
    await this.port.open({
      baudRate: cfg.baud, dataBits: cfg.dataBits, stopBits: 1,
      parity: 'none', flowControl: 'none',
    });
    this.writer = this.port.writable.getWriter();
    this.actualBaud = cfg.baud;
    this.cfg = cfg;
  }
  async reconfigure(cfg) { return this.open(cfg); }
  async write(bytes) { await this.writer.write(bytes); }
  async close() {
    if (this.writer) {
      try { await this.writer.close(); } catch {}
      try { this.writer.releaseLock(); } catch {}
      this.writer = null;
    }
    try { await this.port.close(); } catch {}
  }
}

export async function requestTransport(kind) {
  if (kind === 'webusb') {
    if (!support.webusb) throw new Error('WebUSB is not available in this browser');
    const dev = await navigator.usb.requestDevice({ filters: USB_FILTERS });
    return new UsbTransport(dev);
  }
  if (kind === 'webserial') {
    if (!support.webserial) throw new Error('Web Serial is not available in this browser');
    const port = await navigator.serial.requestPort();
    return new SerialTransport(port);
  }
  throw new Error('No supported transport (use Chrome or Edge)');
}

export { sleep };
