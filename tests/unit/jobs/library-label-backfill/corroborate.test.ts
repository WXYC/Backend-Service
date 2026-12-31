/**
 * The check that decides whether a rotation row supports writing its label onto
 * a library record (BS#2672). A wrong label is worse than a blank one, so most
 * of this table is pairs that must not pass.
 */

import {
  checkEvidence,
  recordPasses,
  type CatalogRecord,
  type RotationText,
} from '../../../../jobs/library-label-backfill/corroborate';

const record = (albumTitle: string | null, artistName: string | null = 'Juana Molina'): CatalogRecord => ({
  artistName,
  alternateArtistName: null,
  albumArtist: null,
  albumTitle,
});

const row = (albumTitle: string, artistName = 'Juana Molina'): RotationText => ({ artistName, albumTitle });

describe('title agreement', () => {
  it.each([
    ['equal', 'DOGA', 'DOGA'],
    ['case and punctuation', 'On Your Own Love Again', 'on your own love again!'],
    ['joined-equal', 'Dance Hall', 'Dancehall'],
    ['a subtitle after a colon', 'Call Your Name', 'Call Your Name: The Sessions'],
    ['a subtitle after a colon, one long word', 'Farad', 'Farad: The Electric Voice'],
    ['a subtitle after a semicolon', 'Segundo', 'Segundo; Deluxe'],
    ['a subtitle in parentheses', 'Segundo', 'Segundo (Deluxe)'],
    ['a subtitle in brackets', 'Segundo', 'Segundo [Deluxe]'],
    ['a subtitle after a spaced dash', 'Segundo', 'Segundo - Deluxe'],
    ['a subtitle after a dash on the word', 'Spire', 'Spire- in Geneva'],
    ['a subtitle on the record side', 'Segundo: Deluxe', 'Segundo'],
    [
      'a long title and its subtitle',
      'Lost Sounds of the Southern Mountains',
      'Lost Sounds of the Southern Mountains: Music from the John Smith Archives 1969-2012',
    ],
    ['punctuation only', 'Aliens, Gods & Monsters...', 'Aliens Gods and Monsters'],
    ['an ampersand and the word', 'Masquerades and Silhouettes', 'Masquerades & Silhouettes'],
    ['a typo inside a long word', 'Transparent Things', 'Transparant Things'],
    ['accents', 'Csillagrablók', 'Csillagrablok'],
    ['volume as a digit and a word', 'Ethiopiques Vol. 2', 'Ethiopiques Volume Two'],
    ['volume as a digit and a Roman numeral', 'Ethiopiques Vol. 2', 'Ethiopiques Vol. II'],
    ['part as a Roman numeral', 'Suite Part 1', 'Suite Pt. I'],
    ['a single-letter numeral after volume', 'Anthology Volume 5', 'Anthology Vol. V'],
    ['a bare two-letter numeral', 'Chicago II', 'Chicago 2'],
    ['a number word above ten', 'Sessions Volume Eleven', 'Sessions Volume 11'],
    ['mix is a word', 'The Mix', 'Mix'],
    ['a format size on one side', 'La Paradoja 7-inch', 'La Paradoja'],
    ['a quoted format size', 'La Paradoja 12"', 'La Paradoja'],
    ['a year range on one side', 'Anthology 1967-1972', 'Anthology'],
    ['a short year range', "Anthology '67-'72", 'Anthology'],
    ['a year range with a short end', 'Anthology 1967-72', 'Anthology'],
    ['a year range across the century', 'Anthology 1998-02', 'Anthology'],
    ['with, abbreviated', 'Sessions w/ Friends', 'Sessions with Friends'],
    ['live on both', 'Live at the Cradle', 'Live At The Cradle'],
    ['remixed on both', 'Segundo Remixed', 'Segundo Rmx'],
    ['remixed, spelled two ways', 'Segundo Remixed', 'Segundo Re-Mixed'],
    ['the same text in another script', '坂本龍一', '坂本龍一'],
    ['a plain format word', 'Segundo', 'Segundo LP'],
    ['an apostrophe left out', "Don't Stop", 'Dont Stop'],
    ['an ordinal in digits and a word', '2nd Sessions', 'Second Sessions'],
    ['the same part letter', 'Sessions Part A', 'Sessions Pt. A'],
    ['and written two ways', 'Rhythm & Sound', 'Rhythm and Sound'],
    ['dots left out of initials', 'U.F.O. Sessions', 'UFO Sessions'],
    ['a reissue', 'Segundo', 'Segundo (Remastered Reissue)'],
    ['extended on both', 'Extended Play', 'Extended Play EP'],
  ])('passes: %s (%p / %p)', (_why, recordTitle, rowTitle) => {
    expect(recordPasses([row(rowTitle)], record(recordTitle))).toBe(true);
  });

  it.each([
    ['a dropped number', 'Extended Play', 'Extended Play Two EP'],
    ['a volume number on one side', 'Philly soul girls', 'Philly Soul Girls Volume One'],
    ['a live record', 'Houdini Live', 'Houdini'],
    ['a remix record', 'Remix-Intuition', 'Intuition'],
    ['remixes', 'Persepolis remixes', 'Persepolis'],
    ['a different word behind a high joined score', 'Unknown Quantity', 'Known Quantity'],
    ['a different last word', 'Studio One Soul', 'Studio One Groups'],
    ['a different last word, both long', 'The Stage Names', 'The Stage Ins'],
    ['a short one-word title inside a longer one', 'Dub Housing', 'Dub'],
    ['a short one-word title before a subtitle', 'Dub: Housing', 'Dub'],
    ['only a volume number before a subtitle', 'Vol. 2: Ethiopiques', 'Vol. 2'],
    ['extra words with no subtitle mark', 'Segundo', 'Segundo Deluxe'],
    ['words before the title', 'Sessions', 'More Sessions'],
    ['an ordinal before the title', 'Sessions', 'Eleventh Sessions'],
    ['a lettered format word', 'Sessions', 'Sessions A LP'],
    ['words after the title', 'Houdini', 'Houdini in Concert'],
    ['mixes', 'Segundo', 'Segundo Mixes'],
    ['an anthology of one kind', 'Anthology', 'Reggae Anthology'],
    ['a second title after a slash', 'Rhythm & Sound', 'Rhythm & Sound / See Mi Yah'],
    ['a second title after a comma', 'Segundo', 'Segundo, Tres Cosas'],
    ['a different subtitle', 'Segundo: Deluxe', 'Segundo: Sessions'],
    ['instrumentals in a subtitle', 'Segundo', 'Segundo (Instrumentals)'],
    ['an instrumental in a subtitle', 'Segundo', 'Segundo (Instrumental)'],
    ['acoustic in a subtitle', 'Segundo', 'Segundo (Acoustic)'],
    ['dub versions in a subtitle', 'Segundo', 'Segundo (Dub Versions)'],
    ['demos in a subtitle', 'Segundo', 'Segundo: The Demos'],
    ['a demo in a subtitle', 'Segundo', 'Segundo (Demo)'],
    ['a concert in a subtitle', 'Houdini', 'Houdini - In Concert'],
    ['a second set in a subtitle', 'Sessions', 'Sessions: The Second Set'],
    ['an unread numeral in a subtitle', 'Sessions', 'Sessions: Vol. XL'],
    ['a clean edit', 'Segundo', 'Segundo (Clean)'],
    ['a lyric version', 'Segundo', 'Segundo Lyric Version'],
    ['a single track', 'Segundo', 'Segundo Bonus Track'],
    ['a full-length', 'Segundo', 'Segundo Fulllength'],
    ['a horse and a house', 'Horse', 'House'],
    ['singles in a subtitle', 'Segundo', 'Segundo: The Singles'],
    ['mixes in a subtitle', 'Segundo', 'Segundo (Mixes)'],
    ['a mix in a subtitle', 'Segundo', 'Segundo (Mix)'],
    ['an edit in a subtitle', 'Segundo', 'Segundo (Edit)'],
    ['edits in a subtitle', 'Segundo', 'Segundo: Edits'],
    ['versions in a subtitle', 'Segundo', 'Segundo: Versions'],
    ['unplugged', 'Segundo', 'Segundo (Unplugged)'],
    ['outtakes', 'Segundo', 'Segundo: Outtakes'],
    ['covers', 'Segundo', 'Segundo: Covers'],
    ['karaoke', 'Segundo', 'Segundo (Karaoke)'],
    ['a lettering a before a subtitle', 'Sessions', 'Sessions A: Reggae'],
    ['a lettering a before a bracket', 'Sessions', 'Sessions A (Reggae)'],
    ['a lone w', 'Sessions', 'Sessions W'],
    ['volumes quoted with apostrophes', "Sessions ''Vol. 7''", "Sessions ''Vol. 12''"],
    ['volumes quoted with primes', 'Sessions ″Vol. 7″', 'Sessions ″Vol. 12″'],
    ['volumes quoted with a mixed pair', "Sessions \"Vol. 7''", "Sessions \"Vol. 12''"],
    ['a disc size after a year', 'Sessions', 'Sessions 1994 - 12"'],
    ['a disc size after a year, in words', 'Sessions', 'Sessions 1994 - 12 inch'],
    ['a range running backwards', 'Sessions', 'Sessions 2010-07'],
    ['different year ranges, one before a subtitle', 'Complete: 1959-1961', 'Complete Works 1956-1958'],
    ['a match in the middle of a word', 'Alienation', 'Nation'],
    ['another volume', 'Ethiopiques Vol. 21', 'Ethiopiques Vol. 22'],
    ['another Roman volume with close spellings', 'Ethiopiques Vol. XIII', 'Ethiopiques Vol. XII'],
    ['another volume joined to its word', 'Ethiopiques Volume2', 'Ethiopiques Volume3'],
    ['a different year range', 'Complete Recordings 1959-1961', 'Complete Recordings 1956-1958'],
    ['a record title folding to nothing', 'EP', 'DOGA'],
    ['a row title folding to nothing', 'DOGA', 'The LP'],
    ['both titles folding to nothing', 'EP', 'EP'],
    ['a missing record title', null, 'DOGA'],
    ['a lone numeral on one side', 'Chicago', 'Chicago V'],
    ['numbers in another order', 'Anthology Volume 1 Part 2', 'Anthology Volume 2 Part 1'],
    ['words in another order', 'Heart of the City', 'City Heart'],
    ['words apart in the longer title', 'Call Me by Your Name', 'Call Name'],
    ['only a volume number inside a longer title', 'Vol. 2', 'Ethiopiques Vol. 2'],
    ['a short word and a number inside a longer title', 'Dub 2', 'King Dub 2'],
    ['a number word above twenty', 'Sessions', 'Sessions Volume Thirty'],
    ['a prefix of two letters', 'Visible', 'Invisible'],
    ['a negating prefix', 'Finished', 'Unfinished'],
    ['another negating prefix', 'Complete', 'Incomplete'],
    ['another first letter', 'Fountain', 'Mountain'],
    ['a first letter missing', 'Scattered', 'Cattered'],
    ['two letters swapped', 'Marital', 'Martial'],
    ['a letter added to a short word', 'Her Story', 'Hero Story'],
    ['titles in another script', '坂本龍一 Vol. 2', '大野雄二 Vol. 2'],
    ['another script beside the same words', 'Tokyo 東京', 'Tokyo 京都'],
    ['a letter that does not fold', 'Bjorn Sessions', 'Bjørn Sessions'],
    ['a hyphenated remix', 'Segundo', 'Segundo Re-Mixed'],
    ['hyphenated remixes', 'Segundo', 'Segundo Re-mixes'],
    ['a spaced remix', 'Segundo', 'Segundo re mix'],
    ['a quoted title after a volume number', 'Sessions Vol. 7 "Dub"', 'Sessions Vol. 12 "Dub"'],
    ['a quoted volume', 'Sessions "Vol. 7"', 'Sessions "Vol. 12"'],
    ['missing', 'The Missing Years', 'Years'],
    ['dirty', 'Dirty Computer', 'Computer'],
    ['extended', 'Extended Play', 'Play'],
    ['bonus tracks', 'Segundo', 'Segundo Bonus Tracks'],
    ['a double', 'Nickel', 'Double Nickel'],
    ['instrumentals', 'Segundo', 'Segundo Instrumentals'],
    ['a dub version', 'Super Ape', 'Super Ape Dub'],
    ['demos', 'Segundo', 'Segundo Demos'],
    ['a best-of', 'Stereolab', 'Best of Stereolab'],
    ['a negation', 'New York', 'No New York'],
    ['a hyphenated negating prefix', 'Finished', 'Un-Finished'],
    ['an ordinal on one side', 'Sessions', 'Third Sessions'],
    ['a numeral above those read', 'Sessions', 'Sessions Vol. XL'],
    ['a number word above those read', 'Sessions', 'Sessions Volume Hundred'],
    ['a letter on one side', 'Sessions', 'Sessions B'],
    ['another letter', 'Sessions A', 'Sessions B'],
    ['another part letter', 'Sessions Part A', 'Sessions Part B'],
    ['two records in one', '1 Record', '#1 Record & Radio City'],
    ['two titles split by a slash', 'Sessions', 'Sessions / Segundo'],
    ['a spaced negating prefix', 'Sessions', 'Non Sessions'],
    ['a revisit', 'Sessions', 'Sessions Revisited'],
  ])('leaves blank: %s (%p / %p)', (_why, recordTitle, rowTitle) => {
    expect(recordPasses([row(rowTitle)], record(recordTitle))).toBe(false);
  });
});

