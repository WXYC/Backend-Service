/**
 * The encoding repair behind `jobs/compilation-credit-encoding-repair`: UTF-8 that was decoded as CP1252 and stored
 * again. The property that matters most is the negative one: a correctly-encoded string is never changed.
 *
 * Invisible characters (the no-break space and the C1 controls) are written as escapes on purpose.
 */

import { repairText } from '../../../../jobs/compilation-credit-encoding-repair/repair';

describe('repairText', () => {
  it.each<[string, string]>([
    ['Chico Science & NaÃ§Ã£o Zumbi', 'Chico Science & Nação Zumbi'],
    ['Aaron RÃ¶big', 'Aaron Röbig'],
    ['1000 Tips Zum Ãœberleben', '1000 Tips Zum Überleben'],
    ['EternitÃ\u00a0', 'Eternità'],
    ['4NYÃ˜N3', '4NYØN3'],
    ['Sigur RÃ³s', 'Sigur Rós'],
    ['BjÃ¶rk', 'Björk'],
    ['Hermanos GutiÃ©rrez', 'Hermanos Gutiérrez'],
    ['CsillagrablÃ³k', 'Csillagrablók'],
    ['NilÃ¼fer Yanya', 'Nilüfer Yanya'],
    ['Jessica Pratt â€“ Back, Baby', 'Jessica Pratt – Back, Baby'],
    ['DONâ€™T', 'DON’T'],
    ['å\u009d‚æœ¬', '坂本'],
    ['WaÅ‚Ä™sa', 'Wałęsa'],
    ['DvoÅ™Ã¡k', 'Dvořák'],
    ['NoÃ«l', 'Noël'],
    ['Ã–sterreich', 'Österreich'],
    ['Å“uvre', 'œuvre'],
    ['Âµ-Ziq', 'µ-Ziq'],
  ])('repairs %j', (stored, expected) => {
    expect(repairText(stored)).toEqual({ status: 'repaired', value: expected, certain: true });
  });

  // CP1252 leaves five bytes undefined; a decoder passes them through as C1 controls.
  it.each<[string, string, string]>([
    ['0x81', 'Ã\u0081', 'Á'],
    ['0x8D', 'Ä\u008d', 'č'],
    ['0x8F', 'Ã\u008f', 'Ï'],
    ['0x90', 'Ã\u0090', 'Ð'],
    ['0x9D', 'Ã\u009d', 'Ý'],
    ['a C1 control beside a CP1252-only character', 'Ãœber Ã\u0081', 'Über Á'],
  ])('repairs the undefined byte %s', (_label, stored, expected) => {
    expect(repairText(stored)).toEqual({ status: 'repaired', value: expected, certain: true });
  });

  it.each([
    '',
    'Juana Molina',
    'Nação Zumbi',
    'Sigur Rós',
    'Björk',
    'Hermanos Gutiérrez',
    'Csillagrablók',
    'Nilüfer Yanya',
    'Eternità',
    '4NYØN3',
    'Jessica Pratt – Back, Baby',
    '坂本',
  ])('leaves the correct string %j alone', (stored) => {
    expect(repairText(stored)).toEqual({ status: 'clean' });
  });

  // Strings that carry a damage signature and cannot be reversed at all. All but the last two are correct text.
  it.each<[string, string]>([
    ['a legitimate circumflex', 'Âme'],
    ['a legitimate circumflex inside a title', 'Insomnia (Âme Remix)'],
    ['a legitimate tilde in capitals', 'SÃO PAULO'],
    ['an accented capital inside quotation marks', 'DIJO “SÍ”'],
    ['an accented capital inside guillemets', '«CAFÉ»'],
    ['German quotation marks after a sharp s', '„Fuß“'],
    ['damage that lost its second byte', 'EternitÃ'],
    ['one damaged word beside a correct one', 'Björk & NaÃ§Ã£o Zumbi'],
  ])('reports %s as unrepairable: %j', (_label, stored) => {
    expect(repairText(stored)).toEqual({ status: 'unrepairable' });
  });

  // These reverse to something, but the stored text may well be correct: only a clean twin can confirm the reversal.
  it.each<[string, string]>([
    ['an accented capital before a curly apostrophe', 'CHEZ JOSÉ’S'],
    ['an accented capital before an ellipsis', 'CAFÉ…'],
    ['an accented capital before a dash', 'MÜ– Live'],
    ['a diaeresis and an apostrophe', 'ZOË’S KITCHEN'],
    ['a diaeresis before a last word', 'NOË’S ARK'],
    ['a possessive in capitals', 'CHLOË’S'],
    ['a diaeresis before an ellipsis', 'ZOË…'],
    ['an Italian capital before an ellipsis', 'COSÌ…'],
    ['another Italian capital before an ellipsis', 'LUNEDÌ…'],
    ['a third Italian capital before an ellipsis', 'PIÙ…'],
    ['a tilde before an ellipsis, which also reads as damage', 'AMANHÃ…'],
    ['a ring before an apostrophe, which also reads as damage', 'BLÅ’S'],
    ['a capital word before a closing quote', 'GÅ”'],
    ['a capital word before a closing guillemet', 'IRMÃ»'],
    ['a capital before a no-break space', 'PÅ\u00a0NYTT'],
    ['a one-letter elision', 'Ç’a'],
    ['a sharp s before a closing quote', 'Fuß“'],
    ['a capital before an apostrophe in mixed case', 'JOSÉ’s'],
    ['damage applied once to one word and twice to another', 'NaÃ§Ã£o WaÃ…â€šÃ„â„¢sa'],
  ])('is not certain about %s: %j', (_label, stored) => {
    expect(repairText(stored)).toMatchObject({ status: 'repaired', certain: false });
  });

  // The result of one pass is itself damaged text, whatever byte leads it.
  it.each<[string, string]>([
    ['Nação', 'NaÃƒÂ§ÃƒÂ£o'],
    ['Wałęsa', 'WaÃ…â€šÃ„â„¢sa'],
    ['DON’T', 'DONÃ¢â‚¬â„¢T'],
    ['…', 'Ã¢â‚¬Â¦'],
    ['œuvre', 'Ã…â€œuvre'],
    ['Żal', 'Ã…Â»al'],
    ['Привет', 'Ã\u0090Å¸Ã‘â‚¬Ã\u0090Â¸Ã\u0090Â²Ã\u0090ÂµÃ‘â€š'],
    ['한국', 'Ã\u00adâ€¢Å“ÃªÂµÂ\u00ad'],
    ['ə', 'Ã‰â„¢'],
  ])('reports %j damaged twice over as such: %j', (_original, stored) => {
    expect(repairText(stored)).toEqual({ status: 'twice_damaged' });
  });

  it('leaves Cláudia Franco alone', () => {
    expect(repairText('Cláudia Franco')).toEqual({ status: 'clean' });
  });
});
