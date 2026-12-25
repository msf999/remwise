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
  paperPageMark,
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
import { link, paperText } from './text';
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

/** Whether a tagged heading was made on this page, or moved here with another paper's highlights. */
const isMadeOn = async (heading: PluginRem, page: PluginRem, log?: SyncLog): Promise<boolean> =>
  (await readIds(heading, PAPER_SLOTS.syncedHighlightIds, log)).has(paperPageMark(page._id));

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
  /** The ids of all tagged headings there were when the preview was made, and of those that the apply has made since. One
   *  set for all entries. */
  known: Set<string>;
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

  const known = new Set(headings.map((h) => h.rem._id));
  const headingsOfBook = new Map<string, PluginRem[]>();
  const headingsOfPage = new Map<string, PluginRem[]>(); // DIRECTLY on it: deeper down is another page's
  const addTo = (map: Map<string, PluginRem[]>, key: string, rem: PluginRem): void =>
    void map.set(key, [...(map.get(key) ?? []), rem]);
  for (const { rem, bookIds } of headings) {
    if (pages.has(rem.parent ?? '')) addTo(headingsOfPage, rem.parent as string, rem);
    else if (isStaging(await rem.getParentRem())) continue; // a leftover: its paper starts afresh
    for (const id of bookIds) addTo(headingsOfBook, id, rem);
  }
  /** The heading that a further upload of a page's paper goes under: the oldest that was made there. */
  const madeOn = async (page: PluginRem): Promise<PluginRem | undefined> => {
    for (const rem of headingsOfPage.get(page._id) ?? []) if (await isMadeOn(rem, page, log)) return rem;
    return undefined;
  };

  // Which heading each paper belongs to. The headings' memory comes first, the page's name second: the page is
  // renamed when the citekey changes, while the link in Reader keeps the old one.
  const rows = new Map<string, { home: PluginRem; heading?: PluginRem; papers: PaperSource[] }>();
  for (const paper of papers) {
    const { source, citekey, eligible } = paper;
    const [own] = headingsOfBook.get(String(source.user_book_id)) ?? [];
    const page = own ? undefined : pageByName.get(citekey.normalize('NFC').trim());
    const heading = own ?? (page && (await madeOn(page)));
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
      known,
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

const CHANGED = 'its page or heading has changed since the preview — press Refresh';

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
  if (!home || !asShown) throw new Error(CHANGED);

  // No heading in the preview: perhaps there is one by now, or an untagged one of that name, which is taken over.
  // One that came here from another paper's page is neither.
  const guests = new Set<string>();
  if (page && !headings.length) {
    const untagged: PluginRem[] = [];
    for (const rem of (await page.getChildrenRem()).filter(isHeading).sort(oldestFirst)) {
      if (!(await rem.hasPowerup(PAPER_POWERUP))) untagged.push(rem);
      else if (await isMadeOn(rem, page, log)) headings.push(rem);
      else guests.add(rem._id);
    }
    if (!headings.length) {
      // Another window may have copied the paper since, and its heading been moved off the page, or renamed.
      const tagged = await (await findPowerup(plugin, PAPER_POWERUP))?.taggedRem();
      for (const rem of tagged ?? []) {
        if (entry.known.has(rem._id)) continue;
        const theirs = await readIds(rem, PAPER_SLOTS.bookIds, log);
        if (entry.bookIds.some((id) => theirs.has(String(id)))) throw new Error(CHANGED);
      }
      if (untagged.length) {
        log?.log('apply', `  ${entry.name}: using the "${PAPER.heading}" heading that is on the page already.`);
        headings.push(untagged[0]);
      }
    }
  }
  const [heading] = headings;
  const remembered = heading ? await readIds(heading, PAPER_SLOTS.bookIds, log) : new Set<string>();
  const bookIds = new Set([...remembered, ...entry.bookIds.map(String)]);
  const ledger = await readAll(headings, PAPER_SLOTS.syncedHighlightIds, log);
  if (page && !entry.headings.length) ledger.add(paperPageMark(page._id));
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
  /** Whether the bullet is there now. */
  const attempt = async (bullet: Bullet, write: () => Promise<boolean>): Promise<boolean> => {
    try {
      if (await write()) added += 1;
      ledger.add(bullet.mark);
      return true;
    } catch (err) {
      failed += 1;
      log?.log('apply', `  ${bullet.label ?? 'highlight'} ${bullet.mark} failed (will retry next run): ${errMsg(err)}`);
      return false;
    } finally {
      await yieldToHost();
    }
  };

  if (heading) {
    // Its sources first, so that whatever lands under it is under a heading that knows whose it is.
    if (bookIds.size > remembered.size) await remember(heading, bookIds, ledger);
    /** After every bullet: one that a closed tab left here unrecorded would come back once mo had deleted it. */
    let recorded = false;
    const record = async (): Promise<void> => {
      try {
        for (const mark of await readIds(heading, PAPER_SLOTS.syncedHighlightIds, log)) ledger.add(mark);
        await writeIds(heading, PAPER_SLOTS.syncedHighlightIds, ledger);
        recorded = true;
      } catch (err) {
        recorded = false;
        log?.log('apply', `  ${entry.name}: what was copied could not be recorded (the next sync knows it by its links): ${errMsg(err)}`);
      }
    };
    if (todo.length)
      await withStaging(plugin, async (staging) => {
        for (const bullet of todo) {
          const isThere = await attempt(bullet, async () => {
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
          if (isThere) await record();
        }
      });
    if (!recorded) await record();
    return { added, failed, remembered: recorded, heading };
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
      if (there.some((rem) => isHeading(rem) && !guests.has(rem._id)))
        throw new Error('another window has just added the heading — press Refresh');
      await moveTo(plugin, fresh, home, there.length); // the very end of the page, below everything there
      entry.known.add(fresh._id); // the rows after this one needn't look at it
      return { added, failed, remembered: true, heading: fresh };
    } catch (err) {
      await discard([...made, fresh]);
      throw err;
    }
  });
}
