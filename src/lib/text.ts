/** What Readwise hands over is Markdown. This turns it into RemNote rich text: `paperText` by rules of its own for a Zotero
 *  paper, `markdownText` through RemNote's Markdown converter for everything else. */
import type { RichTextInterface, RNPlugin } from '@remnote/plugin-sdk';

// ───────────────────────── A paper's text ─────────────────────────
//
// The pages Zotwise uploads have no bold, italics or code, and Reader hands their text on as it is. So in a
// paper every character stands for itself (a list keeps the dashes or numbers it comes with), except in an
// equation (`$…$`, or `$$…$$` on its own line), a link and a picture. RemNote's converter would find
// syntax in the rest: "N*→O*" loses its stars, "E=-1.5 eV" becomes a flashcard, "((b) and (c))" a reference to
// a rem it creates. A paper's text therefore never goes through it. (Checked on the text of mo's 811 converted
// papers, 2026-12-24.)

/** `$$…$$`, with no blank line in it, and the equation's number after it, as Zotwise writes it: "$$x=1$$ (2a)". */
const DISPLAY =
  /\$\$(?!\s)(?<display>(?:(?!\n[^\S\n]*\n)(?:\\[^]|\$(?!\$)|[^\\$]))*?(?:\\[^]|[^\\$\s]))\$\$(?:[ \t]*(?<number>\([A-Za-z.]*\d[\w.'-]*\)(?:, \([A-Za-z.]*\d[\w.'-]*\))*)(?=[ \t]*(?:\n|$)))?/;
/** `$…$` on one line. A space just inside a dollar sign means money, not an equation; so do two amounts
 *  ("$5-$10"). A digit after the closing sign is fine otherwise ("$\sim$10 nm", "$80 \%$[64]"). A bracket opened after
 *  a space ("$5/kg ($\sim$10") belongs to the next equation; "$F[$ bulk $]$" does occur (review by Duet, S-3). */