describe('the remix check', () => {
  it('does not read premix as remix', () => {
    expect(checkEvidence(row('Premix Sessions'), record('Sessions')).liveRemix).toBe(true);
  });
});

describe('self-titled rows', () => {
  it.each([
    ['the artist name', 'Stereolab', 's/t'],
    ['the artist name, spelled out', 'Stereolab', 'Self-Titled'],
    ['the artist name, with a format size', 'Stereolab', 'S/T 7"'],
    ['a record also marked', 'S/T', 'self titled'],
    ['the artist name, marked LP', 'Stereolab', 'S/T LP'],
    ['the artist name, marked EP', 'Stereolab', 'S/T EP'],
    ['the artist name, mark in parentheses', 'Stereolab', '(s/t)'],
    ['the artist name, mark in brackets', 'Stereolab', '[self-titled]'],
  ])('passes when the record title is %s (%p / %p)', (_why, recordTitle, rowTitle) => {
    expect(recordPasses([row(rowTitle, 'Stereolab')], record(recordTitle, 'Stereolab'))).toBe(true);
  });

  it.each([
    ['another title', 'Dots and Loops', 's/t', 'Stereolab'],
    ['a title holding the letters s and t', "It's Too Late", 's/t', 'Stereolab'],
    ['marked on the record only', 'S/T', 'Stereolab', 'Stereolab'],
    ['words holding s and t, marked LP', "Don't Say It's Over", 'S/T LP', 'Stereolab'],
    ['words holding s and t, mark in parentheses', "Don't Say It's Over", '(s/t)', 'Stereolab'],
    ['a mark with other words', 'S/T Sessions', 'S/T Sessions', 'Stereolab'],
    ['an extended record named for the artist', 'Stereolab Extended', 's/t', 'Stereolab'],
    // The numbers check compares the two titles as written, so "s/t" has none.
    ['a numbered band name', 'Blink 182', 's/t', 'Blink 182'],
  ])('leaves blank: %s (%p / %p)', (_why, recordTitle, rowTitle, artist) => {
    expect(recordPasses([row(rowTitle, artist)], record(recordTitle, artist))).toBe(false);
  });
});

