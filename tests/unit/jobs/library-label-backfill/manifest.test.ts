import { describe, expect, it } from '@jest/globals';

import { formatManifest, parseUndoManifest, type Manifest } from '../../../../jobs/library-label-backfill/manifest';

const manifest: Manifest = {
  schema: 'wxyc_schema',
  mode: 'execute',
  labels: [{ id: 7, name: 'Sonamos' }],
  library: [
    { id: 1, legacy_release_id: 10, label: 'Sonamos', label_id: 7 },
    { id: 2, legacy_release_id: 20, label: 'Drag "City"\n', label_id: 3 },
  ],
};

describe('the manifest', () => {
  it('is read back as written, one JSON value to a line', () => {
    const text = formatManifest(manifest);

    expect(text.split('\n')).toHaveLength(5);
    expect(parseUndoManifest(text)).toEqual(manifest);
  });

  const lines = formatManifest(manifest).split('\n').slice(0, -1);
  const join = (kept: string[]) => kept.map((line) => `${line}\n`).join('');

  it.each([
    ['nothing', '', /header/],
    ['no header', join(lines.slice(1)), /header/],
    ['another file', 'legacy_release_id\tlabel_name\n', /line 1/],
    ['a missing line', join(lines.slice(0, -1)), /counts/],
    ['a cut line', formatManifest(manifest).slice(0, -5), /newline/],
    ['an unknown line', join([...lines, '{"type":"rotation"}']), /line 5/],
    ['a text id', join(lines.map((l) => l.replace('"id":1,', '"id":"1",'))), /line 3/],
    ['a dry run', formatManifest({ ...manifest, mode: 'dry-run' }), /dry run/],
  ])('is refused for undo when it holds %s', (_case, text, message) => {
    expect(() => parseUndoManifest(text)).toThrow(message);
  });
});
