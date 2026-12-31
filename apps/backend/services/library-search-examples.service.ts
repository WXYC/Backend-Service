/**
 * The daily example catalog searches (`GET /library/search-examples`): one per kind of search, taken from the plays of
 * the last seven days and each tried against the real catalog search. The rules that need no database are in
 * `utils/search-example-candidates.ts`; the rest of what a set must satisfy is described in
 * `docs/catalog-search/README.md`.
 */
import { and, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { artists, db, flowsheet, library, library_track_data } from '@wxyc/database';
import type { LibrarySearchExamplesResponse } from '@wxyc/shared/dtos';
import { getConfig as getCatalogSharedMatcherConfig } from '../config/catalogSharedMatcher.js';
import { getConfig as getTrackIndexConfig } from '../config/catalogTrackIndexMatch.js';
import { missingSql } from '../utils/library-missing.js';
import {
  eligibleOn,
  isUsable,
  playWindow,
  quoted,
  ranked,
  stationDay,
  type Play,
} from '../utils/search-example-candidates.js';
import { searchLibrary } from './library-search.service.js';
import { isVariousArtistsName } from './library.service.js';
import { isVariousArtists } from './requestLine/types.js';

type Examples = LibrarySearchExamplesResponse['examples'];
type Answer = Awaited<ReturnType<typeof searchLibrary>>;
type Song = { albumId: number; artistId: number; title: string };
type LeftOut = { artistId: number; name: string; word: string };

/** Candidates a line tries, pairs for `either`. */
const MAX_TRIES = 5;
/** Searches a build may make. A count and not a time, so that a slow day picks the same set. */
const MAX_SEARCHES = 20;
/** Ranked plays whose track lists are read for the song line. */
const SONG_PLAYS = 20;
const MIN_LABEL_RESULTS = 5;
const RETRY_AFTER_MS = 60_000;

const asText = (name: string): string => name.trim().toLowerCase();

/** Distinct by key. Rows that share a key must give equal values. */
const distinct = <T>(items: T[], key: (item: T) => string | number): T[] => [
  ...new Map(items.map((item) => [key(item), item])).values(),
];

/**
 * The window's plays. Records filed under a compilation or soundtrack heading are dropped: those are filing names, not
 * artists. The code letters catch `Soundtracks - P` and its like, which a name does not.
 */
async function readPlays(day: string): Promise<Play[]> {
  const { from, to } = playWindow(day);
  const rows = await db
    .selectDistinct({
      albumId: library.id,
      artistId: artists.id,
      artistName: artists.artist_name,
      codeLetters: artists.code_letters,
      albumTitle: library.album_title,
      label: library.label,
      trackTitle: flowsheet.track_title,
    })
    .from(flowsheet)
    .innerJoin(library, eq(library.id, flowsheet.album_id))
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .where(
      and(
        eq(flowsheet.entry_type, 'track'),
        isNotNull(flowsheet.album_id),
        gte(flowsheet.add_time, from),
        lt(flowsheet.add_time, to),
        sql`NOT (${missingSql()})`
      )
    );
  return rows.filter((play) => !isVariousArtistsName(play.artistName) && !isVariousArtists(play.codeLetters));
}

/** The titles of each record's track list, as the texts they would be searched as. */
async function readTrackTitles(albumIds: number[]): Promise<Map<number, Set<string>>> {
  if (albumIds.length === 0) return new Map();
  const rows = await db
    .select({ library_id: library_track_data.library_id, tracks: library_track_data.tracks })
    .from(library_track_data)
    .where(inArray(library_track_data.library_id, albumIds));
  return new Map(
    rows.map(({ library_id, tracks }) => [
      library_id,
      new Set(
        (Array.isArray(tracks) ? (tracks as { title?: unknown }[]) : []).flatMap((track) =>
          typeof track?.title === 'string' ? [asText(track.title)] : []
        )
      ),
    ])
  );
}

/** The label word an example can name, or undefined: the label less a last `records` and the like, if one word is left. */
function labelWord({ label, artistName }: Play): string | undefined {
  const words = asText(label ?? '').split(/\s+/);
  if (/^(records|recordings|music)$/.test(words[words.length - 1])) words.pop();
  const [word, ...others] = words;
  if (!word || others.length > 0 || word === 'self-released' || word === 'unknown') return undefined;
  return word === asText(artistName) ? undefined : word;
}

/** The words of an album title that `<artist> NOT <word>` could leave out. */
function leftOutWords(albumTitle: string, artistName: string): string[] {
  return asText(albumTitle)
    .split(/[^\p{L}\p{N}'’-]+/u)
    .map((word) => word.replace(/^['’-]+|['’-]+$/g, ''))
    .filter((word) => (word.match(/\p{L}/gu)?.length ?? 0) >= 4 && !artistName.includes(word) && isUsable(word));
}

/** A day's searches, counted: what each check asks of the catalog. */
function createChecker() {
  let made = 0;
  const totals = new Map<string, number | undefined>();

  /** The answer, or undefined if it cannot pass: no rows, only close spellings, or no search left to make. */
  const search = async (q: string): Promise<Answer | undefined> => {
    if (made >= MAX_SEARCHES) return undefined;
    made++;
    const answer = await searchLibrary({ q, page: 0, limit: 10, sort: 'relevance', order: 'asc' });
    return answer.closest_spelling || answer.results.length === 0 ? undefined : answer;
  };

  /** The total for an artist's name alone, asked once a build. */
  const alone = async (q: string): Promise<number | undefined> => {
    if (!totals.has(q)) totals.set(q, (await search(q))?.total);
    return totals.get(q);
  };

  return { search, alone };
}

/** The first of a line's candidates that passes its check, with the example it makes. */
async function firstPassing<T>(candidates: T[], check: (candidate: T) => Promise<string | undefined>) {
  for (const candidate of candidates.slice(0, MAX_TRIES)) {
    const example = await check(candidate);
    if (example !== undefined) return { candidate, example };
  }
  return undefined;
}

async function buildExamples(day: string): Promise<Examples> {
  const plays = await readPlays(day);
  const { search, alone } = createChecker();
  const used = new Set<number>();
  const examples: Examples = {};

  const eligiblePlays = plays
    .filter((play) => eligibleOn(day, play.artistId))
    .map((play) => ({ ...play, name: asText(play.artistName) }));
  const artistList = distinct(
    eligiblePlays.map(({ artistId, name }) => ({ artistId, name })),
    (artist) => artist.artistId
  ).filter((artist) => isUsable(artist.name));
  const usableArtists = new Set(artistList.map((artist) => artist.artistId));
  const unused = <T extends { artistId: number }>(items: T[]): T[] => items.filter((item) => !used.has(item.artistId));

  // A bare title that matches no name could reach the LML fallback, so only titles on the record's track list, which
  // the track index normally holds, are searched.
  if (getTrackIndexConfig().enabled) {
    const songKey = (song: Song) => `${song.albumId}|${song.title}`;
    const songs = distinct(
      eligiblePlays.flatMap(({ albumId, artistId, name, albumTitle, trackTitle }) => {
        const title = asText(trackTitle ?? '');
        const isSong = isUsable(title) && /\s/.test(title) && title !== name && title !== asText(albumTitle);
        return isSong ? [{ albumId, artistId, title }] : [];
      }),
      songKey
    );
    const first = ranked(day, 'song', songs, songKey).slice(0, SONG_PLAYS);
    const titles = await readTrackTitles([...new Set(first.map((song) => song.albumId))]);
    const pick = await firstPassing(
      first.filter((song) => titles.get(song.albumId)?.has(song.title)),
      async ({ albumId, title }) => {
        const answer = await search(title);
        const found = answer?.results.some(
          (row) => row.id === albumId && row.matched_via?.some((hint) => asText(hint.title) === title)
        );
        return found ? title : undefined;
      }
    );
    if (pick) {
      examples.song = pick.example;
      used.add(pick.candidate.artistId);
    }
  }

  const phrase = await firstPassing(
    ranked(
      day,
      'phrase',
      unused(artistList).filter((artist) => /\s/.test(artist.name)),
      (artist) => artist.artistId
    ),
    async ({ artistId, name }) => {
      const answer = await search(quoted(name));
      return answer?.results[0].artist_id === artistId ? quoted(name) : undefined;
    }
  );
  if (phrase) {
    examples.phrase = phrase.example;
    used.add(phrase.candidate.artistId);
  }

  const leftOutKey = (item: LeftOut) => `${item.artistId}|${item.word}`;
  const leavingOut = distinct(
    unused(eligiblePlays)
      .filter((play) => usableArtists.has(play.artistId))
      .flatMap(({ artistId, name, albumTitle }) =>
        leftOutWords(albumTitle, name).map((word) => ({ artistId, name, word }))
      ),
    leftOutKey
  );
  const without = await firstPassing(
    ranked(day, 'without', leavingOut, leftOutKey),
    async ({ artistId, name, word }) => {
      const example = `${name} NOT ${word}`;
      const answer = await search(example);
      if (answer?.results[0].artist_id !== artistId || answer.total <= 0) return undefined;
      const total = await alone(name);
      return total !== undefined && answer.total < total ? example : undefined;
    }
  );
  if (without) {
    examples.without = without.example;
    used.add(without.candidate.artistId);
  }

  const others = ranked(day, 'either', unused(artistList), (artist) => artist.artistId);
  const pairs = Array.from({ length: Math.floor(others.length / 2) }, (_, i) => [others[2 * i], others[2 * i + 1]]);
  const either = await firstPassing(pairs, async ([one, other]) => {
    const first = await alone(quoted(one.name));
    if (first === undefined) return undefined;
    const second = await alone(quoted(other.name));
    if (second === undefined) return undefined;
    const example = `${quoted(one.name)} OR ${quoted(other.name)}`;
    const total = (await search(example))?.total ?? 0;
    return total > first && total > second ? example : undefined;
  });
  if (either) {
    examples.either = either.example;
    either.candidate.forEach((artist) => used.add(artist.artistId));
  }

  const labels = [
    ...new Set(
      plays.flatMap((play) => {
        const word = labelWord(play);
        return word !== undefined && isUsable(word) && eligibleOn(day, word) ? [word] : [];
      })
    ),
  ];
  const label = await firstPassing(
    ranked(day, 'label', labels, (word) => word),
    async (word) => {
      const answer = await search(`label:${word}`);
      const passes =
        answer !== undefined &&
        answer.total >= MIN_LABEL_RESULTS &&
        answer.results.every((row) => asText(row.label).split(/\s+/).includes(word));
      return passes ? `label:${word}` : undefined;
    }
  );
  if (label) examples.label = label.example;

  return examples;
}

type Kept = { day: string; promise: Promise<LibrarySearchExamplesResponse>; failedAt?: number };

let kept: Kept | undefined;

/**
 * The example searches of the station day `now` falls in, built on the first request and kept for the process. With the
 * shared matcher off it is empty, since quotes and close spellings mean something else there.
 *
 * Unlike `getUpcomingShowsMapsCached` (`concerts.service.ts`), which evicts a failed build at once, a failure is held
 * here for 60 seconds: a build makes many reads and searches, and every load of the search page asks for one, so a
 * struggling database must not be sent a new build by each.
 */
export function getSearchExamples(now: Date = new Date()): Promise<LibrarySearchExamplesResponse> {
  const day = stationDay(now);
  if (!getCatalogSharedMatcherConfig().enabled) return Promise.resolve({ date: day, examples: {} });
  if (kept?.day === day && (kept.failedAt === undefined || Date.now() - kept.failedAt < RETRY_AFTER_MS)) {
    return kept.promise;
  }
  const entry: Kept = { day, promise: buildExamples(day).then((examples) => ({ date: day, examples })) };
  kept = entry;
  // Marks its own entry only: a late failure of the day before leaves a newer one alone.
  entry.promise.catch(() => {
    entry.failedAt = Date.now();
  });
  return entry.promise;
}

/** Forget the kept set. */
export function __resetSearchExamplesForTests(): void {
  kept = undefined;
}