describe('a self-titled mark on a compilation', () => {
  it('is no evidence', () => {
    expect(recordPasses([row('S/T', 'Various Artists')], record('s/t', 'V/A'))).toBe(false);
  });
});

describe('the artist of a self-titled record', () => {
  const passes = (recordArtist: string, recordTitle: string, rowArtist: string, rowTitle: string) =>
    recordPasses([row(rowTitle, rowArtist)], record(recordTitle, recordArtist));

  it.each([
    ['accents and The aside', 'The Nilüfer Yanya', 'S/T', 'Nilufer Yanya', 's/t'],
    ['a record named for its artist', 'Prince', 'Prince', 'Prince', 'Prince'],
  ])('passes with %s', (_why, recordArtist, recordTitle, rowArtist, rowTitle) => {
    expect(passes(recordArtist, recordTitle, rowArtist, rowTitle)).toBe(true);
  });

  it.each([
    ['a longer name, row marked', 'Prince', 'Prince', 'Prince Buster', 's/t'],
    ['a longer name, record named for its artist', 'Prince', 'Prince', 'Prince Buster', 'Prince'],
    ['a longer name, both marked', 'Prince Buster', 's/t', 'Prince', 's/t'],
    ['one of two artists', 'Duke Ellington & John Coltrane', 'S/T', 'John Coltrane', 's/t'],
    ['a typo, both marked', 'Daniel Johnston', 's/t', 'Daniel Johnson', 's/t'],
    ['a typo, row marked', 'Stereolab', 'Stereolab', 'Stereolap', 's/t'],
    ['a typo, record named for its artist', 'Daniel Johnston', 'Daniel Johnston', 'Daniel Johnson', 'Daniel Johnston'],
  ])('leaves blank: %s', (_why, recordArtist, recordTitle, rowArtist, rowTitle) => {
    expect(passes(recordArtist, recordTitle, rowArtist, rowTitle)).toBe(false);
  });
});

