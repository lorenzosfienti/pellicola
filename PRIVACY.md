# Privacy policy — Pellicola

_Last updated: 2026-12-08_

Pellicola does not collect, store, sell or transmit any personal data. There are no accounts, analytics, tracking, ads or remote servers operated by the developer.

What happens locally, in your browser:
- **Network observation.** To find downloadable media, the extension looks at the URLs and response headers of requests made by the tabs you browse (`webRequest`). This list is kept in session storage, per tab, and is cleared when the tab closes or navigates. It never leaves your browser.
- **Downloads.** When you click *Download*, the extension fetches the media from the same site that serves it, assembles it in the browser's private storage (OPFS) and hands the finished file to Chrome's download manager. Temporary files are deleted after the download.
- **Request headers.** To fetch media the way the page does, a temporary rule adds the page's `Referer`/`Origin` to those requests only. It is removed when the job ends.

No data is shared with the developer or with third parties. The extension contains no remote code.

Questions: open an issue at https://github.com/lorenzosfienti/pellicola/issues
