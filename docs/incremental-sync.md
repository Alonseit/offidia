# Incremental Cloud Sync (Fork Extension)

This fork extends Offidia with two incremental sync optimizations designed for large notebooks with hundreds of MB of screenshots, diagrams, and PDFs (especially on mobile):

## 1. Skip-download on unchanged remote revision (built into standard cloud sync)
Files: `src/js/cloud-core.js`, `src/js/sync-connect.js`, `src/js/sync-file.js`

- Records `rev` (`headRevisionId` on Google Drive / `rev` on Dropbox) and `revFp` (hash of the local document block) in `localStorage` (`offidia:cloud-link:<docId>`).
- On startup/reconnect (`cloudResumeRun`), after calling only `stat()` (< 1 KB), if `remote.rev === link.rev` and the local HTML document body matches `link.revFp` (with no unsaved edits), Offidia **skips downloading the full HTML file** and attaches the cloud handle directly.

## 2. Split Google Drive storage (`doc.json` + immutable `assets/` + IndexedDB cache)
Files: `src/js/cloud-split.js`, `tools/split-to-folder.py`

Instead of uploading/downloading a single monolithic HTML file containing every image in base64, stores your notebook in a Google Drive folder (using the existing `drive.file` scope):

```text
offidia-split-<docId>/
  doc.json            # Document JSON without embedded assets
  manifest.json       # { format, version, docId, docFileId, assetsFolderId, assets: { [key]: { id, name, mime, size, hash } } }
  assets/<key>.<ext>  # Raw binary decoded assets (immutable, uploaded once, ~25% smaller than base64)
```

- **Local cache:** IndexedDB (`offidia-split-assets`) stores downloaded assets keyed by `${docId}:${key}`.
- **Push:** Uploads only newly added or changed assets, updates `manifest.json` only when assets change, and uploads `doc.json` with a `headRevisionId` conflict check.
- **Pull:** Checks `doc.json`'s `headRevisionId` first (skips completely if unchanged), otherwise downloads `doc.json` + `manifest.json` and **only fetches assets missing from IndexedDB**.

### JavaScript API (`window.offidiaSplit`)
```js
await offidiaSplit.init()           // Create/reuse Drive folder and upload doc.json + assets
await offidiaSplit.connect(folderId)// Connect to an existing split folder
await offidiaSplit.pull()           // Incremental pull (0 assets downloaded when cached)
await offidiaSplit.push()           // Incremental push (only doc.json + new assets)
offidiaSplit.status()               // Current sync link metadata
await offidiaSplit.disconnect(true) // Disconnect (true = also clear IndexedDB cache)
```

### Offline HTML splitter CLI
To split an existing large `offidia.html` locally (and optionally convert PNG screenshots to WebP in the same pass):

```bash
python3 tools/split-to-folder.py Recursos.html ./Recursos-split --webp 85
```
