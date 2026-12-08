import { t } from './i18n.js';

// OPFS job files: write through a worker, read back as a disk-backed File.

const jobsDir = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('jobs', { create: true });

export class OpfsFile {
  constructor(name) {
    this.name = name;
    this.worker = new Worker(new URL('./opfs-writer.worker.js', import.meta.url));
    this.pending = new Map();
    this.seq = 0;
    this.size = 0;
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.ok) { this.size = data.pos; p.resolve(data.pos); } else p.reject(new Error(data.error === 'disk-full' ? t('diskFull') : data.error));
    };
  }

  #call(msg, transfer = []) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...msg }, transfer);
    });
  }

  // Copies only if the view doesn't own its whole buffer, then transfers (zero-copy).
  static #own(u8) {
    return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
  }

  open() { return this.#call({ op: 'open', name: this.name }); }
  write(u8) { const buf = OpfsFile.#own(u8); return this.#call({ op: 'write', buf }, [buf]); }
  pwrite(u8, at) { const buf = OpfsFile.#own(u8); return this.#call({ op: 'pwrite', buf, at }, [buf]); }

  async close() {
    try { await this.#call({ op: 'close' }); } finally { this.worker.terminate(); }
  }

  async file() {
    return (await (await jobsDir()).getFileHandle(this.name)).getFile();
  }
}

export async function removeJobFile(name) {
  await (await jobsDir()).removeEntry(name).catch(() => {});
}

/** Delete every job file (leftovers from crashes / closed offscreen docs). */
export async function sweepJobFiles() {
  const dir = await jobsDir();
  for await (const name of dir.keys()) await dir.removeEntry(name).catch(() => {});
}
