/** Zotero papers: copy a paper's Readwise highlights onto the page Remzot made for it, instead of giving it a
 *  document under `Readwise/Sources` (REMINDERS.md R-025, 2026-12-23).
 *
 *  - A paper is a source whose link ends in `#citekey=<citekey>`: Zotwise uploads it to Reader like that.
 *  - Its page is the one named exactly like the citekey, directly under `Zotero/Items`. No such page → the
 *    paper waits: Remzot makes these pages, never this plugin.
 *  - Its highlights go under a "Readwise Highlights" heading at the end of that page, with Reader's summary
 *    and the whole-paper note on top. The heading carries `PAPER_POWERUP`, whose hidden slots remember the
 *    paper's Readwise sources and what was copied, so a renamed page or a second upload is still recognised.
 *
 *  Add-only, like the rest of the sync. The plugin may delete only under `Readwise/`, so nothing is ever
 *  built on a paper's page: a new heading, or a new bullet for a heading that is there already, is finished
 *  under `Readwise/` and then moved in. Whatever fails before that can be deleted again. */
import type { PluginRem, RNPlugin, RichTextInterface } from '@remnote/plugin-sdk';
import { HIERARCHY, PAPER, PAPER_POWERUP, PAPER_SLOTS, PAPER_SUMMARY_MARK, paperNoteMark } from './consts';
import type { SyncLog } from './log';
import {
  addHighlight,
  ensureRoot,
  errMsg,
  findPowerup,
  type HighlightLook,
  type HighlightText,
  nameKey,
  parseLedger,
  serializeLedger,
  sleepMs,
  yieldToHost,
} from './shared';
import type { ReadwiseHighlight, ReadwiseSource } from './types/readwise';

/** The citekey in a source's link, or undefined when the source is not a paper. */
export function paperCitekey(link: string): string | undefined {
  const raw = /#citekey=([^&#]+)/.exec(link)?.[1];
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // a stray % that is not an escape
  }
}

// ───────────────────────── Text ─────────────────────────
//
// A paper's equations arrive as `$…$` and `$$…$$`. RemNote's Markdown parser reads those too, but not inside
// bold, italic or link text, and it also sees syntax in what is only prose: `((b) and (c))` becomes a
// reference to a rem it creates, "E=-1.5 eV" and "A → B" become flashcards, and the direction `[100](001)`
// a link that swallows the plane. So all of that is cut out first, a placeholder of plain letters in its
// place, and put back after the parse. (Every rule here was checked on the text of mo's 799 converted
// papers, 2026-12-23.) Papers only: an ordinary article is parsed as it always was.

/** `$$…$$`, with no blank line inside. */
const BLOCK_EQUATION = /\$\$(?<block>(?:(?!\n\s*\n)[^])+?)\$\$/;
/** `$…$` on one line. A space just inside a dollar sign means money, not an equation; so do two amounts
 *  ("$5-$10"). A digit after the closing sign is fine otherwise ("$\sim$10 nm", "$80 \%$[64]"). */
const INLINE_EQUATION = /\$(?![\s$])(?!\d[^$\n\\^_{}=]*\$\d)(?<inline>(?:\\.|[^$\\\n])*?(?:\\.|[^$\\\s]))\$/;
/** The `](address)` of a Markdown link or image: the parser needs it as it is. */
const LINK_TARGET = /\]\((?:https?:\/\/|mailto:)(?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"\n]*")?\)/;
/** Any other `](` is prose. */
const NO_LINK = /\]\(/;
/** A bare web address. Left to the parser, it would make a link rem, and one with `::` in it a flashcard. */
const WEB_ADDRESS = /https?:\/\/(?:(?!\]\()\S)+/;
/** Doubled brackets and carets: references, clozes, highlights. */
const DOUBLED = /(?<open>[[({^])\k<open>+|\]+(?=\])|\)+(?=\))|\}+(?=\})/;
/** RemNote's flashcard arrows: two or more of these in a row (`::`, `==`, `=-`, `>>`, `<>`, `;;`…), or one
 *  of the four characters it also takes for one. */
