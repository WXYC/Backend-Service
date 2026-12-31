/**
 * Reading the archived dump for the rule's measurement (BS#2672). Column
 * positions come from each table's own DDL, because a column added later sits
 * at the end of the table it was added to.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { loadArchive } from '../../../../jobs/library-label-backfill/archive';

const table = (name: string, columns: string[], values: string) =>
  [
    `CREATE TABLE \`${name}\` (`,
    ...columns.map((c) => `  \`${c}\` text,`),
    '  PRIMARY KEY  (`ID`)',
    ') ENGINE=MyISAM;',
    `INSERT INTO \`${name}\` VALUES ${values};`,
  ].join('\n');

const ROTATION = [
  'ID',
  'ARTIST_PRESENTATION_NAME',
  'ARTIST_ALPHABETICAL_NAME',
  'TITLE',
  'FORMAT_ID',
  'FORMAT_SIZE',
  'ROTATION_TYPE',
  'COMPANY_ID',
  'LIBRARY_RELEASE_ID',
];

const rotationRow = (id: number, artist: string, title: string, company: number, release: number) =>
  `(${id},'${artist}',NULL,'${title}',1,NULL,'H',${company},${release})`;

const dump = (rotationColumns = ROTATION, releaseColumns = ['ID', 'TITLE', 'LIBRARY_CODE_ID']) =>
  [
    table('COMPANY', ['ID', 'NAME'], "(10,'Sonamos'),(11,'')"),
    table('LIBRARY_CODE', ['ID', 'PRESENTATION_NAME'], "(3,'Juana Molina')"),
    table('LIBRARY_RELEASE', releaseColumns, "(500,'DOGA',3),(501,'Halo',99),(502,'Segundo',3)"),
    table(
      'ROTATION_RELEASE',
      rotationColumns,
      [
        rotationRow(1, 'Juana Molina', 'DOGA', 10, 500),
        rotationRow(2, 'Juana Molina', 'no company', 11, 500),
        rotationRow(3, 'Juana Molina', 'not listed', 10, 502),
      ].join()
    ),
  ].join('\n') + '\n';

describe('loadArchive', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'label-archive-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (text: string) => {
    const path = join(dir, 'dump.sql.gz');
    writeFileSync(path, gzipSync(text));
    return path;
  };

  it('reads the listed records and the rows that supplied them a label', async () => {
    const { records, evidence } = await loadArchive(write(dump()), new Set([500, 501, 999]));

    expect(Object.fromEntries(records)).toEqual({
      500: { artistName: 'Juana Molina', alternateArtistName: null, albumArtist: null, albumTitle: 'DOGA' },
      501: { artistName: null, alternateArtistName: null, albumArtist: null, albumTitle: 'Halo' },
    });
    expect([...evidence.keys()]).toEqual([500]);
    expect(evidence.get(500)?.map((r) => r.rotationReleaseId)).toEqual([1]);
  });

  it('reads the artist columns from wherever the DDL puts them', async () => {
    const text = dump(ROTATION, ['ID', 'TITLE', 'LIBRARY_CODE_ID', 'ALBUM_ARTIST', 'ALTERNATE_ARTIST_NAME']).replace(
      "(500,'DOGA',3)",
      "(500,'DOGA',3,'Cat Power','Stereolab')"
    );
    const { records } = await loadArchive(write(text), new Set([500]));

    expect(records.get(500)).toMatchObject({ albumArtist: 'Cat Power', alternateArtistName: 'Stereolab' });
  });

  it.each([
    ['a table with no DDL', dump().replace('CREATE TABLE `LIBRARY_CODE`', 'CREATE TABLE `OTHER`'), /LIBRARY_CODE/],
    ['a missing column', dump(ROTATION, ['ID', 'TITLE']), /LIBRARY_CODE_ID/],
    ['rotation columns out of place', dump(['ID', 'NEW', ...ROTATION.slice(1)]), /ARTIST_PRESENTATION_NAME/],
  ])('refuses %s', async (_why, text, message) => {
    await expect(loadArchive(write(text), new Set([500]))).rejects.toThrow(message);
  });
});
