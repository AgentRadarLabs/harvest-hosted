// The gateway (harvest-bot, src/shared/config/SpokenLanguages.ts) decides by the same words and rule what `speak` refuses. Change
// both, and the lines both are checked with: spoken-languages.json here, test-fixtures/harvest-hosted/spoken-languages.json there.

const ENGLISH_FUNCTION_WORDS = new Set(('the and is are was were you your we our they it its this that what '
  + 'to of in on for with at from by be have has do does can will would not but so if or my me i').split(' '));

// Not here: words that are also English or Russian, names or parts of them ("de la"), fillers, abbreviations and prefixes.
const LATIN_LANGUAGE_WORDS = wordSets(
  'que qué está están cómo muy más hola gracias pero también puedes puede quiero nosotros porque dónde cuándo tengo tenemos hacer decirme reunión semana sobre todos ahora ayer estamos tiene decir desde bueno primero nada algo eso esto',
  'que não você também muito obrigado obrigada olá isso está mais uma nós estamos temos quero pode dizer reunião semana sobre agora ontem',
  'que je nous vous avec cette bonjour bonsoir merci dans sont peux peut faire être très aussi réunion semaine tous pourquoi maintenant hier',
  'ist nicht ich und wir für auf auch haben hast kannst können über aber danke warum heute gestern woche letzte sagen kurz bitte',
  'sono grazie questo questa anche noi puoi cosa abbiamo sulla dirmi perché quando ieri oggi riunione settimana ciao',
  'jest się że czy jak dla mnie cześć dziękuję jestem mamy możesz jesteś powiedzieć dzisiaj wczoraj proszę tydzień',
  'bir için çok değil merhaba nasıl teşekkürler hafta misin mısın önemli geçen bugün neden toplantı',
  'untuk tidak dengan saya akan sudah bisa dari kami semua minggu lalu terima kasih apakah rapat kita',
  'het een niet wij voor zijn hebben maar ook dank kunt naar goed jullie wat deze kunnen vergadering waarom vandaag',
);
/** Without the words that sound like Russian ("привіт", "можеш", "што"): speech recognition writes accented Russian with these letters. */
const CYRILLIC_LANGUAGE_WORDS = wordSets(
  'дякую щоб чи який яка яке які якщо потрібно розповісти вирішили тижня тиждень зараз щодо цей ця ці дуже немає також або',
  'калі прывітанне дзякуй трэба якія вельмі зрабіць таксама няма',
);

/** Words of a Russian or English request about a foreign phrase ("переведи: hola a todos"). None is also Ukrainian or Belarusian, as "перевести" is. */
const QUOTE_REQUEST_WORDS = new Set(('как что переведите спроси спросите ответь ответьте скажите означает значит '
  + 'translate translated translation say says repeat mean means meaning pronounce spell reply answer').split(' '));

/** "Переведи" alone is Ukrainian too ("move"); the Russian name of the target language makes it Russian. */
const TRANSLATE_REQUEST = /(?<!\p{L})переведи(?!\p{L}).*(?<!\p{L})на (русский|английский)(?!\p{L})/isu;

/** A Russian or English request around a foreign quote: the person speaks a language Harvest does. */
function asksAboutQuote(text) {
  const words = text.match(/[\p{L}'’]+/gu) ?? [];
  if (TRANSLATE_REQUEST.test(text) || words.some((word) => QUOTE_REQUEST_WORDS.has(word.toLowerCase()))) return true;
  // A few Russian words around a quote make it a Russian line. A capital may be a name ("Иван, hola a todos"): no sign.
  return words.filter((word) => /\p{Script=Cyrillic}/u.test(word)).length < words.length / 2
    && words.some((word) => /^(?=\p{Ll})\p{Script=Cyrillic}/u.test(word) || word === 'Переведи');
}

/** Whether a line somebody said is surely in a language Harvest does not speak. */
export const isUnsupportedLanguage = (text) => !asksAboutQuote(text) && isUnsupportedSpeech(text);

/**
 * The same for a line Harvest is to say, where a foreign quote is no excuse: "Конечно, вот: <Persian>" is not said either.
 * When in doubt it is not: a false yes answers real English or Russian with the notice and refuses the agent's own line, a
 * false no only lets the agent answer.
 */
// ponytail: scripts and distinctive words, no language model. Not caught: a line with fewer than three of the words above, a
// language not listed there, and Bulgarian and Serbian, which read as Russian.
function isUnsupportedSpeech(text) {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (!letters) return false;
  const words = text.toLowerCase().match(/[\p{L}'’]+/gu) ?? [];
  const cyrillic = words.filter((word) => /\p{Script=Cyrillic}/u.test(word)).length;
  const known = (text.match(/[\p{Script=Latin}\p{Script=Cyrillic}]/gu) ?? []).length;
  if (known / letters < 0.5) return true;
  const english = words.filter((word) => ENGLISH_FUNCTION_WORDS.has(word.replace(/['’].*$/, ''))).length;
  return (cyrillic >= words.length / 2 ? CYRILLIC_LANGUAGE_WORDS : LATIN_LANGUAGE_WORDS).some((distinctive) => {
    const hits = words.filter((word) => distinctive.has(word));
    return new Set(hits).size >= 3 && hits.length / words.length >= 0.2 && hits.length > 3 * english;
  });
}

function wordSets(...lists) { return lists.map((words) => new Set(words.split(' '))); }