const INLINE = /\$(?![\s$])(?!\d[^$\n\\^_{}=]*\$\d)(?<inline>(?:\\.|(?!\s[([{]\$)[^$\\\n])*?(?:\\.|[^$\\\s]))\$/;
/** A picture. One that is in the page itself comes as `data:…`, far too long for a bullet. */
const PICTURE = /!\[(?<alt>[^[\]\n]*)\]\((?:data:[^)\s]*|(?<picture>https?:\/\/(?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"\n]*")?\)/;
/** `[text](address)`, with one level of brackets in the text: "[[1]](https://…)". Any other `](` is prose, such as
 *  the direction in "ScN[100](001)". */
const LINK =
  /\[(?<label>(?:[^[\]\n]|\[[^[\]\n]*\])*)\]\((?<target>(?:https?:\/\/|mailto:)(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\)/;
/** A bare web address. */
const ADDRESS = /(?<address>https?:\/\/(?:(?!\]\()\S)+)/;
const NOT_PROSE = [/\\\$/, DISPLAY, INLINE, PICTURE, LINK, ADDRESS].map((part) => part.source).join('|');

type RichTextElement = RichTextInterface[number];

/** Text that links to an address, as RemNote's converter makes it. (The SDK's type leaves `iUrl` out.) */
export const link = (address: string, text: string): RichTextElement =>
  ({ i: 'm', iUrl: address, text }) as RichTextElement;

/** Add a piece to a rich text. Text after text makes one piece. */
function add(out: RichTextInterface, piece: RichTextElement): void {
  const last = out[out.length - 1];
  if (typeof piece === 'string' && typeof last === 'string') out[out.length - 1] = last + piece;
  else if (piece !== '') out.push(piece);
}

/** An equation as RemNote's KaTeX should get it. It prints `\tag{1}` on top of the equation, so a number is
 *  set beside it instead. */
const tidyLatex = (latex: string): string =>
  latex
    .trim()
    .replace(
      /\\tag\s*(\*?)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g,
      (_, star: string, label: string) => `\\qquad\\text{${star ? label : `(${label})`}}`
    );

/** A bare address without the punctuation after it: a full stop, `**`, a closing bracket it did not open. */
function trimAddress(found: string): string {
  const opener: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };
  const count: Record<string, number> = {};
  for (const c of found) count[c] = (count[c] ?? 0) + 1;
  for (let end = found.length; ; end -= 1) {
    const last = found[end - 1];
    const unopened = last in opener && count[last] > (count[opener[last]] ?? 0);
    if (!unopened && !/[.,;:!?'"*_`]/.test(last)) return found.slice(0, end);
    count[last] -= 1;
  }
}

/** A paper's text (a highlight, a note, the summary) as rich text: its equations as RemNote LaTeX, its links
 *  and pictures as such, and every other character as it came. */
export function paperText(text: string): RichTextInterface {
  const out: RichTextInterface = [];
  /** Add prose. Next to an equation on its own line, white space with a line break in it becomes one break. */
  const prose = (chunk: string): void => {
    const last = out[out.length - 1];
    if (typeof last === 'object' && last.i === 'x' && last.block) {
      const rest = chunk.trimStart();
      if (chunk.slice(0, chunk.length - rest.length).includes('\n')) chunk = `\n${rest}`;
    }
    add(out, chunk);
  };

  const pattern = new RegExp(NOT_PROSE, 'g');
  let from = 0;
  for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
    prose(text.slice(from, found.index));
    from = found.index + found[0].length;
    const { display, number, inline, alt, picture, label, target, address } = found.groups ?? {};
    if (display !== undefined) {
      const before = out[out.length - 1];
      if (typeof before === 'string') {
        const kept = before.trimEnd();
        if (before.slice(kept.length).includes('\n')) out[out.length - 1] = `${kept}\n`;
      }
      out.push({ i: 'x', text: tidyLatex(display) + (number ? `\\qquad\\text{${number}}` : ''), block: true });
    } else if (inline !== undefined) out.push({ i: 'x', text: tidyLatex(inline) });
    else if (picture) out.push({ i: 'i', url: picture, title: alt } as RichTextElement);
    else if (alt !== undefined) prose(alt ? `(picture: ${alt})` : '(picture)');
    else if (target) {
      const linked = paperText(label).map((el) =>
        typeof el === 'string' ? link(target, el) : el.i === 'm' ? link(target, el.text) : el
      );
      out.push(...linked);
      // A label that is only an equation or a picture can't carry the link.
      if (!linked.some((el) => typeof el === 'object' && el.i === 'm' && el.text.trim())) out.push(' ', link(target, target));
    } else if (address) {
      const whole = trimAddress(address);
      out.push(link(whole, whole));
      from = pattern.lastIndex = found.index + whole.length;
    } else prose(found[0]); // an escaped dollar sign
  }
  prose(text.slice(from));
  return out;
}

// ───────────────────────── Any other text ─────────────────────────
//
// An ordinary highlight has bold, italics and code, so RemNote's converter reads it. But that one knows more than Markdown (its
// rules were read in RemNote's page code on 2026-12-24): "→", "―", "::", "=-" and other pairs make a flashcard; "[[1]](address)",
// "[[a]]", "((a))" and "##a" lead to another rem, which it creates; "{{a}}" is a cloze. A link's address ends at the first ")", its
// text begins at the first "[" before it, wherever that is, and "%[", "&[" and "^[" begin no link. Of the 1,340 highlights in mo's
// library 20 came out wrong. So it gets another character for each of these signs, and what it returns gets the signs back.

const SIGNS = '[({):;=<>#$%&^!→←↔―';
/** Stands for a sign. Unicode keeps these characters for a program's own use, so no text has them. Right before a "$" it brings another
 *  sign along, for RemNote's equations: one can begin after a "(", as it can after "[" but not after a stand-in; none begins after a ","
 *  ("$5" is money), and none ends in either. */
const hide = (sign: string, at = 0, text = ''): string => {
  if (sign.length !== 1) return sign;
  const dollar = /^\$(\d?)/.exec(text.slice(at + 1, at + 3));
  return String.fromCharCode(0xfdd0 + SIGNS.indexOf(sign)) + (dollar ? `\ufde3${dollar[1] ? ',' : '('}` : '');
};
const putBack = (hidden: string): string =>
  hidden.replace(/\ufde3[(,]/g, '').replace(/[\ufdd0-\ufde2]/g, (c) => SIGNS[c.charCodeAt(0) - 0xfdd0]);

/** What RemNote would take for something of its own; of a pair, the first sign. The first two find what stays: a bare address, which
 *  would lead to the wrong place, and an escaped sign, which can begin an equation. Then → ← ↔ ― and "[", as codes, since a build leaves
 *  such characters in a pattern as they are, for each page to read in its own way. */
const SIGN =
  /\w*:?\/\/\S+|\\.|[\u2192\u2190\u2194\u2015[]|:(?=[:<>-])|;(?=[;<>/-])|>(?=[:;>/{-])|<(?=[:;<>])|=(?=[=-])|\((?=\()|\)(?=\))|\{(?=[{(])|#(?=#[^\s#])/;
/** `[text](address)` and the sign right before it, with one level of brackets in both. Without a character that addresses have it is
 *  prose, such as the direction in "ScN[100](001)" or the range in "[0](0.5)". */
const LINKED =
  /([!%&^]?)\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*(?=[^()\s]*(?:[/:#]|\.[A-Za-z]))((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\)/;

/** A text as the converter gets it. */
const guarded = (text: string): string =>
  text.replace(
    new RegExp(`${LINKED.source}|${SIGN.source}`, 'g'),
    (found: string, before: string, label: string | undefined, address: string, at: number, whole: string) => {
      if (label === undefined) return hide(found, at, whole);
      if (/!\[/.test(label)) return before + guarded(label); // a link around a picture: RemNote would show an address instead
      const isPicture = before === '!' && !/^\[.*\]$/.test(label); // "Yahoo![[1]](…)" is a footnote
      const shown = label.replace(new RegExp(SIGN, 'g'), hide);
      return `${isPicture ? before : hide(before)}[${shown}](${address.replace(/[)$]/g, hide)})`;
    }
  );

/** An ordinary highlight's text as rich text. Should RemNote still find a flashcard, a cloze or another rem in it, or leave a link in its
 *  Markdown (as it does with an equation in the link's text), it is written like a paper's: without bold and italics, but as it reads. */
export async function markdownText(plugin: RNPlugin, text: string): Promise<RichTextInterface> {
  const converted = await plugin.richText.parseFromMarkdown(guarded(text));
  const rt: RichTextInterface = JSON.parse(putBack(JSON.stringify(converted))); // in texts, addresses and captions alike
  const asItReads = rt.every((el) =>
    typeof el === 'string' ? !/\]\(https?:/.test(el) : 'mxi'.includes(el.i) && !('cId' in el)
  );
  if (!asItReads) return paperText(text);
  // Its link on a bare address takes what follows along: "(see https://a.org/b)" (review by Duet, finding S-4, 2026-12-25).
  const out: RichTextInterface = [];
  for (const el of rt) {
    const bare = typeof el === 'object' && el.i === 'm' && 'qId' in el && /^https?:/.test(el.text) ? el.text : '';
    const address = bare && trimAddress(bare);
    add(out, address === bare ? el : link(address, address));
    add(out, bare.slice(address.length));
  }
  return out;
}
