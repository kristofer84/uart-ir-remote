// Shared connection panel + IR sender used by all pages.
import { uartConfig, timingsToBytes, durationUs } from './ir.js';
import { support, preferredTransport, requestTransport, sleep } from './transport.js';

const KEY = 'uart-ir-remote:v1';

export function loadState() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}
export function saveState(patch) {
  const s = { ...loadState(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {}
  return s;
}

export function getButtons() { return loadState().buttons || []; }
export function setButtons(buttons) { saveState({ buttons }); }

// Menu/navigation pad profiles (all RC5, address taken from the RC5 field).
// Any key can be re-assigned (e.g. from a Scanner hit); stored per browser.
export const NAV_PROFILES = {
  vestel: {
    label: 'Vestel / Andersson / Finlux (RC5)',
    // Source: probonopd/irdb codes/Vestel/Unknown_TV/0,-1.csv
    keys: [
      { id: 'menu',    label: 'Menu',    cmd: 48 },
      { id: 'up',      label: '▲',       cmd: 32 },
      { id: 'info',    label: 'Info',    cmd: 18 },
      { id: 'left',    label: '◀',       cmd: 21 },
      { id: 'ok',      label: 'OK',      cmd: 53 },
      { id: 'right',   label: '▶',       cmd: 22 },
      { id: 'picture', label: 'Picture', cmd: 54 },
      { id: 'down',    label: '▼',       cmd: 33 },
      { id: 'sound',   label: 'Sound',   cmd: 55 },
      { id: 'install', label: 'Install', cmd: 52 },
      { id: 'feature', label: 'Feature', cmd: 50 },
      { id: 'source',  label: 'Source',  cmd: null },
    ],
  },
  philips: {
    label: 'Philips RC5 standard',
    keys: [
      { id: 'menu',   label: 'Menu',   cmd: 82 },
      { id: 'up',     label: '▲',      cmd: 80 },
      { id: 'exit',   label: 'Exit',   cmd: 83 },
      { id: 'left',   label: '◀',      cmd: 85 },
      { id: 'ok',     label: 'OK',     cmd: 87 },
      { id: 'right',  label: '▶',      cmd: 86 },
      { id: 'info',   label: 'Info',   cmd: 15 },
      { id: 'down',   label: '▼',      cmd: 81 },
      { id: 'source', label: 'Source', cmd: null },
    ],
  },
};
export const getNavProfile = () => (NAV_PROFILES[loadState().navProfile] ? loadState().navProfile : 'vestel');
export const setNavProfile = (navProfile) => saveState({ navProfile });
export const navKeys = () => NAV_PROFILES[getNavProfile()].keys;
// Overrides are stored per profile: navmap["vestel:menu"] = {proto, addr, cmd}
export function getNavMap() {
  const p = getNavProfile(), all = loadState().navmap || {}, out = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith(p + ':')) out[k.slice(p.length + 1)] = v;
  return out;
}
export function assignNav(id, code) {
  const navmap = { ...(loadState().navmap || {}) };
  const key = `${getNavProfile()}:${id}`;
  if (code) navmap[key] = code; else delete navmap[key];
  saveState({ navmap });
}
// Parses "rc5 0 82", "nec 0x04 0x43" etc. Empty string -> null (reset).
export function parseCode(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const [proto, a, c] = t.split(/[\s,/]+/);
  const addr = Number(a), cmd = Number(c);
  if (!proto || !Number.isFinite(addr) || !Number.isFinite(cmd)) throw new Error(`Write as "protocol address command", e.g. "nec 4 0x43"`);
  return { proto: proto.toLowerCase(), addr, cmd };
}
export const fmtCode = (c) => c ? `${c.proto} ${c.addr} ${c.cmd}` : '';

const PANEL = `
<details class="panel" open>
  <summary><span class="dot" data-dot></span> <span data-status>Not connected</span></summary>
  <div class="grid2">
    <label>Transport
      <select data-k="transport">
        <option value="webusb">WebUSB (Android / phone)</option>
        <option value="webserial">Web Serial (laptop)</option>
      </select>
    </label>
    <label>Carrier
      <select data-k="carrier">
        <option value="auto">Auto (per protocol)</option>
        <option value="36000">36 kHz</option>
        <option value="38000">38 kHz</option>
        <option value="40000">40 kHz</option>
      </select>
    </label>
    <label>UART framing
      <select data-k="dataBits">
        <option value="7">7N1 – 33 % duty (recommended)</option>
        <option value="8">8N1 – 50 % duty (fallback)</option>
      </select>
    </label>
    <div class="row">
      <button data-connect class="primary">Connect</button>
      <button data-test title="2 s continuous carrier – check with phone camera">Carrier test</button>
    </div>
  </div>
  <p class="hint" data-hint></p>
</details>`;

export function connectionPanel(root, { onLog = () => {} } = {}) {
  root.innerHTML = PANEL;
  const $ = (s) => root.querySelector(s);
  const state = loadState();
  const settings = {
    transport: state.transport || preferredTransport() || 'webusb',
    carrier: state.carrier || 'auto',
    dataBits: Number(state.dataBits || 7),
  };
  for (const el of root.querySelectorAll('[data-k]')) {
    el.value = String(settings[el.dataset.k]);
    el.addEventListener('change', () => {
      settings[el.dataset.k] = el.dataset.k === 'dataBits' ? Number(el.value) : el.value;
      saveState({ [el.dataset.k]: settings[el.dataset.k] });
      if (el.dataset.k === 'transport') disconnect();
      hint();
    });
  }

  let transport = null;
  let queue = Promise.resolve();

  function setStatus(text, ok) {
    $('[data-status]').textContent = text;
    $('[data-dot]').className = 'dot' + (ok ? ' ok' : '');
  }
  function hint() {
    const t = settings.transport;
    const msgs = [];
    if (t === 'webusb' && !support.webusb) msgs.push('WebUSB is not available here – use Chrome on Android.');
    if (t === 'webserial' && !support.webserial) msgs.push('Web Serial is not available here – use desktop Chrome or Edge.');
    if (t === 'webusb' && !/Android/i.test(navigator.userAgent))
      msgs.push('On a laptop the OS driver usually owns the adapter – Web Serial is the safer choice.');
    $('[data-hint]').textContent = msgs.join(' ');
  }
  hint();

  async function disconnect() {
    if (transport) await transport.close();
    transport = null;
    setStatus('Not connected', false);
  }

  async function connect() {
    try {
      await disconnect();
      const t = await requestTransport(settings.transport);
      await t.open(uartConfig(38000, settings.dataBits));
      transport = t;
      setStatus(`${t.name}`, true);
      onLog(`Connected: ${t.name}`);
      root.querySelector('details').open = false;
    } catch (e) {
      setStatus('Not connected', false);
      onLog(`Connect failed: ${e.message}`, true);
    }
  }

  $('[data-connect]').addEventListener('click', connect);
  $('[data-test]').addEventListener('click', () => send([2000000, 1000], 38000, 'carrier test'));

  // Sends timings (us, alternating mark/space) at the given carrier.
  // Calls are serialized; resolves when the burst has (roughly) finished.
  function send(timings, carrierHz, label = '') {
    const job = queue.then(async () => {
      if (!transport) throw new Error('Not connected');
      const carrier = settings.carrier === 'auto' ? carrierHz : Number(settings.carrier);
      const cfg = uartConfig(carrier, settings.dataBits);
      if (!transport.cfg || transport.cfg.baud !== cfg.baud || transport.cfg.dataBits !== cfg.dataBits)
        await transport.reconfigure(cfg);
      const bytes = timingsToBytes(timings, cfg, transport.actualBaud);
      const start = performance.now();
      await transport.write(bytes);
      const ms = durationUs(timings) / 1000;
      const left = start + ms * 0.95 - performance.now();
      if (left > 0) await sleep(left);
      if (label) onLog(`${label} · ${(carrier / 1000).toFixed(0)} kHz · ${bytes.length} B`);
    });
    queue = job.catch((e) => onLog(`Send failed: ${e.message}`, true));
    return job;
  }

  return {
    send,
    get connected() { return !!transport; },
    settings,
  };
}

export function logger(el) {
  return (msg, err = false) => {
    const line = document.createElement('div');
    line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
    if (err) line.className = 'err';
    el.prepend(line);
    while (el.childElementCount > 50) el.lastChild.remove();
  };
}

export function nav(active) {
  const pages = [['index.html', 'Remote'], ['scan.html', 'Scanner'], ['raw.html', 'Raw / Pronto']];
  return `<nav>${pages.map(([h, t]) =>
    `<a href="${h}"${h === active ? ' class="active"' : ''}>${t}</a>`).join('')}</nav>`;
}
