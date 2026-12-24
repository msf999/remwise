/** Zotero papers: copy a paper's Readwise highlights onto the page Remzot made for it, instead of giving it a
 *  document under `Readwise/Sources` (REMINDERS.md R-025, 2026-12-23).
 *
 *  - A paper is a source whose link carries `#citekey=<citekey>`: Zotwise uploads it to Reader like that.
 *  - Its page is the one named exactly like the citekey, directly under `Zotero/Items`. No such page → the
 *    paper waits: Remzot makes these pages, never this plugin.
 *  - Its highlights go under a "Readwise Highlights" heading at the end of that page, with Reader's summary
 *    and the whole-paper note on top. The heading carries `PAPER_POWERUP`, whose hidden slots remember the
 *    paper's Readwise sources and what was copied, so a renamed page or a second upload is still recognised.
 *  - Every bullet ends in a 📌 link of its own, and is known by it wherever on the page it is.
 *  - Once the paper is archived in Reader, the heading (not the page) is made Incremental, if that option is on
 *    (mo, 2026-12-24). This file says which headings are due; `sync.ts` does it.
 *
 *  Add-only, like the rest of the sync. The plugin may delete only under `Readwise/`, so nothing is ever
 *  built on a paper's page: a new heading, or a new bullet for a heading that is there already, is finished
 *  under `Readwise/` and then moved in. Whatever fails before that can be deleted again. */
import type { PluginRem, RNPlugin, RichTextInterface } from '@remnote/plugin-sdk';
import {
  HIERARCHY,
  PAPER,
  PAPER_INCREMENTAL_MARK,
  PAPER_POWERUP,
  PAPER_SLOTS,
  PAPER_SUMMARY_MARK,
  paperNoteMark,
} from './consts';
import type { SyncLog } from './log';
import {
  addHighlight,
  type DoneState,
  ensureRoot,
  errMsg,
  findPowerup,
  type HighlightLook,
  isStructuralRem,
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
// The pages Zotwise uploads have no bold, italics or code, and Reader hands their text on as it is. So in a
// paper every character stands for itself (a list keeps the dashes or numbers it comes with), except in an
// equation (`$…$`, or `$$…$$` on its own line), a link and a picture. RemNote's Markdown parser would find
// syntax in the rest: "N*→O*" loses its stars, "E=-1.5 eV" becomes a flashcard, "((b) and (c))" a reference to
// a rem it creates. A paper's text therefore never goes through it. (Checked on the text of mo's 811 converted
// papers, 2026-12-24.) Papers only: an ordinary article is parsed as it always was.

/** `$$…$$`, with no blank line in it, and the equation's number after it, as Zotwise writes it: "$$x=1$$ (2a)". */
const DISPLAY =
  /\$\$(?!\s)(?<display>(?:(?!\n[^\S\n]*\n)(?:\\[^]|\$(?!\$)|[^\\$]))*?(?:\\[^]|[^\\$\s]))\$\$(?:[ \t]*(?<number>\([A-Za-z.]*\d[\w.'-]*\)(?:, \([A-Za-z.]*\d[\w.'-]*\))*)(?=[ \t]*(?:\n|$)))?/;
/** `$…$` on one line. A space just inside a dollar sign means money, not an equation; so do two amounts
 *  ("$5-$10"). A digit after the closing sign is fine otherwise ("$\sim$10 nm", "$80 \%$[64]"). */
const INLINE = /\$(?![\s$])(?!\d[^$\n\\^_{}=]*\$\d)(?<inline>(?:\\.|[^$\\\n])*?(?:\\.|[^$\\\s]))\$/;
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

/** Text that links to an address, as RemNote's own parser makes it. (The SDK's type leaves `iUrl` out.) */
const link = (address: string, text: string): RichTextElement =>
  ({ i: 'm', iUrl: address, text }) as RichTextElement;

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
    if (!chunk) return;
    if (typeof last === 'string') out[out.length - 1] = last + chunk;
    else out.push(chunk);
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

// ───────────────────────── What is on a page ─────────────────────────

const oldestFirst = (a: PluginRem, b: PluginRem): number => a.createdAt - b.createdAt;

/** A rem's own text, read locally: ~1,600 page names would otherwise cost a host call each. An equation reads
 *  as it is written in a citekey (`…$p$Type2018`); references resolve to nothing. */
