/**
 * Whether texts hold a counterpart of every typed word. Both sides arrive folded (`foldedText`), so lower case and
 * accent-free where the fold has a plain spelling.
 */
import { typedWordCoverage } from '../../../apps/backend/utils/typed-word-coverage';

describe('typedWordCoverage', () => {
  it.each<[string, string, string]>([
    ['the same word', 'blue nile', 'blue nile'],
    ['the same word of one letter', 'vitamin c', 'vitamin c'],
    ['a deletion', 'blue nlie', 'blue lie'],
    ['an insertion', 'back bay', 'back baby'],
    ['a replacement', 'french dosco', 'french disco'],
    ['a swap of neighbours', 'ktae bush', 'kate bush'],
    ['a shorter word of two letters, for a typed word of three', 'teh', 'te'],
    ['a similar word, two edits away', 'metronomic undergrnd', 'metronomic underground'],
    ['similarity of exactly 0.5', 'abcd', 'abcdef'],
    ['similarity on a typed word over 32 characters', `${'a'.repeat(30)}bcdefg`, `${'a'.repeat(30)}bcdefx`],
    ['a possessive, split at the apostrophe', 'cybeles reverie', "cybele's reverie"],
    ['a curly apostrophe', "cybele's reverie", 'cybele’s reverie'],
    ['words split at anything not a letter or digit', 'jean michel', 'jean-michel'],
    ['a letter outside ASCII, which stays in its word', 'ガム', 'ガム'],
  ])('counts %s: %j in %j', (_rule, typed, text) => {
    expect(typedWordCoverage(typed)([text])).toBe(true);
  });

  it.each<[string, string, string]>([
    ['an omitted word', 'blue nlie', 'blue'],
    ['an unrelated word', 'mainstream vunk', 'mainstream'],
    ['an edit of a typed word of two letters', 'dj', 'da'],
    ['two edits and little similarity', 'nile', 'nose'],
    ['two replacements that are no swap', 'abcd', 'abdx'],
    ['an edit of a typed word over 32 characters that is not similar', 'x'.repeat(33), 'y'.repeat(33)],
    ['an accented letter left unfolded, which is another letter', 'ñu', 'nu'],
  ])('does not count %s: %j in %j', (_rule, typed, text) => {
    expect(typedWordCoverage(typed)([text])).toBe(false);
  });

  it('takes the words of every text together, and ignores a missing one', () => {
    const covers = typedWordCoverage('upsetters jungle loin');

    expect(covers(['jungle lion', null, 'the upsetters', 'super ape'])).toBe(true);
    expect(covers(['jungle lion', null])).toBe(false);
  });

  it.each(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'on'])('needs no counterpart for %j', (word) => {
    expect(typedWordCoverage(`${word} doga`)(['doga'])).toBe(true);
  });

  it('needs a counterpart for any other short word', () => {
    expect(typedWordCoverage('is doga')(['doga'])).toBe(false);
  });

  it.each(['the', 'to the', 'of a', ''])('counts every text when no word is left to account for: %j', (typed) => {
    expect(typedWordCoverage(typed)(['la paradoja'])).toBe(true);
    expect(typedWordCoverage(typed)([])).toBe(true);
  });

  it('accounts for the last 16 distinct words only, as the word correction does', () => {
    const words = Array.from({ length: 17 }, (_, i) => String.fromCharCode(97 + i).repeat(4));
    const covers = typedWordCoverage(words.join(' '));

    expect(covers([words.slice(1).join(' ')])).toBe(true);
    expect(covers([words.slice(0, 16).join(' ')])).toBe(false);
  });
});
