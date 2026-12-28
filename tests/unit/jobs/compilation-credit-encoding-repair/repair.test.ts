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
  ])('repairs %j', (stored, expected) => {
    expect(repairText(stored)).toEqual({ status: 'repaired', value: expected });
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
    expect(repairText(stored)).toEqual({ status: 'repaired', value: expected });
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

  // Strings that carry a damage signature and must be reported, never rewritten. The first ones are correct text.
  it.each<[string, string]>([
    ['a legitimate circumflex', 'Âme'],
    ['a legitimate circumflex inside a title', 'Insomnia (Âme Remix)'],
    ['a legitimate tilde in capitals', 'SÃO PAULO'],
    ['an accented capital before a curly apostrophe', 'CHEZ JOSÉ’S'],
    ['an accented capital before an ellipsis', 'CAFÉ…'],
    ['an accented capital before a closing quote', 'DIJO “SÍ”'],
    ['an accented capital before a closing guillemet', '«CAFÉ»'],
    ['German quotation marks after a sharp s', '„Fuß“'],
    ['an accented capital before a dash', 'MÜ– Live'],
    ['damage that lost its second byte', 'EternitÃ'],
    ['one damaged word beside a correct one', 'Björk & NaÃ§Ã£o Zumbi'],
    ['text damaged twice over', 'NaÃƒÂ§o'],
  ])('reports %s as unrepairable: %j', (_label, stored) => {
    expect(repairText(stored)).toEqual({ status: 'unrepairable' });
  });

  it('leaves Cláudia Franco alone', () => {
    expect(repairText('Cláudia Franco')).toEqual({ status: 'clean' });
  });
});