const plainText = (rt: RichTextInterface | undefined): string =>
  (rt ?? [])
    .map((el) => (typeof el === 'string' ? el : el.i === 'x' ? `$${el.text}$` : el.i === 'm' ? el.text : ''))
    .join('');

/** A rem's name where it has to match exactly; undefined for a flashcard, and for a text with a reference or
 *  a picture in it, which is more than its letters. */
function exactName(rem: PluginRem): string | undefined {
  const text = rem.text ?? [];
  if (rem.backText?.length || text.some((el) => typeof el === 'object' && el.i !== 'm' && el.i !== 'x')) return undefined;
  return plainText(text).normalize('NFC').trim();
}
const isHeading = (rem: PluginRem): boolean => exactName(rem) === PAPER.heading;
const isStaging = (rem: PluginRem | undefined): boolean => !!rem && exactName(rem) === PAPER.staging;

type Label = 'summary' | 'note';
/** Where a bullet's 📌 leads: to the highlight in Readwise, or, for a summary or a note, to the source's page
 *  there (the ending is only for us: Readwise ignores it). */
const highlightPin = (id: number): string => `https://readwise.io/open/${id}`;
const labelPin = (bookId: number, label: Label): string => `https://readwise.io/bookreview/${bookId}#${label}`;
const PIN = /^https:\/\/readwise\.io\/(?:open\/(?<highlight>\d+)|bookreview\/(?<book>\d+)#(?<label>summary|note))$/;

/** The 📌 links in a rem. Only those: an address that was typed or pasted into a note is none. */
function pinsIn(rem: PluginRem): Record<string, string | undefined>[] {
  const pins = [];
  for (const el of [...(rem.text ?? []), ...(rem.backText ?? [])]) {
    if (typeof el === 'string' || el.i !== 'm' || !el.text.includes('📌')) continue;
    const pin = PIN.exec((el as { iUrl?: string }).iUrl ?? '')?.groups;
    if (pin) pins.push(pin);
  }
  return pins;
}
/** Ledger entries for what is among `rems` already, by the 📌 links: any highlight, and the summary and notes of
 *  these sources. */
const marksOn = (rems: PluginRem[], bookIds: number[]): Set<string> =>
  new Set(
    rems.flatMap(pinsIn).flatMap(({ highlight, book, label }) => {
      if (highlight) return [highlight];
      if (!bookIds.includes(Number(book))) return [];
      return [label === 'note' ? paperNoteMark(Number(book)) : PAPER_SUMMARY_MARK];
    })
  );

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

// ───────────────────────── Plan ─────────────────────────

/** A paper as the sync hands it over: its source, its citekey, and the highlights the tag filter lets through. */
export interface PaperSource {
  source: ReadwiseSource;
  /** '' when its link has none any more, and only a heading still knows it for a paper. */
  citekey: string;
  eligible: ReadwiseHighlight[];
  /** Whether it is archived in Reader. Left out when this run makes nothing Incremental. */
  state?: DoneState;
}

/** Archived in Reader, and no other upload of it still being read. One that is gone from there doesn't count. */
const isArchived = (papers: PaperSource[]): boolean =>
  papers.some((p) => p.state === 'archived') && papers.every((p) => p.state === 'archived' || p.state === 'no-signal');

/** A tagged heading, and the Readwise sources it remembers. */
export interface PaperHeading {
  rem: PluginRem;
  bookIds: Set<string>;
}

/** What there is to add under one heading. One row per HEADING: a paper uploaded twice is two sources. */
export interface PaperEntry {
  /** `pa:<id of the heading, or of the page that has none yet>`; selectable ids are `…:<highlight id>`,
   *  `…:summary` and `…:note:<source id>`. */
  id: string;
  /** The page's name: the paper's citekey as it is now. */
  name: string;
  title: string;
  /** What the heading is under now, when that is not a page in `Zotero/Items`. It is written to where it is. */
  place?: string;
  /** The heading to write under, or the page that has none yet, as the preview saw it. */
  home: PluginRem;
  /** The page in `Zotero/Items`, however deep the heading is on it; undefined when it was moved out. */
  page?: PluginRem;
  /** The tagged headings that hold this paper's memory, `home` first. None yet → []. */
  headings: PluginRem[];
  bookIds: number[];
  summary?: { bookId: number; text: string };
  notes: { bookId: number; text: string }[];
  highlights: ReadwiseHighlight[];
  /** Ledger entries for what is on the page already although the heading's own ledger lacks them. */
  found: string[];
  /** The heading this row makes is made Incremental too. (For one that is there already: `papersToEnrol`.) */
  makeIncremental: boolean;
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
  /** Papers that have everything. */
  papersInSync: PaperEntry[];
  /** Papers, with or without something to add, whose heading (`home`) is due to be made Incremental. */
  papersToEnrol: PaperEntry[];
  /** Headings and bullets an interrupted apply left in the staging bullet, never moved to their page. */
  paperLeftovers: number;
}

export const noPapers = (): PapersPlan => ({
  toAddPapers: [],
  papersWaiting: [],
  paperItemsMissing: false,
  papersInSync: [],
  papersToEnrol: [],
  paperLeftovers: 0,
});

export const PAPER_POWERUP_MISSING =
  'Readwise Paper Highlights powerup is not registered — reload the plugin (toggle it off/on in Settings → ' +
  'Plugins → Build) and try again.';

/** Every heading that holds a paper's highlights, oldest first. Throws when that can't be told: unregistered,
 *  every hidden slot reads as empty, and all that was ever copied would be offered again. */
export async function readPaperHeadings(plugin: RNPlugin, log?: SyncLog): Promise<PaperHeading[]> {
  const powerup = await findPowerup(plugin, PAPER_POWERUP);
  if (!powerup) throw new Error(PAPER_POWERUP_MISSING);
  const headings: PaperHeading[] = [];
  for (const rem of (await powerup.taggedRem()).sort(oldestFirst))
    headings.push({ rem, bookIds: await readIds(rem, PAPER_SLOTS.bookIds, log) });
  return headings;
}

/** Match each paper to its heading or page and list what is new there. Read-only. */
export async function planPapers(
  plugin: RNPlugin,
  papers: PaperSource[],
  headings: PaperHeading[],
  /** The test suite's stand-in for `Zotero/Items`. */
  testItems?: PluginRem,
  log?: SyncLog
): Promise<PapersPlan> {
  const plan = noPapers();
  if (!papers.length) return plan;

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
    const name = exactName(page);
    if (name && !pageByName.has(name)) pageByName.set(name, page);
  }
  /** The page a heading is on, however deep. */
  const pageOf = async (heading: PluginRem): Promise<PluginRem | undefined> => {
    let at: PluginRem | undefined = heading;
    while (at && !pages.has(at.parent ?? '')) at = await at.getParentRem();
    return at && pages.get(at.parent as string);
  };

  const readwise = await plugin.rem.findByName([HIERARCHY.root], null);
  const staging = (await readwise?.getChildrenRem())?.find(isStaging);
  plan.paperLeftovers = (await staging?.getChildrenRem())?.length ?? 0;

  const headingsOfBook = new Map<string, PluginRem[]>();
  const headingOfPage = new Map<string, PluginRem>(); // the oldest one DIRECTLY on it: deeper down is another page's
  for (const { rem, bookIds } of headings) {
    const page = pages.get(rem.parent ?? '');
    if (page && !headingOfPage.has(page._id)) headingOfPage.set(page._id, rem);
    if (!page && isStaging(await rem.getParentRem())) continue; // a leftover: its paper starts afresh
    for (const id of bookIds) headingsOfBook.set(id, [...(headingsOfBook.get(id) ?? []), rem]);
  }

  // Which heading each paper belongs to. The headings' memory comes first, the page's name second: the page is
  // renamed when the citekey changes, while the link in Reader keeps the old one.
  const rows = new Map<string, { home: PluginRem; heading?: PluginRem; papers: PaperSource[] }>();
  for (const paper of papers) {
    const { source, citekey, eligible } = paper;
    const [own] = headingsOfBook.get(String(source.user_book_id)) ?? [];
    const page = own ? undefined : pageByName.get(citekey.normalize('NFC').trim());
    const heading = own ?? (page && headingOfPage.get(page._id));
    const home = heading ?? page;
    if (!home) {
      const title = (source.title ?? '').trim();
      plan.papersWaiting.push({ citekey: citekey || title, title, highlights: eligible.length });
      continue;
    }
    const row = rows.get(home._id) ?? { home, heading, papers: [] };
    row.papers.push(paper);
    rows.set(home._id, row);
  }

  for (const { home, heading, papers: sources } of rows.values()) {
    const directly = heading ? pages.get(heading.parent ?? '') : home;
    const title = (sources[0].source.title ?? '').trim();
    const bookIds = sources.map((p) => p.source.user_book_id);
    const holders = heading ? [heading, ...bookIds.flatMap((id) => headingsOfBook.get(String(id)) ?? [])] : [];
    const entry: PaperEntry = {
      id: `pa:${home._id}`,
      name: directly ? plainText(directly.text).trim() : sources[0].citekey || title,
      title,
      place: directly ? undefined : plainText((await heading?.getParentRem())?.text).trim() || '(no name)',
      home,
      page: directly ?? (await pageOf(home)),
      headings: [...new Map(holders.map((h) => [h._id, h])).values()],
      bookIds,
      notes: [],
      highlights: [],
      found: [],
      makeIncremental: false,
    };
    const ledger = await readAll(entry.headings, PAPER_SLOTS.syncedHighlightIds, log);

    let onPage: Set<string> | undefined;
    /** Copied already? What the ledger does not know may be on the page all the same: the heading was deleted
     *  after its bullets were moved elsewhere, or an apply was cut off before it could write the ledger. */
    const isCopied = async (mark: string): Promise<boolean> => {
      if (ledger.has(mark)) return true;
      onPage ??= marksOn(await (entry.page ?? home).getDescendants(), bookIds);
      if (!onPage.has(mark)) return false;
      entry.found.push(mark);
      return true;
    };
    for (const { source, eligible } of sources) {
      const bookId = source.user_book_id;
      const summary = (source.summary ?? '').trim();
      const note = (source.document_note ?? '').trim();
      if (summary && !entry.summary && !(await isCopied(PAPER_SUMMARY_MARK))) entry.summary = { bookId, text: summary };
      if (note && !(await isCopied(paperNoteMark(bookId)))) entry.notes.push({ bookId, text: note });
      for (const h of eligible) if (!(await isCopied(String(h.id)))) entry.highlights.push(h);
    }
    if (isArchived(sources) && !ledger.has(PAPER_INCREMENTAL_MARK)) {
      if (heading) plan.papersToEnrol.push(entry);
      else entry.makeIncremental = true;
    }
    if (entry.highlights.length || entry.summary || entry.notes.length) plan.toAddPapers.push(entry);
    else plan.papersInSync.push(entry);
    await yieldToHost();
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
  label: Label,
  { bookId, text }: { bookId: number; text: string }
): Promise<PluginRem> {
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error(`createRem returned undefined for a ${label}`);
  try {
    await rem.setParent(parent, position);
    await rem.setText([PAPER.labels[label], ...paperText(text), ' ', link(labelPin(bookId, label), '📌')]);
  } catch (err) {
    await discard([rem]);
    throw err;
  }
  return rem;
}

/** Write one of a heading's hidden id lists, retrying once. This also tags it: a slot can't be there without its
 *  powerup. */
async function writeIds(heading: PluginRem, slot: string, ids: Set<string>): Promise<void> {
  const write = (): Promise<void> => heading.setPowerupProperty(PAPER_POWERUP, slot, serializeLedger(ids));
  try {
    await write();
  } catch {
    await sleepMs(250);
    await write();
  }
}

async function remember(heading: PluginRem, bookIds: Set<string>, ledger: Set<string>): Promise<void> {
  await writeIds(heading, PAPER_SLOTS.bookIds, bookIds);
  await writeIds(heading, PAPER_SLOTS.syncedHighlightIds, ledger);
}

/** Record on a heading that it was made Incremental. */
export async function rememberIncremental(heading: PluginRem, log?: SyncLog): Promise<void> {
  const ledger = await readIds(heading, PAPER_SLOTS.syncedHighlightIds, log);
  await writeIds(heading, PAPER_SLOTS.syncedHighlightIds, ledger.add(PAPER_INCREMENTAL_MARK));
}

/** Move a finished rem out of `Readwise/` to its place, and make sure that it went: into a rem that no longer
 *  exists, RemNote moves nothing and reports nothing; and a call can fail after the move went through. */
async function moveTo(plugin: RNPlugin, rem: PluginRem, parent: PluginRem, position: number): Promise<void> {
  let why: unknown;
  await rem.setParent(parent, position).catch((err) => {
    why = err;
  });
  const isThere = async (): Promise<boolean> => (await plugin.rem.findOne(rem._id))?.parent === parent._id;
  if (await isThere().catch(() => false)) return;
  await sleepMs(250); // looking can fail as well
  if (!(await isThere())) throw why ?? new Error('RemNote did not move it to the page');
}

/** Sanctioned delete #5 of 5 (see the Delete-scope design note): what this plugin built under `Readwise/` and
 *  never moved to a page. One by one, bullets before their heading: a single `remove()` of a big heading
 *  makes RemNote ask for a typed "delete", which a plugin cannot answer. Best effort. */
async function discard(rems: PluginRem[]): Promise<void> {
  for (const rem of rems) await rem.remove().catch(() => undefined);
}

/** Give `build` a bullet under `Readwise/` to build in, and take the bullet away again. Closing the tab in the
 *  middle can leave things in it: under a name that says what they are, and never taken for a paper's own. */
async function withStaging<T>(plugin: RNPlugin, build: (staging: PluginRem) => Promise<T>): Promise<T> {
  const readwise = await ensureRoot(plugin);
  const there = await readwise.getChildrenRem();
  const staging = there.find(isStaging) ?? (await plugin.rem.createRem());
  if (!staging) throw new Error('createRem returned undefined for the staging bullet');
  try {
    if (!there.includes(staging)) {
      await staging.setText([PAPER.staging]); // first: whatever a closed tab leaves has a name then
      await staging.setParent(readwise, there.length);
    }
    return await build(staging);
  } finally {
    const left = await staging.getChildrenRem().catch(() => undefined);
    if (left && !left.length) await discard([staging]);
  }
}

/** Copy the ticked parts of one row to the paper's page. Throws when nothing could be written. `failed` counts
 *  single highlights (or a summary, or a note) that could not be, which the next sync offers again;
 *  `remembered` is false when the heading's memory could not be written (the 📌 links on the page stand in).
 *  `heading` is what they are under now. */
export async function applyPaper(
  plugin: RNPlugin,
  { entry, highlightIds, summary, noteBookIds }: PaperSelection,
  look: HighlightLook,
  log?: SyncLog
): Promise<{ added: number; failed: number; remembered: boolean; heading?: PluginRem }> {
  // Everything is read again, and what the preview showed must still be so: the heading where it was, or the
  // page where it was and under the same name.
  const again = async (rem?: PluginRem): Promise<PluginRem | undefined> => rem && (await plugin.rem.findOne(rem._id));
  const home = await again(entry.home);
  const page = await again(entry.page);
  const headings: PluginRem[] = [];
  for (const h of entry.headings) {
    const now = await again(h);
    if (now && (await now.hasPowerup(PAPER_POWERUP))) headings.push(now);
  }
  const asShown =
    home?.parent === entry.home.parent &&
    (entry.headings.length ? headings[0]?._id === home._id : exactName(home) === exactName(entry.home));
  if (!home || !asShown) throw new Error('its page or heading has changed since the preview — press Refresh');

  // No heading in the preview: perhaps there is one by now, or an untagged one of that name, which is taken over.
  if (page && !headings.length) {
    const named = (await page.getChildrenRem()).filter(isHeading).sort(oldestFirst);
    for (const rem of named) if (await rem.hasPowerup(PAPER_POWERUP)) headings.push(rem);
    if (named.length && !headings.length) {
      log?.log('apply', `  ${entry.name}: using the "${PAPER.heading}" heading that is on the page already.`);
      headings.push(named[0]);
    }
  }
  const [heading] = headings;
  const known = heading ? await readIds(heading, PAPER_SLOTS.bookIds, log) : new Set<string>();
  const bookIds = new Set([...known, ...entry.bookIds.map(String)]);
  const ledger = await readAll(headings, PAPER_SLOTS.syncedHighlightIds, log);
  const onPage = marksOn(await (page ?? home).getDescendants(), entry.bookIds);

  /** One bullet to write. */
  interface Bullet {
    mark: string;
    label?: Label;
    ticked: boolean;
    make: (parent: PluginRem, position: number) => Promise<PluginRem>;
  }
  const labelled = (label: Label, mark: string, ticked: boolean, from: { bookId: number; text: string }): Bullet => ({
    mark,
    label,
    ticked,
    make: (parent, at) => addLabelled(plugin, parent, at, label, from),
  });
  const bullets: Bullet[] = [
    ...(entry.summary ? [labelled('summary', PAPER_SUMMARY_MARK, summary, entry.summary)] : []),
    ...entry.notes.map((n) => labelled('note', paperNoteMark(n.bookId), noteBookIds.has(n.bookId), n)),
    ...entry.highlights.map((h) => ({
      mark: String(h.id),
      ticked: highlightIds.has(h.id),
      make: (parent: PluginRem, at: number) =>
        addHighlight(plugin, parent, { ...h, readwise_url: highlightPin(h.id) }, look, at, log, paperText),
    })),
  ];
  for (const mark of [...entry.found, ...bullets.map((b) => b.mark)]) if (onPage.has(mark)) ledger.add(mark);
  const todo = bullets.filter((b) => b.ticked && !ledger.has(b.mark));

  let added = 0;
  let failed = 0;
  const attempt = async (bullet: Bullet, write: () => Promise<boolean>): Promise<void> => {
    try {
      if (await write()) added += 1;
      ledger.add(bullet.mark);
    } catch (err) {
      failed += 1;
      log?.log('apply', `  ${bullet.label ?? 'highlight'} ${bullet.mark} failed (will retry next run): ${errMsg(err)}`);
    }
    await yieldToHost();
  };

  if (heading) {
    // Its sources first, so that whatever lands under it is under a heading that knows whose it is.
    if (bookIds.size > known.size) await remember(heading, bookIds, ledger);
    if (todo.length)
      await withStaging(plugin, async (staging) => {
        for (const bullet of todo)
          await attempt(bullet, async () => {
            const rem = await bullet.make(staging, 0);
            try {
              // Read for each bullet: another window may be writing here too, or the user moving things about.
              const there = await heading.getChildrenRem();
              if (marksOn(there, entry.bookIds).has(bullet.mark)) {
                await discard([rem]);
                return false;
              }
              const lastLabel = there.map((r) => pinsIn(r).some((pin) => pin.label)).lastIndexOf(true);
              const at = bullet.label === 'summary' ? 0 : bullet.label ? lastLabel + 1 : there.length;
              await moveTo(plugin, rem, heading, at);
              return true;
            } catch (err) {
              await discard([rem]);
              throw err;
            }
          });
      });
    try {
      for (const mark of await readIds(heading, PAPER_SLOTS.syncedHighlightIds, log)) ledger.add(mark);
      await remember(heading, bookIds, ledger);
      return { added, failed, remembered: true, heading };
    } catch (err) {
      log?.log('apply', `  ${entry.name}: what was copied could not be recorded (the next sync knows it by its links): ${errMsg(err)}`);
      return { added, failed, remembered: false, heading };
    }
  }

  if (!todo.length) return { added, failed, remembered: true };
  return withStaging(plugin, async (staging) => {
    const fresh = await plugin.rem.createRem();
    if (!fresh) throw new Error('createRem returned undefined for the heading');
    const made: PluginRem[] = [];
    try {
      await fresh.setParent(staging, 0);
      await fresh.setText([PAPER.heading]);
      await fresh.setFontSize('H3');
      for (const bullet of todo)
        await attempt(bullet, async () => {
          made.push(await bullet.make(fresh, made.length));
          return true;
        });
      if (!made.length) throw new Error('nothing could be written');
      if (failed) {
        // A bullet that failed half-way was deleted again. If that failed too, it must not go to the page.
        const done = new Set(made.map((rem) => rem._id));
        for (const rem of await fresh.getChildrenRem())
          if (!done.has(rem._id) && !(await isStructuralRem(rem))) {
            await discard([rem]);
            if (await again(rem)) throw new Error('a half-written bullet could not be removed');
          }
      }
      await remember(fresh, bookIds, ledger);
      const there = await home.getChildrenRem();
      if (there.some(isHeading)) throw new Error('another window has just added the heading — press Refresh');
      await moveTo(plugin, fresh, home, there.length); // the very end of the page, below everything there
      return { added, failed, remembered: true, heading: fresh };
    } catch (err) {
      await discard([...made, fresh]);
      throw err;
    }
  });
}