describe('a compilation', () => {
  const various = (recordTitle: string, rowTitle: string) =>
    recordPasses([row(rowTitle, 'V/A')], record(recordTitle, 'Various Artists - Rock - S'));

  it('needs two meaningful words before a subtitle', () => {
    expect(various('Anthology', 'Anthology: Reggae')).toBe(false);
    expect(various('Reggae Anthology', 'Reggae Anthology: Rockers')).toBe(true);
  });
});

describe('artist agreement', () => {
  const agrees = (artists: Partial<CatalogRecord>, rowArtist: string) =>
    checkEvidence(row('DOGA', rowArtist), { ...record('DOGA', null), ...artists }).artist;

  it.each([
    ['the artist', { artistName: 'Nilüfer Yanya' }, 'Nilufer Yanya'],
    ['the alternate artist', { artistName: 'Other', alternateArtistName: 'Cat Power' }, 'Cat Power'],
    ['the album artist', { artistName: 'Other', albumArtist: 'Jessica Pratt' }, 'Jessica Pratt'],
    ['a contained name', { artistName: 'Duke Ellington & John Coltrane' }, 'John Coltrane'],
    ['a name and its group', { artistName: 'Matthew Shipp Duo' }, 'Matthew Shipp'],
    ['a typo in a name', { artistName: 'Daniel Johnston' }, 'Daniel Johnson'],
    ['junior written two ways', { artistName: 'Hank Williams Jr.' }, 'Hank Williams Junior'],
    ['a name with and without The', { artistName: 'The Sea and Cake' }, 'Sea & Cake'],
    ['various artists on both', { artistName: 'Various Artists - Rock - S' }, 'V/A'],
    ['a soundtrack and various', { artistName: 'Soundtracks - S' }, 'Various'],
    [
      'the alternate artist of a compilation',
      { artistName: 'Various Artists', alternateArtistName: 'Cat Power' },
      'Cat Power',
    ],
    ['the same name in another script', { artistName: '坂本龍一' }, '坂本龍一'],
  ])('matches %s', (_why, artists, rowArtist) => {
    expect(agrees(artists, rowArtist)).toBe(true);
  });

  it.each([
    ['another artist', { artistName: 'George Gershwin' }, 'Louis Chen'],
    ['part of a word', { artistName: 'Stereolab' }, 'Stereo'],
    ['a short one-word name inside a longer one', { artistName: 'Low Cut Connie' }, 'Low'],
    ['various on one side only', { artistName: 'Various Artists' }, 'Cat Power'],
    ['a band whose name starts with Various', { artistName: 'Various Production' }, 'V/A'],
    ['no record artist', {}, 'Cat Power'],
    ['an empty row artist', { artistName: 'Cat Power' }, ''],
    ['various against a name holding it', { artistName: 'Various Production' }, 'Various'],
    ['a soundtrack against a band', { artistName: 'Soundtrack of Our Lives' }, 'Soundtrack'],
    ['a band against a soundtrack credit', { artistName: 'Soundtracks - S' }, 'The Soundtrack of Our Lives'],
    ['names swapped at the end', { artistName: 'Christina' }, 'Christian'],
    ['another script', { artistName: '坂本龍一 Trio' }, '大野雄二 Trio'],
    ['a generation numeral', { artistName: 'Hank Williams' }, 'Hank Williams III'],
    ['junior', { artistName: 'Hank Williams' }, 'Hank Williams Jr.'],
    ['junior, spelled out', { artistName: 'Hank Williams' }, 'Hank Williams Junior'],
    ['junior, as jnr', { artistName: 'Hank Williams' }, 'Hank Williams Jnr'],
    ['senior, spelled out', { artistName: 'Hank Williams' }, 'Hank Williams Senior'],
    ['senior, as snr', { artistName: 'Hank Williams' }, 'Hank Williams Snr'],
    ['a dropped adjective', { artistName: 'Dirty Beaches' }, 'Beaches'],
    ['a dropped adjective before a number', { artistName: 'Dirty Three' }, 'Three'],
    ['a number in the name', { artistName: 'Apollo' }, 'Apollo 440'],
    ['a lone letter in the name', { artistName: 'Malcolm' }, 'Malcolm X'],
  ])('rejects %s', (_why, artists, rowArtist) => {
    expect(agrees(artists, rowArtist)).toBe(false);
  });
});

describe('recordPasses', () => {
  it('passes when any one row does', () => {
    expect(recordPasses([row('Segundo'), row('DOGA')], record('DOGA'))).toBe(true);
  });

  it('does not add up checks passed by different rows', () => {
    expect(recordPasses([row('DOGA', 'Cat Power'), row('Segundo')], record('DOGA'))).toBe(false);
  });

  it('fails a record with no rows', () => {
    expect(recordPasses([], record('DOGA'))).toBe(false);
  });
});