const ARROWS = /[:;=<>-]{2,}|[→←↔―]/;
const DOLLAR = /\\?\$/;

const anyOf = (...parts: RegExp[]): RegExp => new RegExp(parts.map((p) => p.source).join('|'), 'g');
const EQUATIONS = anyOf(/\\\$/, BLOCK_EQUATION, INLINE_EQUATION);
const NOT_FOR_THE_PARSER = anyOf(
  BLOCK_EQUATION,
  INLINE_EQUATION,
  LINK_TARGET,
  NO_LINK,
  WEB_ADDRESS,
  DOUBLED,
  ARROWS,
  DOLLAR
);

type RichTextElement = RichTextInterface[number];
/** A text element with the link address it can carry, which the SDK's own type leaves out. */
type TextElement = { i: 'm'; text: string; iUrl?: string };

/** Something cut out of a text: the characters, and what they stand for if not themselves. */
interface Cut {
  raw: string;
  latex?: string;
  block?: boolean;
  address?: string;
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

/** A bare address without the punctuation after it: closing brackets it did not open, a full stop, `**`. */
function trimAddress(found: string): string {
  const opener: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };
  const count = (s: string, c: string): number => s.split(c).length;
  let address = found;
  for (;;) {
    const last = address[address.length - 1];
    const unopened = last in opener && count(address, last) > count(address, opener[last]);
    if (!unopened && !/[.,;:!?'"*_]/.test(last)) return address;
    address = address.slice(0, -1);
  }
}

/** Replace what `pattern` finds in `text` by placeholders; `putBack` restores one element of the result. */
function cutOut(text: string, pattern: RegExp): { text: string; putBack: (el: RichTextElement) => RichTextInterface } {
  let mark = 'XQZ'; // letters only: RemNote's parser drops private-use characters
  while (text.includes(mark)) mark += 'Q';
  const cuts: Cut[] = [];
  const hold = (cut: Cut): string => `${mark}${cuts.push(cut) - 1}ZQX`;
  const placeholder = `${mark}(\\d+)ZQX`;
  const oneBreak = (gap: string, n: string): string => (cuts[Number(n)].block && gap.includes('\n') ? '\n' : gap);

  const held = text
    .replace(pattern, (found: string, ...rest: unknown[]) => {
      const { block, inline, open } = rest[rest.length - 1] as Record<string, string | undefined>;
      if (block !== undefined) return hold({ raw: found, latex: block, block: true });
      if (inline !== undefined) return hold({ raw: found, latex: inline });
      if (open) return open + hold({ raw: found.slice(1) }); // `[` stays, so `[[1]](address)` is still a link
      if (/^\]\(./.test(found)) return found; // a real link's address
      if (found.startsWith('http')) {
        const address = trimAddress(found);
        return hold({ raw: address, address }) + found.slice(address.length);
      }
      return hold({ raw: found });
    })
    // An equation on its own line brings its own space: one line break on each side, not a blank line.
    .replace(new RegExp(`\\s+(?=${placeholder})`, 'g'), (gap, n) => oneBreak(gap, n))
    .replace(new RegExp(`(${placeholder})(\\s+)`, 'g'), (_, p, n, gap) => p + oneBreak(gap, n));

  const rawAgain = (s: string): string => s.replace(new RegExp(placeholder, 'g'), (_, n) => cuts[Number(n)].raw);

  const putBack = (el: RichTextElement): RichTextInterface => {
    const prose = typeof el === 'string' || (el.i === 'm' && !el.q && !el.code);
    // Outside prose (a link's address, an image's title, code) only the characters matter.
    const format =
      typeof el === 'string'
        ? undefined
        : (Object.fromEntries(
            Object.entries(el).map(([k, v]) => [k, typeof v === 'string' && !(prose && k === 'text') ? rawAgain(v) : v])
          ) as TextElement);
    if (!prose) return [format as RichTextElement];

    const out: RichTextInterface = [];
    const push = (text: string, iUrl = format?.iUrl): void => {
      if (!text) return;
      out.push(iUrl || format ? ({ ...(format ?? { i: 'm' }), ...(iUrl ? { iUrl } : {}), text } as RichTextElement) : text);
    };
    let run = '';
    // Splitting on one capture group alternates text and cut numbers.
    (typeof el === 'string' ? el : el.text).split(new RegExp(placeholder)).forEach((part, i) => {
      const cut = i % 2 ? cuts[Number(part)] : undefined;
      if (cut?.latex === undefined && !cut?.address) {
        run += cut ? cut.raw : part;
        return;
      }
      push(run);
      run = '';
      if (cut.latex !== undefined) out.push({ i: 'x', text: tidyLatex(cut.latex), ...(cut.block ? { block: true } : {}) });
      else push(cut.raw, format?.iUrl ?? cut.address);
    });
    push(run);
    return out;
  };
  return { text: held, putBack };
}

/** A highlight, summary or whole-paper note as rich text: Markdown, with its equations as RemNote LaTeX. */
export async function paperText(plugin: RNPlugin, text: string): Promise<RichTextInterface> {
  const cut = cutOut(text.trim(), NOT_FOR_THE_PARSER);
  return (await plugin.richText.parseFromMarkdown(cut.text)).flatMap(cut.putBack);
}

/** A note on a highlight: as it was typed, but with its equations as RemNote LaTeX. */
export function paperNoteText(note: string): RichTextInterface {
  const cut = cutOut(note, EQUATIONS);
  return cut.putBack(cut.text);
}

const PAPER_TEXT: HighlightText = { body: paperText, note: paperNoteText };

// ───────────────────────── Plan ─────────────────────────

/** A paper as the sync hands it over: its source, its citekey, and the highlights the tag filter lets through. */
export interface PaperSource {
  source: ReadwiseSource;
  citekey: string;
  eligible: ReadwiseHighlight[];
}

/** What there is to add to one paper's page. One row per PAGE: a paper uploaded twice is two sources. */
export interface PaperEntry {
  /** `pa:<page id>`; selectable ids are `pa:<page id>:<highlight id>`, `…:summary` and `…:note:<source id>`. */
  id: string;
  /** The page's name: the paper's citekey as it is now. */
  name: string;
  title: string;
  /** Undefined when the heading was moved out of `Zotero/Items`; it is still written to, where it is. */
  page?: PluginRem;
  /** The tagged headings that hold this paper's memory, oldest first (the one written to). None yet → []. */
  headings: PluginRem[];
  bookIds: number[];
  summary?: string;
  notes: { bookId: number; text: string }[];
  highlights: ReadwiseHighlight[];
  /** Ledger entries for what is on the page already although the heading's own ledger lacks them. */
  found: string[];
}

/** A paper with highlights to copy but no page yet. */
export interface WaitingPaper {
  citekey: string;
  title: string;
  highlights: number;
}

export interface PapersPlan {
  toAddPapers: PaperEntry[];
  papersWaiting: WaitingPaper[];
  /** RemNote found no `Zotero/Items`, so every paper waits. */
  paperItemsMissing: boolean;
  /** Names of the pages that have everything. */
  papersInSync: { id: string; name: string }[];
  /** Headings and bullets an interrupted apply left directly under `Readwise/`, never moved to their page. */
  paperLeftovers: number;
}

export const PAPER_POWERUP_MISSING =
  'Readwise Paper Highlights powerup is not registered — reload the plugin (toggle it off/on in Settings → ' +
  'Plugins → Build) and try again.';

const oldestFirst = (a: PluginRem, b: PluginRem): number => a.createdAt - b.createdAt;

/** A rem's own text, read locally: ~1,600 page names would otherwise cost a host call each. An equation reads
 *  as it is written in a citekey (`…$p$Type2018`); references resolve to nothing. */
const plainText = (rt: RichTextInterface | undefined): string =>
  (rt ?? [])
    .map((el) => (typeof el === 'string' ? el : el.i === 'x' ? `$${el.text}$` : el.i === 'm' ? el.text : ''))
    .join('');

const isHeading = (rem: PluginRem): boolean => nameKey(plainText(rem.text)) === PAPER.heading;
const isSummaryOrNote = (rem: PluginRem): boolean =>
  [PAPER.summaryLabel, PAPER.noteLabel].some((label) => plainText(rem.text).startsWith(label));

/** One of a heading's two hidden id lists. Read STRICTLY, like a source doc's ledger (one retry, then throw):
 *  a failed read must never pass for an empty list. */
async function readIds(heading: PluginRem, slot: string, log?: SyncLog): Promise<Set<string>> {
  const read = async (): Promise<Set<string>> =>
    parseLedger((await heading.getPowerupProperty(PAPER_POWERUP, slot)) ?? '', log);
  try {
    return await read();
  } catch {
    await sleepMs(250);
    return read();
  }
}

const readAll = async (headings: PluginRem[], slot: string, log?: SyncLog): Promise<Set<string>> =>
  new Set((await Promise.all(headings.map((h) => readIds(h, slot, log)))).flatMap((ids) => [...ids]));

/** What a page holds already, wherever on it: the Readwise ids in its 📌 links, and the start of every
 *  bullet's text (a summary or a note has no link to know it by). */
function whatIsOn(rems: PluginRem[]): { ids: Set<string>; openings: Set<string> } {
  const ids = new Set<string>();
  const openings = new Set<string>();
  for (const rem of rems) {
    for (const [, id] of JSON.stringify([rem.text, rem.backText]).matchAll(/readwise\.io\/open\/(\d+)/g)) ids.add(id);
    openings.add(opening(plainText(rem.text)));
  }
  return { ids, openings };
}
/** The first letters and digits of a text: the same before and after the Markdown parser. */
const opening = (text: string): string =>
  text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 60);

/** Match each paper to its page and list what is new there. Read-only. */
export async function planPapers(
  plugin: RNPlugin,
  papers: PaperSource[],
  /** The test suite's stand-in for `Zotero/Items`. */
  testItems?: PluginRem,
  log?: SyncLog
): Promise<PapersPlan> {
  const plan: PapersPlan = {
    toAddPapers: [],
    papersWaiting: [],
    paperItemsMissing: false,
    papersInSync: [],
    paperLeftovers: 0,
  };
  if (!papers.length) return plan;
  // Unregistered, every hidden slot reads as empty: all that was ever copied would be offered again.
  const powerup = await findPowerup(plugin, PAPER_POWERUP);
  if (!powerup) {
    log?.log('plan', `ERROR (precondition): ${PAPER_POWERUP_MISSING}`);
    throw new Error(`${PAPER_POWERUP_MISSING} Nothing was compared.`);
  }

  /** The rem of this name in this place. RemNote looks a name up by a stored key, which a move can leave out of
   *  date, and then answers a rem that is somewhere else (seen in the test account, 2026-12-23). */
  const inPlace = async (name: string, parent: string | null): Promise<PluginRem | undefined> => {
    const rem = await plugin.rem.findByName([name], parent);
    return rem && (rem.parent ?? null) === parent ? rem : undefined;
  };
  const zotero = testItems ? undefined : await inPlace(PAPER.root, null);
  const items = testItems ?? (zotero && (await inPlace(PAPER.items, zotero._id)));
  plan.paperItemsMissing = !items;
  const pages = new Map<string, PluginRem>();
  const pageByName = new Map<string, PluginRem>(); // the oldest of several, as Remzot has it
  for (const page of [...((await items?.getChildrenRem()) ?? [])].sort(oldestFirst)) {
    pages.set(page._id, page);
    const name = nameKey(plainText(page.text));
    if (!pageByName.has(name)) pageByName.set(name, page);
  }
  /** The page a heading is on, however deep; undefined when it was moved out of `Zotero/Items`. */
  const pageOf = async (heading: PluginRem): Promise<PluginRem | undefined> => {
    let at: PluginRem | undefined = heading;
    while (at && !pages.has(at.parent ?? '')) at = await at.getParentRem();
    return at && pages.get(at.parent as string);
  };

  // Which heading holds which source, and which page. Its ids come first, the page's name second: the page
  // is renamed when the citekey changes, while the link in Reader keeps the old one.
  const headingsOfBook = new Map<string, PluginRem[]>();
  const headingsOfPage = new Map<string, PluginRem[]>();
  const add = (map: Map<string, PluginRem[]>, key: string, heading: PluginRem): void => {
    map.set(key, [...(map.get(key) ?? []), heading]);
  };
  const readwise = await plugin.rem.findByName([HIERARCHY.root], null);
  plan.paperLeftovers = ((await readwise?.getChildrenRem()) ?? []).filter(
    (rem) => isHeading(rem) || isSummaryOrNote(rem) || whatIsOn([rem]).ids.size > 0
  ).length;
  for (const heading of (await powerup.taggedRem()).sort(oldestFirst)) {
    if (heading.parent === readwise?._id) continue; // a leftover: its paper starts afresh
    for (const id of await readIds(heading, PAPER_SLOTS.bookIds, log)) add(headingsOfBook, id, heading);
    const page = await pageOf(heading);
    if (page) add(headingsOfPage, page._id, heading);
  }

  interface Target {
    entry: PaperEntry;
    ledger: Set<string>;
    /** What the page holds. Read only when a paper has something its ledger does not know. */
    onPage?: ReturnType<typeof whatIsOn>;
  }
  const targets = new Map<string, Target>();
  for (const { source, citekey, eligible } of papers) {
    const own = headingsOfBook.get(String(source.user_book_id)) ?? [];
    const page = own.length ? await pageOf(own[0]) : pageByName.get(nameKey(citekey));
    const title = (source.title ?? '').trim();
    if (!page && !own.length) {
      plan.papersWaiting.push({ citekey, title, highlights: eligible.length });
      continue;
    }
    const key = page?._id ?? own[0]._id;
    let target = targets.get(key);
    if (!target) {
      const headings = [...new Map([...own, ...(headingsOfPage.get(key) ?? [])].map((h) => [h._id, h])).values()];
      target = {
        entry: {
          id: `pa:${key}`,
          name: page ? plainText(page.text).trim() : citekey,
          title,
          page,
          headings: headings.sort(oldestFirst),
          bookIds: [],
          notes: [],
          highlights: [],
          found: [],
        },
        ledger: await readAll(headings, PAPER_SLOTS.syncedHighlightIds, log),
      };
      targets.set(key, target);
    }
    const { entry, ledger } = target;
    entry.bookIds.push(source.user_book_id);

    const highlights = eligible.filter((h) => !ledger.has(String(h.id)));
    const summary = ledger.has(PAPER_SUMMARY_MARK) || entry.summary ? '' : (source.summary ?? '').trim();
    const note = ledger.has(paperNoteMark(source.user_book_id)) ? '' : (source.document_note ?? '').trim();
    if (!highlights.length && !summary && !note) continue;

    // Not in the ledger, but perhaps on the page all the same: the heading was deleted after its bullets
    // were moved elsewhere, or an apply was cut off before it could write the ledger.
    target.onPage ??= whatIsOn(await (page ?? own[0]).getDescendants());
    const { ids, openings } = target.onPage;
    for (const h of highlights) ids.has(String(h.id)) ? entry.found.push(String(h.id)) : entry.highlights.push(h);
    if (summary) {
      if (openings.has(opening(PAPER.summaryLabel + summary))) entry.found.push(PAPER_SUMMARY_MARK);
      else entry.summary = summary;
    }
    if (note) {
      if (openings.has(opening(PAPER.noteLabel + note))) entry.found.push(paperNoteMark(source.user_book_id));
      else entry.notes.push({ bookId: source.user_book_id, text: note });
    }
    await yieldToHost();
  }

  for (const { entry } of targets.values()) {
    if (entry.highlights.length || entry.summary || entry.notes.length) plan.toAddPapers.push(entry);
    else plan.papersInSync.push({ id: `k:${entry.id}`, name: entry.name });
  }
  log?.log(
    'plan',
    `Papers: ${papers.length} with highlights to copy — ${plan.toAddPapers.length} page(s) to add to ` +
      `(${plan.toAddPapers.reduce((n, e) => n + e.highlights.length, 0)} highlight(s)), ${plan.papersInSync.length} in sync, ` +
      `${plan.papersWaiting.length} waiting for a page under ${PAPER.root}/${PAPER.items}` +
      `${items ? '' : ' (which RemNote did not find)'}, ${plan.paperLeftovers} leftover(s) under ${HIERARCHY.root}.`
  );
  for (const w of plan.papersWaiting) log?.log('plan', `  waiting: ${w.citekey} (${w.highlights} highlight(s))`);
  return plan;
}

// ───────────────────────── Apply ─────────────────────────

/** The ticked parts of one paper's row. */
export interface PaperSelection {
  entry: PaperEntry;
  highlightIds: Set<number>;
  summary: boolean;
  /** Sources whose whole-paper note is ticked. */
  noteBookIds: Set<number>;
}

/** Add a "Summary: …" or "Note: …" bullet. */
async function addLabelled(
  plugin: RNPlugin,
  parent: PluginRem,
  position: number,
  label: string,
  text: string
): Promise<PluginRem> {
  const body = await paperText(plugin, text);
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error('createRem returned undefined for a summary or note');
  try {
    await rem.setParent(parent, position);
    await rem.setText([label, ...body]);
  } catch (err) {
    await discard([rem]);
    throw err;
  }
  return rem;
}

/** Write a heading's hidden id lists, retrying once. */
async function remember(heading: PluginRem, bookIds: Set<string>, ledger: Set<string>): Promise<void> {
  for (const [slot, ids] of [
    [PAPER_SLOTS.bookIds, bookIds],
    [PAPER_SLOTS.syncedHighlightIds, ledger],
  ] as const) {
    const write = (): Promise<void> => heading.setPowerupProperty(PAPER_POWERUP, slot, serializeLedger(ids));
    try {
      await write();
    } catch {
      await sleepMs(250);
      await write();
    }
  }
}

/** Move a finished rem out of `Readwise/` to its place, and make sure that it went: into a rem that no longer
 *  exists, RemNote moves nothing and reports nothing; and a call can fail after the move went through. */
async function moveTo(plugin: RNPlugin, rem: PluginRem, parent: PluginRem, position: number): Promise<void> {
  let why: unknown;
  await rem.setParent(parent, position).catch((err) => {
    why = err;
  });
  if ((await plugin.rem.findOne(rem._id))?.parent !== parent._id)
    throw why ?? new Error('RemNote did not move it to the page');
}

/** Sanctioned delete #5 of 5 (see the Delete-scope design note): what a failed row built under `Readwise/`,
 *  never moved to a page. One by one, bullets before their heading: a single `remove()` of a big heading
 *  makes RemNote ask for a typed "delete", which a plugin cannot answer. Best effort. */
async function discard(rems: PluginRem[]): Promise<void> {
  for (const rem of rems) await rem.remove().catch(() => undefined);
}

/** Copy the ticked parts of one row to the paper's page. Throws when the row as a whole failed; `failed`
 *  counts single highlights (or a summary, or a note) that did, which the next sync offers again. */
export async function applyPaper(
  plugin: RNPlugin,
  { entry, highlightIds, summary, noteBookIds }: PaperSelection,
  look: HighlightLook,
  log?: SyncLog
): Promise<{ added: number; failed: number }> {
  // Everything is read again: the page may have changed since the preview, or a first try got half-way.
  const page = entry.page && (await plugin.rem.findOne(entry.page._id));
  const tagged: PluginRem[] = [];
  for (const h of entry.headings) {
    const now = await plugin.rem.findOne(h._id);
    if (now && (await now.hasPowerup(PAPER_POWERUP))) tagged.push(now);
  }
  const place = page ?? tagged[0];
  if (!place) throw new Error('its page is gone — press Refresh');
  const rems = await place.getDescendants();
  if (page && !tagged.length)
    for (const rem of rems)
      if (rem.parent === page._id && isHeading(rem) && (await rem.hasPowerup(PAPER_POWERUP))) tagged.push(rem);
  /** The heading to write to: the paper's own, else an untagged one of that name, which is taken over. */
  const existing = tagged[0] ?? (page && rems.find((rem) => rem.parent === page._id && isHeading(rem)));

  const bookIds = await readAll(tagged, PAPER_SLOTS.bookIds, log);
  for (const id of entry.bookIds) bookIds.add(String(id));
  const ledger = await readAll(tagged, PAPER_SLOTS.syncedHighlightIds, log);
  for (const mark of entry.found) ledger.add(mark);
  const onPage = whatIsOn(rems).ids;

  /** One bullet to write; `top` = above the highlights. */
  interface Bullet {
    mark: string;
    top?: 'summary' | 'note';
    make: (parent: PluginRem, position: number) => Promise<PluginRem>;
  }
  const bullets: Bullet[] = [];
  const text = entry.summary;
  if (summary && text)
    bullets.push({
      mark: PAPER_SUMMARY_MARK,
      top: 'summary',
      make: (parent, at) => addLabelled(plugin, parent, at, PAPER.summaryLabel, text),
    });
  for (const n of entry.notes)
    if (noteBookIds.has(n.bookId))
      bullets.push({
        mark: paperNoteMark(n.bookId),
        top: 'note',
        make: (parent, at) => addLabelled(plugin, parent, at, PAPER.noteLabel, n.text),
      });
  for (const h of entry.highlights)
    if (highlightIds.has(h.id)) {
      if (onPage.has(String(h.id))) ledger.add(String(h.id));
      else
        bullets.push({
          mark: String(h.id),
          make: (parent, at) => addHighlight(plugin, parent, h, look, at, log, PAPER_TEXT),
        });
    }
  const todo = bullets.filter((b) => !ledger.has(b.mark));
  if (!todo.length && !existing) return { added: 0, failed: 0 };

  const readwise = await ensureRoot(plugin);
  const heading = existing ?? (await plugin.rem.createRem());
  if (!heading) throw new Error('createRem returned undefined for the heading');
  const made: PluginRem[] = [];
  let failed = 0;
  /** Write the bullets, each at its place under the heading. */
  const writeAll = async (): Promise<void> => {
    const there = await heading.getChildrenRem();
    let end = there.length;
    const firstOther = there.findIndex((rem) => !isSummaryOrNote(rem));
    let top = firstOther < 0 ? there.length : firstOther;
    for (const bullet of todo) {
      const at = bullet.top === 'summary' ? 0 : bullet.top ? top : end;
      try {
        // On a heading that is on the page already, a bullet is finished under `Readwise/` first.
        const rem = await bullet.make(existing ? readwise : heading, existing ? 0 : at);
        if (existing)
          await moveTo(plugin, rem, heading, at).catch(async (err) => {
            await discard([rem]);
            throw err;
          });
        made.push(rem);
        ledger.add(bullet.mark);
        end += 1;
        if (bullet.top) top += 1;
      } catch (err) {
        failed += 1;
        log?.log('apply', `  ${bullet.top ?? 'highlight'} ${bullet.mark} failed (will retry next run): ${errMsg(err)}`);
      }
      await yieldToHost();
    }
  };

  if (existing) {
    // Tagged before anything is written to it, so whatever lands under it is under a heading we know.
    if (!tagged.length) {
      log?.log('apply', `  ${entry.name}: using the "${PAPER.heading}" heading that is on the page already.`);
      await existing.addPowerup(PAPER_POWERUP);
      await remember(existing, bookIds, ledger);
    }
    await writeAll();
    // If this fails, nothing is copied twice: the next preview finds the bullets by their 📌 links.
    await remember(existing, bookIds, ledger);
    return { added: made.length, failed };
  }

  try {
    await heading.setParent(readwise, (await readwise.getChildrenRem()).length);
    await heading.setText([PAPER.heading]);
    await heading.addPowerup(PAPER_POWERUP);
    await heading.setFontSize('H3');
    await writeAll();
    if (!made.length) throw new Error('nothing could be written');
    await remember(heading, bookIds, ledger);
    // The very end of the page (`place`: without a heading, that is what it is), below everything there.
    await moveTo(plugin, heading, place, (await place.getChildrenRem()).length);
  } catch (err) {
    await discard([...made, heading]);
    throw err;
  }
  return { added: made.length, failed };
}
