// Dedicated worker: sequential writes to an OPFS file via FileSystemSyncAccessHandle
// (sync handles are only available in workers). One worker per job.

let handle = null;
let pos = 0;

self.onmessage = async ({ data: m }) => {
  try {
    switch (m.op) {
      case 'open': {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('jobs', { create: true });
        const file = await dir.getFileHandle(m.name, { create: true });
        handle = await file.createSyncAccessHandle();
        handle.truncate(0);
        pos = 0;
        break;
      }
      case 'write':
        pos += handle.write(new Uint8Array(m.buf), { at: pos });
        break;
      case 'pwrite': // patch in place (e.g. durations in moov), doesn't move the cursor
        handle.write(new Uint8Array(m.buf), { at: m.at });
        break;
      case 'close':
        handle?.flush();
        handle?.close();
        handle = null;
        break;
    }
    self.postMessage({ id: m.id, ok: true, pos });
  } catch (e) {
    try { handle?.close(); } catch {}
    handle = null;
    self.postMessage({ id: m.id, ok: false, error: e.name === 'QuotaExceededError' ? 'Spazio su disco insufficiente.' : String(e.message || e) });
  }
};
