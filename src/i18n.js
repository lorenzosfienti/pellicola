// UI/error strings, English default + Italian. Language from Chrome's UI language (extension
// pages, service worker) or navigator.language (workers, Node). Tests can force it with setLang().

const M = {
  en: {
    drm: 'DRM-protected content: not supported.',
    live: 'Live stream: recording is not supported.',
    unsupported: 'Format not supported yet.',
    webm: 'DASH WebM is not supported (MP4 only).',
    xlink: 'Remote (xlink) DASH periods are not supported.',
    codecTs: 'Unsupported codec in TS: {names} (H.264 + AAC only).',
    noAvTracks: 'TS without H.264/AAC tracks.',
    unknownSegment: 'Unrecognized segment format (neither TS nor AAC).',
    formatChange: 'Video/audio format changes mid-stream: not supported.',
    mixedSegments: 'Playlist mixing TS and fMP4 segments: not supported.',
    nestedMaster: 'Nested master playlist: not supported.',
    emptyPlaylist: 'Empty playlist.',
    noTracks: 'No video/audio tracks found.',
    tokensExpired: 'Expired URLs: too many playlist reloads.',
    playlistChanged: 'The playlist changed during the download.',
    diskFull: 'Not enough disk space.',
    remuxWorker: 'Remux worker error.',
    noFragments: 'Nothing was downloaded.',
    cancelled: 'Cancelled',
    download: 'Download',
    cancel: 'Cancel',
    done: 'Done ✓',
    saving: 'Saving file…',
    saveFailed: 'Saving the file failed ({reason}): nothing was saved.',
    started: 'Download started ✓',
    empty: 'No media detected. Start playing the video, then reopen this popup.',
    count: '{n} media',
    separateAudio: 'separate audio',
    qualities: '{n} qualities',
    audioOnly: 'audio only',
    otherTabs: 'Downloads in other tabs',
  },
  it: {
    drm: 'Contenuto protetto da DRM: non supportato.',
    live: 'Stream live: registrazione non supportata.',
    unsupported: 'Formato non ancora supportato.',
    webm: 'DASH WebM non supportato (solo MP4).',
    xlink: 'Period DASH remoti (xlink) non supportati.',
    codecTs: 'Codec non supportato nel TS: {names} (solo H.264 + AAC).',
    noAvTracks: 'TS senza tracce H.264/AAC.',
    unknownSegment: 'Formato del segmento non riconosciuto (né TS né AAC).',
    formatChange: 'Formato video/audio che cambia a metà stream: non supportato.',
    mixedSegments: 'Playlist che mescola segmenti TS e fMP4: non supportata.',
    nestedMaster: 'Master playlist annidata: non supportata.',
    emptyPlaylist: 'Playlist vuota.',
    noTracks: 'Nessuna traccia video/audio trovata.',
    tokensExpired: 'URL scaduti: troppi refresh della playlist.',
    playlistChanged: 'La playlist è cambiata durante il download.',
    diskFull: 'Spazio su disco insufficiente.',
    remuxWorker: 'Errore nel worker di remux.',
    noFragments: 'Nessun dato scaricato.',
    cancelled: 'Annullato',
    download: 'Scarica',
    cancel: 'Annulla',
    done: 'Completato ✓',
    saving: 'Salvataggio del file…',
    saveFailed: 'Salvataggio del file non riuscito ({reason}): nessun file salvato.',
    started: 'Download avviato ✓',
    empty: 'Nessun media rilevato. Avvia la riproduzione del video e riapri il popup.',
    count: '{n} media',
    separateAudio: 'audio separato',
    qualities: '{n} qualità',
    audioOnly: 'solo audio',
    otherTabs: 'Download in altre schede',
  },
};

function detect() {
  // ?lang=xx on extension pages (store screenshots), then Chrome's UI language, then navigator.
  const q = globalThis.location?.search && new URLSearchParams(globalThis.location.search).get('lang');
  if (q) return q;
  try { const l = globalThis.chrome?.i18n?.getUILanguage?.(); if (l) return l; } catch {}
  return globalThis.navigator?.language || 'en';
}

let lang = detect().toLowerCase().startsWith('it') ? 'it' : 'en';

export const setLang = (l) => { lang = l in M ? l : 'en'; };
export const getLang = () => lang;

export function t(key, vars = {}) {
  const s = M[lang][key] ?? M.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
}
