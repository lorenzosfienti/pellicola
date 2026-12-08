import { t } from './i18n.js';

// TsRemuxer-compatible proxy running mux.js in a module worker (same push/init interface).

export class WorkerRemuxer {
  constructor() {
    this.init = null;
    this.seq = 0;
    this.pending = new Map();
    this.worker = new Worker(new URL('./remux.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (!data.ok) return p.reject(new Error(data.error));
      if (!this.init && data.init) this.init = data.init;
      p.resolve(data.frag);
    };
    this.worker.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || t('remuxWorker')));
      this.pending.clear();
    };
  }

  push(u8, opts) {
    // Transfer when the view owns its buffer, else copy.
    const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, buf, opts }, [buf]);
    });
  }

  close() { this.worker.terminate(); }
}
