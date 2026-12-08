// Module worker: one TsRemuxer (mux.js) per input, off the offscreen doc's main thread.
import { TsRemuxer } from './ts.js';

const remux = new TsRemuxer();
self.onmessage = ({ data: m }) => {
  try {
    const frag = remux.push(new Uint8Array(m.buf), m.opts);
    self.postMessage({ id: m.id, ok: true, frag, init: remux.init }, [frag.buffer]);
  } catch (e) {
    self.postMessage({ id: m.id, ok: false, error: String(e.message || e) });
  }
};
