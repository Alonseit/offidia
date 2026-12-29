#!/usr/bin/env python3
"""Split a monolithic Offidia HTML file into doc.json + manifest.json + raw binary assets/.

Usage:
  python3 tools/split-to-folder.py input.html out_dir [--webp 85]

Output layout (matches src/js/cloud-split.js):
  out_dir/
    doc.json         — document JSON without embedded assets
    manifest.json    — asset index (key, filename, mime, size, hash)
    assets/<key>.<ext> — raw binary decoded assets (no base64 overhead)
"""
import argparse
import base64
import hashlib
import io
import json
import os
import re
import sys

EXT_MAP = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'application/pdf': 'pdf',
    'audio/wav': 'wav',
    'video/webm': 'webm',
    'text/csv': 'csv',
    'application/octet-stream': 'bin',
}

ASSET_RE = re.compile(
    rb'<script type="application/offidia\+asset"\s+data-key="([^"]+)"[^>]*>\s*data:([^;,]+)?(?:;(base64))?,(.*?)\s*</script>',
    re.S,
)


def main():
    ap = argparse.ArgumentParser(description='Split an Offidia HTML file into doc.json + manifest.json + assets/')
    ap.add_argument('input', help='Input offidia .html file')
    ap.add_argument('out_dir', help='Output directory')
    ap.add_argument('--webp', type=int, default=0, help='Optional: convert PNG assets to WebP with given quality (e.g. 85)')
    args = ap.parse_args()

    if args.webp:
        from PIL import Image

    assets_dir = os.path.join(args.out_dir, 'assets')
    os.makedirs(assets_dir, exist_ok=True)

    in_doc = False
    doc_buf = []
    manifest_assets = {}
    asset_count = 0
    total_asset_bytes = 0
    converted_webp = 0

    with open(args.input, 'rb') as f:
        for line in f:
            if in_doc:
                end = line.find(b'</script>')
                if end != -1:
                    doc_buf.append(line[:end])
                    in_doc = False
                else:
                    doc_buf.append(line)
                continue

            if b'<script type="application/offidia+json"' in line:
                start = line.find(b'>') + 1
                end = line.find(b'</script>', start)
                if end != -1:
                    doc_buf.append(line[start:end])
                else:
                    doc_buf.append(line[start:])
                    in_doc = True
                continue

            if b'<script type="application/offidia+asset"' in line:
                block = line
                while b'</script>' not in block:
                    nxt = f.readline()
                    if not nxt:
                        break
                    block += nxt
                m = ASSET_RE.search(block)
                if not m:
                    continue
                key = m.group(1).decode('utf-8')
                mime = (m.group(2) or b'application/octet-stream').decode('ascii', 'replace')
                is_b64 = bool(m.group(3))
                payload = m.group(4)
                raw = base64.b64decode(payload) if is_b64 else payload

                if args.webp and mime == 'image/png':
                    try:
                        img = Image.open(io.BytesIO(raw))
                        if img.mode in ('RGBA', 'LA') or (img.mode == 'P' and 'transparency' in img.info):
                            im_c = img.convert('RGBA')
                        else:
                            im_c = img.convert('RGB')
                        buf = io.BytesIO()
                        im_c.save(buf, format='WEBP', quality=args.webp, method=4)
                        cand = buf.getvalue()
                        if len(cand) < len(raw):
                            raw = cand
                            mime = 'image/webp'
                            converted_webp += 1
                    except Exception as e:
                        print(f'WARN {key}: {e}', file=sys.stderr)

                ext = EXT_MAP.get(mime, 'bin')
                fname = f'{key}.{ext}'
                with open(os.path.join(assets_dir, fname), 'wb') as af:
                    af.write(raw)

                digest = hashlib.sha256(raw).hexdigest()[:16]
                manifest_assets[key] = {
                    'name': fname,
                    'mime': mime,
                    'size': len(raw),
                    'hash': digest,
                }
                asset_count += 1
                total_asset_bytes += len(raw)

    doc_raw = b''.join(doc_buf).strip()
    doc_obj = json.loads(doc_raw.decode('utf-8'))
    doc_obj.pop('assets', None)

    doc_out_path = os.path.join(args.out_dir, 'doc.json')
    with open(doc_out_path, 'w', encoding='utf-8') as df:
        json.dump(doc_obj, df, ensure_ascii=False, separators=(',', ':'))

    manifest = {
        'format': 'offidia/split',
        'version': 1,
        'docId': doc_obj.get('docId', ''),
        'title': doc_obj.get('title', ''),
        'assets': manifest_assets,
    }
    manifest_path = os.path.join(args.out_dir, 'manifest.json')
    with open(manifest_path, 'w', encoding='utf-8') as mf:
        json.dump(manifest, mf, ensure_ascii=False, indent=2)

    doc_mb = os.path.getsize(doc_out_path) / (1024 * 1024)
    assets_mb = total_asset_bytes / (1024 * 1024)
    print(f'Split complete -> {args.out_dir}/')
    print(f'  doc.json:      {doc_mb:.2f} MB ({len(doc_obj.get("pages", []))} pages)')
    print(f'  manifest.json: {asset_count} assets indexed')
    print(f'  assets/:       {assets_mb:.2f} MB raw binary' + (f' (converted {converted_webp} PNG->WebP q={args.webp})' if args.webp else ''))


if __name__ == '__main__':
    main()
