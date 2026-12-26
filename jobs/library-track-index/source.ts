/**
 * The rules of jobs/library-track-index, as pure functions: how each source's
 * data becomes tracks, and which row one record should hold. A record's source
 * is, in order, its compilation rows, its pinned Discogs tracklist and its
 * `album_metadata` tracklist.
 */

import { createHash } from 'node:crypto';
import type { PinnedTracklist } from '@wxyc/lml-client';
import type { StoredRow, TrackRow } from './query.js';

type Tracks = TrackRow['tracks'];

/** Longest title stored, in characters. */
const TITLE_CAP = 500;

// Cut by code point: half a surrogate pair is not valid jsonb.
const toTrack = (title: string, position: string | null, artist_credits: string[]) => ({
  title: Array.from(title).slice(0, TITLE_CAP).join(''),
  position,
  artist_credits,
});

export const fingerprintOf = (tracks: Tracks): string =>
  createHash('sha256').update(JSON.stringify(tracks)).digest('hex');

const EMPTY_FINGERPRINT = fingerprintOf([]);

/** The value if it is a string that is not blank. */
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);

export interface CompilationRow {
  library_id: number;
  id: number;
  title: string | null;
  position: string | null;
  artist_name: string;
}

const compare = <T>(a: T, b: T) => Number(a > b) - Number(a < b);

/**
 * Each record's `compilation_track_artist` rows as tracks, ordered by position
 * (none last), title and row id. Rows with one title and one position are one
 * track; a row with no position is its own. A row with no title is skipped.
 */
export const compilationTracks = (rows: CompilationRow[]): Map<number, Tracks> => {
  const titled = rows.flatMap((row) => {
    const title = text(row.title);
    return title === null ? [] : [{ ...row, title, position: text(row.position) }];
  });
  titled.sort(
    (a, b) =>
      compare(a.position === null, b.position === null) ||
      compare(a.position ?? '', b.position ?? '') ||
      compare(a.title, b.title) ||
      a.id - b.id
  );
  const records = new Map<number, Tracks>();
  const lastKeys = new Map<number, string>();
  for (const { library_id, title, position, artist_name } of titled) {
    const tracks = records.get(library_id) ?? [];
    records.set(library_id, tracks);
    const key = JSON.stringify([position, title]);
    if (position !== null && key === lastKeys.get(library_id)) {
      tracks[tracks.length - 1].artist_credits.push(artist_name);
    } else {
      tracks.push(toTrack(title, position, [artist_name]));
    }
    lastKeys.set(library_id, key);
  }
  return records;
};

/** An `album_metadata.tracklist` as tracks. Anything malformed is left out, and `duration` is not read. */
export const albumTracks = (tracklist: unknown): Tracks =>
  (Array.isArray(tracklist) ? tracklist : []).flatMap((element: unknown) => {
    const { title, position, artists } = (element ?? {}) as Record<string, unknown>;
    const name = text(title);
    const credits = Array.isArray(artists) ? artists.filter((artist) => text(artist) !== null) : [];
    return name === null ? [] : [toTrack(name, text(position), credits as string[])];
  });

/** Everything known about one record. `pin` is null for a flagged record, which is not asked about. */
export interface Known {
  library_id: number;
  flagged: boolean;
  pin: PinnedTracklist | null;
  compilation: Tracks;
  /** Empty unless `usesAlbum`: no other record's tracklist is read. */
  album: Tracks;
  stored?: Pick<StoredRow, 'source' | 'discogs_release_id' | 'fingerprint'>;
}

/** The record's album metadata tracklist is its source: no compilation rows, no pin, no flag. */
export const usesAlbum = ({ flagged, pin, compilation }: Pick<Known, 'flagged' | 'pin' | 'compilation'>): boolean =>
  !flagged && !pin && compilation.length === 0;

/** The stored row rests on a pin that LML no longer returns. */
export const pinLost = ({ flagged, pin, stored }: Known): boolean =>
  !flagged && !pin && !!stored && (stored.source === 'override' || stored.discogs_release_id !== null);

export interface Verdict {
  /** The row the record should hold: null for none, undefined to leave the stored one as it is. */
  row?: TrackRow | null;
  /** The pin is lost, and what follows from that has to wait for the floors. */
  later?: true;
  /** Why a stored row with tracks is left as it is. */
  kept?: 'not_in_cache' | 'empty_tracklist';
}

/**
 * The stored row has tracks and the new row has none: compilation or album metadata
 * tracks with nothing to replace them. `decide` never gives an `override` row with
 * tracks an empty one.
 */
export const emptiesTracks = ({ stored }: Known, { row }: Verdict): boolean =>
  !!stored && stored.fingerprint !== EMPTY_FINGERPRINT && row?.tracks.length === 0;

/** The row one record should hold. `mayDropPin` is true once the floors allow acting on a lost pin. */
export const decide = (known: Known, mayDropPin: boolean): Verdict => {
  const { library_id, flagged, pin, compilation, album, stored } = known;
  const later = pinLost(known) && !mayDropPin ? true : undefined;
  const cached = pin?.in_cache ? pin : null;
  const storedRelease = stored?.discogs_release_id ?? null;
  const row = (
    source: TrackRow['source'],
    tracks: Tracks,
    discogs_release_id: number | null = null,
    source_batch: string | null = null
  ): TrackRow => ({
    library_id,
    source,
    source_batch,
    discogs_release_id,
    tracks,
    fingerprint: fingerprintOf(tracks),
  });

  if (compilation.length > 0) {
    // LML returning less never clears a stored release. A flag does, and so does an allowed pin removal.
    const release = cached ? cached.discogs_release_id : flagged || (!pin && mayDropPin) ? null : storedRelease;
    return { later, row: row('compilation', compilation, release) };
  }
  if (later) {
    // Removed compilation tracks go at the second visit; the release stays until the pin may be dropped.
    return { later, row: stored?.source === 'compilation' ? row('override', [], storedRelease) : undefined };
  }
  // A flagged record ends here too: it is never asked about, so it has no pin.
  if (!pin) {
    return { row: usesAlbum(known) && album.length > 0 ? row('album_metadata', album) : null };
  }
  const tracks = (cached?.tracks ?? []).map((t) => toTrack(t.title, t.position, t.artist_credits));
  if (stored?.source === 'override') {
    // A damaged cache must not empty an override row.
    if (tracks.length === 0 && stored.fingerprint !== EMPTY_FINGERPRINT) {
      return { kept: cached ? 'empty_tracklist' : 'not_in_cache' };
    }
    if (!cached) {
      return {};
    }
  }
  if (cached) {
    return { row: row('override', tracks, cached.discogs_release_id, cached.source) };
  }
  // Nothing to write from the pin. A stored release stays, on an empty row.
  return { row: storedRelease === null ? null : row('override', [], storedRelease, pin.source) };
};
