// Minimal Chrome DevTools Protocol client over Node's built-in WebSocket.
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Chromium binary: $CHROMIUM, else the newest one cached by Playwright (Chrome stable can't load unpacked extensions from the CLI). */
export function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  for (const d of dirs.reverse()) {
    for (const rel of [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-linux/chrome',
    ]) {
      if (existsSync(join(cache, d, rel))) return join(cache, d, rel);
    }
  }
  throw new Error('Chromium non trovato: imposta CHROMIUM=/path/to/chromium (o `npx playwright install chromium`).');
}

export async function launch({ extension, downloadPath = tmpdir(), lang = null }) {
  const profile = await mkdtemp(join(tmpdir(), 'pellicola-'));
  mkdirSync(join(profile, 'Default'), { recursive: true });
  writeFileSync(join(profile, 'Default/Preferences'), JSON.stringify({ download: { default_directory: downloadPath, prompt_for_download: false } }));
  const proc = spawn(findChromium(), [
    '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    // UI language for chrome.i18n.getUILanguage().
    ...(lang ? [`--lang=${lang}`] : []),
    'about:blank',
  ], { stdio: 'ignore' });
  // Never leave the browser or its profile behind, even if the script throws or is interrupted.
  const cleanup = () => {
    try { proc.kill('SIGKILL'); } catch {}
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  };
  process.once('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(130));
  let active;
  for (let i = 0; i < 100 && !active; i++) {
    try { active = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); } catch { await sleep(100); }
  }
  if (!active) { cleanup(); throw new Error('Chromium non avviato'); }
  const cdp = await connect(`ws://127.0.0.1:${active[0]}${active[1]}`);
  cdp.close = () => { cdp.ws.close(); cleanup(); process.off('exit', cleanup); };
  cdp.pid = proc.pid;
  return cdp;
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return {
    ws, send,
    /** Open a tab and return an evaluator bound to it. */
    async open(url) {
      const { targetId } = await send('Target.createTarget', { url });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      // createTarget returns before navigation: wait until the requested document has loaded.
      for (let i = 0; i < 200; i++) {
        const r = await send('Runtime.evaluate', { expression: 'location.href + "|" + document.readyState', returnByValue: true }, sessionId).catch(() => null);
        const [href, state] = (r?.result?.value ?? '|').split('|');
        if (state === 'complete' && (url === 'about:blank' || href !== 'about:blank')) break;
        await sleep(50);
      }
      return {
        targetId,
        send: (method, params) => send(method, params, sessionId),
        close: () => send('Target.closeTarget', { targetId }),
        async eval(fn, ...args) {
          const r = await send('Runtime.evaluate', {
            expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
          }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        },
      };
    },
    /** Attach to an existing target whose URL ends with `suffix` (e.g. the offscreen document). */
    async attach(suffix, timeout = 10_000) {
      for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const { targetInfos } = await send('Target.getTargets');
        const t = targetInfos.find((x) => x.url.endsWith(suffix));
        if (!t) continue;
        const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
        return { send: (method, params) => send(method, params, sessionId) };
      }
      throw new Error(`Target ${suffix} non trovato`);
    },
    async extensionId(scriptSuffix, timeout = 10_000) {
      for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const { targetInfos } = await send('Target.getTargets');
        const t = targetInfos.find((x) => x.type === 'service_worker' && x.url.endsWith(scriptSuffix));
        if (t) return new URL(t.url).host;
      }
      throw new Error('Service worker dell\'estensione non trovato');
    },
  };
}
