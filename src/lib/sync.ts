/** Add-only sync: copy tagged Readwise highlights into `Readwise / Sources` and keep source metadata
 *  fresh. Highlights are plain bullets (dedup via a per-source ledger); sources have a powerup with
 *  metadata + a hidden ledger. Adapted from the Zot2Rem sync engine. */
import { type PluginRem, RemType, type RNPlugin, type RichTextInterface } from '@remnote/plugin-sdk';
import {
  AUTHOR_TITLE_SEP,
  CATEGORY_LABEL,
  type Category,
  DISAMBIG_SEP,
  SOURCES_HERE_KEY,
  HIERARCHY,
  IE,
  LOCATION_LABEL,
  NOT_IN_READER,
  PAPER_POWERUP,
  READER_ARCHIVE,
  SETTINGS,
  SOURCE_POWERUP,
  SOURCE_SLOTS,
  SUPPLEMENT_DOC_SUFFIX,
  SUPPLEMENTAL_CATEGORY,
  SUPPLEMENTS_HEADER,
  type UpdatableField,
} from './consts';
import {
  applyPaper,
  marksOn,
  noPapers,
  PAPER_POWERUP_MISSING,
  paperCitekey,
  type PaperEntry,
  type PaperHeading,
  type PaperSelection,
  type PaperSource,
  planPapers,
  readPaperHeadings,
  rememberIncremental,
  type WaitingPaper,
} from './papers';
import { firstHighlightDateParts, matchesCategoryFilter, matchesTagFilter, sourceMatchesTagFilter } from './readwiseApi';
import {
  addHighlight,
  type DoneState,
  ensureRoot,
  errMsg,
  findPowerup,
  type HighlightLook,
  isReferencesPortal,
  isStructuralRem,
  LEDGER_CHECKPOINT,
  nameKey,
  notRegistered,
  parseLedger,
  remName,
  serializeLedger,
  sleepMs,
  yieldToHost,
} from './shared';
import type { SyncLog } from './log';
import type { ReaderInfo, ReadwiseHighlight, ReadwiseSource } from './types/readwise';

/** Display/base title for a source with no title. Stored in the `baseTitle` slot too, so an untitled
 *  doc groups the same way on every run (a blank slot would fall back to the doc name). */
const UNTITLED = '(untitled)';
const baseTitleOf = (s: ReadwiseSource): string => (s.title ?? '').trim() || UNTITLED;

/** The document title before any collision disambiguation: `Author - Title`, or just `Title` when the
 *  source has no author. Sorting by name therefore groups every source by the same author together. */
const displayBase = (title: string, author: string): string => {
  const t = title.trim() || UNTITLED;
  const a = author.trim();
  return a ? `${a}${AUTHOR_TITLE_SEP}${t}` : t;
};

/** True for a Readwise "supplementals" source (curated popular highlights for a book). These never get
 *  their own document — their highlights go under the main source's `Supplements` header. */
const isSupplemental = (s: ReadwiseSource): boolean =>
  (s.category ?? '').trim().toLowerCase() === SUPPLEMENTAL_CATEGORY;

const isBookCategory = (category?: string | null): boolean => (category ?? '').trim().toLowerCase() === 'books';
/** Join key for matching a supplemental to its main source by title. */
const titleOnlyKey = (title: string): string => nameKey(title).toLowerCase();
/** The names in an author's line, or the words of a title. */
const wordsOf = (text: string): string[] => (nameKey(text).toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => w !== 'the' && w !== 'and');
/** Whether a source with a supplemental's title can be its book although the author reads differently: they have a name in common ("Rovelli,
 *  Carlo"), or it is an audiobook, whose author is the name of the show (the title once more, or "Audiobooks"). Else it is somebody else's:
 *  "Evolution" is the title of many (review, 2026-12-25). */
const canBeItsBook = (itsAuthor: string, title: string, author: string): boolean => {
  const known = new Set([...wordsOf(`${author} ${title}`), 'audiobook', 'audiobooks']);
  const names = wordsOf(itsAuthor); // none, or none long enough: nothing speaks against it
  return !author.trim() || !names.length || names.some((w) => known.has(w));
};

/** Recover the RAW title from a document name when the `baseTitle` slot is blank: strip the
 *  `Author - ` prefix AND a trailing ` - Supplement`. Both must go, or the next run re-adds whichever
 *  was left and the affix compounds on every sync (`Author - Author - Title`, `… - Supplement - Supplement`). */
function rawTitleFromName(name: string, author: string): string {
  const prefix = author.trim() ? author.trim() + AUTHOR_TITLE_SEP : '';
  let out = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
  while (out.endsWith(SUPPLEMENT_DOC_SUFFIX)) out = out.slice(0, -SUPPLEMENT_DOC_SUFFIX.length);
  return out;
}

/** True for a document that holds a supplemental's highlights (its Category property says so). */
const isSupplementDocCategory = (category: string): boolean =>
  nameKey(category).toLowerCase() === SUPPLEMENTAL_CATEGORY;

/** True when a doc's name is EXACTLY the holding-document name we would generate for it — i.e. the
 *  ` - Supplement` really is our suffix, not part of the source's own title. */
const nameIsGeneratedSupplementName = (es: ExistingSource): boolean =>
  nameKey(es.name) === nameKey(displayBase(es.baseTitle, es.author) + SUPPLEMENT_DOC_SUFFIX);

/** True if `rem` is a source document's `Supplements` header. Checked against the already-fetched
 *  `text` (a single plain string), so finding it costs NO extra SDK round-trips. */
const isSupplementsRem = (rem: PluginRem): boolean => {
  const t = rem.text;
  return !!t && t.length === 1 && typeof t[0] === 'string' && t[0].trim() === SUPPLEMENTS_HEADER;
};

// ───────────────────────── Plan types ─────────────────────────

/** One source-metadata field whose Readwise value differs from what's stored on the doc. */
export interface FieldChange {
  field: UpdatableField;
  fromDisplay: string;
  toDisplay: string;
}

/** A Readwise source with no matching doc yet → create it + all its eligible highlights. */
export interface SourceCreateEntry {
  id: string; // `sc:<userBookId>`
  userBookId: number;
  name: string; // the disambiguated displayTitle
  categoryLabel: string;
  source: ReadwiseSource;
  eligible: ReadwiseHighlight[];
  /** The ids of those that stand in another document, where the user has moved them: recorded in this one, not copied. */
  unrecorded: string[];
  /** Highlights from matching `supplementals` sources — written under this doc's `Supplements` header. */
  supplements: ReadwiseHighlight[];
  /** It had a document before, which the user has deleted, or renamed or moved away with its folder. The popup leaves the row unticked and
   *  says why: what the user deletes doesn't come back by itself (review, 2026-12-25). */
  hadDocument: boolean;
  /** True for a SUPPLEMENT DOCUMENT: a supplemental whose main source isn't in RemNote yet, so its
   *  highlights are held in their own `… - Supplement` doc until the main source appears and the sync
   *  stages a merge. Its highlights are plain bullets (the whole document is the supplement). */
  isSupplementDoc: boolean;
  /** Enrol the new doc in Incremental Everything as part of this create — decided at PLAN time, so the
   *  preview can say so: always in `always` mode; in `readerWhenArchived` mode for a source archived
   *  in Reader or one with no "done" signal at all (not in Reader), never for one still being read.
   *  Never for a supplement document (the fold deletes it, and its IE history with it). (A Reader doc
   *  created un-archived is offered a `toMakeIncremental` row by the sync that sees it move into the
   *  Archive.) In `readerWhenArchived` mode the doc's Location is written only once this enrolment has
   *  been carried out, so a failed one leaves it empty and the next sync offers it again. */
  makeIncremental: boolean;
}

/** An existing source whose metadata (or name) changed. `source` is undefined for a location-only row. */
export interface SourceUpdateEntry {
  id: string; // `su:<remId>`
  name: string;
  rem: PluginRem;
  source?: ReadwiseSource;
  changes: FieldChange[];
}

/** What a document lacks of its source's highlights. */
export interface Missing {
  highlights: ReadwiseHighlight[];
  /** The ids of those that stand there and are only missing in its ledger: recorded along with the new ones. */
  unrecorded: string[];
}

/** An existing source gaining new highlights (not yet in its ledger). */
export interface SourceAddHighlights extends Missing {
  id: string; // `ha:<remId>`
  sourceRemId: string;
  name: string;
  rem: PluginRem;
  highlights: ReadwiseHighlight[]; // selectable ids are `ha:<remId>:<hlId>`
  /** Enrol the doc in Incremental Everything once ≥1 highlight lands — the original "earned new
   *  content" rule, `always` mode ONLY (in `readerWhenArchived` mode a doc is enrolled once, at its
   *  first sync or on its move into the Archive — never because it gained content). Decided at PLAN
   *  time, incl. that the doc is neither incremental nor dismissed yet. */
  makeIncremental: boolean;
}

/** An EXISTING source doc gaining supplemental highlights (under its `Supplements` header). A new
 *  doc's supplements ride along in its `SourceCreateEntry` instead, so there's no cross-row ordering. */
export interface SupplementAddEntry extends Missing {
  id: string; // `hs:<remId>`
  name: string;
  rem: PluginRem;
  highlights: ReadwiseHighlight[]; // selectable ids are `hs:<remId>:<hlId>`
  /** As on `SourceAddHighlights`: enrol once ≥1 supplement lands (the original rule; `always` only). */
  makeIncremental: boolean;
}

/** A source already fully in sync (read-only in the preview). */
export interface KeptEntry {
  id: string; // `k:<remId>`
  name: string;
}

/**
 * When source docs are enrolled in Incremental Everything this run (settings + whether IE is installed):
 *  - `off`                — the setting is off, or IE is not installed: nothing is enrolled.
 *  - `always`             — the original rule: every new doc on create, and an existing doc when it
 *                           gains a highlight or supplement (event-driven, riding along with those rows).
 *  - `readerWhenArchived` — the default. A doc is enrolled ONCE, on an event (the user's rule,
 *                           2026-11-25): at its first sync if it is archived in Reader or has no "done"
 *                           signal at all (not in Reader); otherwise — a Reader source still being read —
 *                           at the sync that sees it MOVE into the Archive (its own `toMakeIncremental`
 *                           row). Gaining content never enrols it, and a doc already archived when this
 *                           rule first sees it — the backlog — is never offered. The doc's stored
 *                           Location is the memory of where it was last time; see `StoredLocation`.
 * A Zotero paper has no source doc: the heading on its page is enrolled, once, when the paper is archived
 * in Reader — the same in both modes (mo, 2026-12-24).
 */
export type IncrementalMode = 'off' | 'always' | 'readerWhenArchived';

/** Why an EXISTING doc is offered a `toMakeIncremental` row (`readerWhenArchived` mode only):
 *  - `moved` — its stored Location is a Reader place other than the Archive (`NON_ARCHIVE_LOCATIONS`)
 *              and Reader now has it in the Archive: the user finished it since the last sync.
 *  - `first` — its stored Location is still EMPTY although its first-sync rule says "enrol" (archived,
 *              or no "done" signal): that first-sync enrolment never happened — it failed, the apply
 *              was cut short, or the sweep could not place the doc then. The Location is written only
 *              once the enrolment is carried out, so this is how a failed one comes back.
 *  And, in either mode, why a Zotero paper's heading is:
 *  - `paper` — the paper is archived in Reader, and the heading was never made Incremental for that. */
export type IncrementalReason = 'moved' | 'first' | 'paper';

/** What an existing doc's Location property says about where it was at the LAST sync. Only a readable,
 *  recognised value can make a move: a dangling reference or a failed read is "don't know", never a
 *  move — concluding one from a broken slot could enrol a whole library at once. */
type StoredLocation =
  | { kind: 'label'; label: string } // a readable value — a Location label, or anything else
  | { kind: 'empty' } // never written (see `IncrementalReason` 'first')
  | { kind: 'broken' } // a reference to a deleted lookup rem
  | { kind: 'unreadable' }; // the read failed, or the location is unknown this run

/** The Location labels that mean "somewhere in Reader other than the Archive": a doc stored with one of
 *  these and archived in Reader now has MOVED into the Archive. Anything else (a renamed lookup rem, say)
 *  is not recognised and makes no move. "Not in Reader" is deliberately NOT one (review finding 1,
 *  2026-11-25): in the user's rule a source whose location "doesn't support archive" is settled at its
 *  first sync, so it has no move to make — and v0.1.1 stored "Not in Reader" for every Reader source
 *  its sweep had not reached (a sweep that stopped early, or Quick sync's `updatedAfter`), so counting
 *  it would offer that whole archived backlog at the first sync after an upgrade. */
const NON_ARCHIVE_LOCATIONS = new Set(
  Object.entries(LOCATION_LABEL)
    .filter(([value]) => value !== READER_ARCHIVE)
    .map(([, label]) => nameKey(label)) // a function declaration below — hoisted, so callable here
);

/** An EXISTING doc to enrol in Incremental Everything (`readerWhenArchived` mode only): it moved into
 *  the Archive since the last sync, or its first-sync enrolment never happened (`reason`) — and it is
 *  neither incremental nor dismissed in IE. The row also writes the doc's new Location (when that
 *  field is ticked on its update row), and only AFTER the enrolment succeeded: an enrolment that fails
 *  leaves the old Location, so the next sync sees the same move and offers it again. Unticking the row
 *  instead lets the update row record the move — "not this one", and it is not offered again.
 *  Or the heading of a Zotero paper (`paper`, in either mode), which remembers by itself that it was done:
 *  when it fails or is unticked nothing is recorded, and the next sync offers it again. */
export interface IncrementalEntry {
  id: string; // `mi:<remId>`
  name: string;
  rem: PluginRem;
  reason: IncrementalReason;
  /** The Location label this row records once the enrolment is settled — the memory that uses the event
   *  up. Written by THIS row, whether or not the doc's update row (which stages the same change) is
   *  ticked (review finding 4, 2026-11-25). A paper's heading has none. */
  location?: string;
}

/** The full set of changes a sync would make (add-only). */
export interface SyncPlan {
  toCreateSources: SourceCreateEntry[];
  toUpdateSources: SourceUpdateEntry[];
  toAddHighlights: SourceAddHighlights[];
  toAddSupplements: SupplementAddEntry[];
  /** Supplement documents whose main source now exists — fold them in and delete the emptied doc. */
  toMergeSupplementDocs: SupplementMerge[];
  /** Duplicate lookup rems a cross-device race created. Destructive, so it is a row like any other. */
  toFoldLookupDuplicates: LookupDuplicate[];
  /** Existing docs to enrol in Incremental Everything: moved into the Archive since the last sync, or
   *  not enrolled at their first sync after all; and the headings of archived Zotero papers (see
   *  `IncrementalEntry`). */
  toMakeIncremental: IncrementalEntry[];
  /** Zotero papers with something to add to their own pages (`papers.ts`). They get no source document and no
   *  lookup entries. */
  toAddPapers: PaperEntry[];
  /** Zotero papers with highlights to copy, but no page under `Zotero/Items` yet. */
  papersWaiting: WaitingPaper[];
  /** RemNote found no `Zotero/Items` at all, which is why they wait. */
  paperItemsMissing: boolean;
  /** Zotero papers whose highlights the tag filter leaves out: their titles, and the tags they all carry. */
  papersHeldBack: { titles: string[]; tags: string[] };
  /** Pieces an interrupted apply left under `Readwise/` (in `PAPER.staging`), meant for a paper's page. */
  paperLeftovers: number;
  /** Why this plan has no paper rows: RemNote could not be read for them. Also given when there seem to be no papers,
   *  because one that only its heading knows for a paper is then offered as an ordinary document. */
  papersError?: string;
  /** The enrolment rule this plan was computed under (the popup words its hints from it). */
  incMode: IncrementalMode;
  /** Set only when "Make source docs Incremental" is ON but Incremental Everything is not running: how
   *  many docs this sync would have enrolled. Nothing is enrolled, and applying records their first sync
   *  or their move into the Archive all the same, so they are not offered again — the popup warns.
   *  Zotero papers aren't counted: nothing is recorded for them, so they are offered once IE runs. */
  incMissed?: number;
  alreadyInSync: KeptEntry[];
  fetchedSources: number;
  matchingHighlights: number;
  /** Non-deleted fetched sources skipped by the "Include …" category settings (for the status text). */
  excludedByCategory: number;
  /** Names of powerup-tagged docs with no readable Readwise id (see `SyncContext.orphanDocNames`). */
  orphanDocNames: string[];
  /** Names of docs whose source has an older one too (see `SyncContext.doubledDocNames`). */
  doubledDocNames: string[];
}

// ───────────────────────── Context ─────────────────────────

/** An existing source doc under `Readwise/Sources`, with its identity + ledger read once. */
interface ExistingSource {
  rem: PluginRem;
  userBookId: number;
  externalId: string;
  /** The stored raw Readwise title — the base every display name is derived from. */
  baseTitle: string;
  /** The stored Author property, resolved to text. Needed by EVERY name now (`Author - Title`). */
  author: string;
  /** True when the Author slot references a rem that no longer exists. `author` then reads as '', which
   *  must NOT be taken to mean "no author" — it would strip the author out of the document's title. */
  authorDangling: boolean;
  /** The stored Category property, resolved to text. Identifies a SUPPLEMENT DOCUMENT durably — the
   *  fetch can't, because a supplemental deleted from Readwise simply stops being returned. */
  category: string;
  name: string;
  ledger: Set<string>;
}

/** Once-per-run inputs `enrolIncremental` needs, shared by the run's enrolments (`getIncSetup`). */
interface IncSetup {
  /** Whether the running IE registers First Added and Rotation (mo's fork does; the original IE doesn't).
   *  False as well once it has refused one, so that it is not tried again that run. */
  firstAdded: boolean;
  rotation: boolean;
  /** Priority and Rotation by place (`inheritedIn`): '' for the source docs, a page's id for a paper's heading. */
  inherited: Map<string, { priority: number; rotation: string }>;
  /** Set once today's daily doc has failed twice: later enrolments in the run ask once, without the wait,
   *  until one of them gets it. */
  dailyDocMissed: boolean;
}

/** Per-run context: settings, the Reader map, lookup caches, and the existing-source index. */
export interface SyncContext {
  tagList: string[];
  included: Set<Category>;
  /** When true, apply each highlight's Readwise color as a RemNote highlight color. */
  applyColors: boolean;
  /** When true, a NEW highlight ends with where it sits in its source (`highlightLocationLabel`). */
  showLocation: boolean;
  /** Reader doc id → { location, url, sourceUrl }; joined to v2 books by `external_id`. */
  readerByExternalId: Map<string, ReaderInfo>;
  /** True when the Reader sweep fetched EVERY page this run. When false (it failed mid-way), a reader
   *  source missing from the map is "unknown" — its location is left alone — not "Not in Reader". */
  readerComplete: boolean;
  /** `doc <name>` → lookup doc rem; `ref <doc> <value>` → plain reference rem. */
  lookupCache: Map<string, PluginRem>;
  /** Parent rem id → (trimmed child name → OLDEST child rem). One scan per parent per run. */
  childNameMaps: Map<string, Map<string, PluginRem>>;
  /** Rem id → resolved name, so the diff never re-resolves the same reference. */
  refNameCache: Map<string, string>;
  /** Powerup-tagged docs under `Sources/` with no readable Readwise id — surfaced in the popup, because
   *  a sync on top of one silently imports its source a second time. */
  orphanDocNames: string[];
  /** Docs whose source has another one: two devices that sync at the same moment can make it twice. Only the older is kept up to date, so the
   *  popup says so. */
  doubledDocNames: string[];
  existingSources: ExistingSource[];
  /** The ids of every rem that carried the source powerup when the preview was made, wherever it is. One that has come since was made by
   *  another window or device. */
  knownDocs: Set<string>;
  /** user_book_id → the OLDEST source doc carrying that id. */
  sourceByBookId: Map<number, ExistingSource>;
  /** The sources that have ever been copied here, each with the document it went to (`SOURCES_HERE_KEY`), and those that are here now: in a
   *  document of their own, or as popular highlights in the book's. */
  wereHere: Map<number, string>;
  areHere: Map<number, string>;
  /** Decided once, when the context is built — the preview is the contract, so the apply never
   *  re-reads the settings (a toggle flipped between preview and apply must not change what it does). */
  incMode: IncrementalMode;
  /** What the SETTINGS ask for, whether or not IE is running. Differs from `incMode` only when the
   *  option is on and IE is not running (`incMode` is then 'off'): the plan counts what it would have
   *  enrolled, for the popup's warning (`SyncPlan.incMissed`). */
  incWanted: IncrementalMode;
  incSetup?: IncSetup | null;
  /** The test suite's stand-in for `Zotero/Items`, where the plugin could not clean up after itself. */
  paperItems?: PluginRem;
}

// ───────────────────────── Small rem helpers (adapted from Zot2Rem) ─────────────────────────

async function getProp(rem: PluginRem, slot: string): Promise<string> {
  try {
    return ((await rem.getPowerupProperty(SOURCE_POWERUP, slot)) ?? '').trim();
  } catch {
    return '';
  }
}

async function setProp(rem: PluginRem, slot: string, value: RichTextInterface): Promise<void> {
  await rem.setPowerupProperty(SOURCE_POWERUP, slot, value);
}

/**
 * Stamp `lastSyncedAt`, best effort. Nothing reads it back — it is informational — so it must never fail
 * a row whose real work (the writes and their ledger) is done. In a create, a throw here used to roll the
 * whole FINISHED document back (review finding, 2026-11-24).
 */
async function stampSyncedAt(rem: PluginRem, syncedAt: number, log?: SyncLog): Promise<void> {
  try {
    await setProp(rem, SOURCE_SLOTS.lastSyncedAt, [String(syncedAt)]);
  } catch (err) {
    log?.log('apply', `  lastSyncedAt not written (${errMsg(err)}) — informational only; the row stands.`);
  }
}

/** Read a slot as RichText (references preserved); undefined if unset/error. */
async function getSlotRichText(rem: PluginRem, slot: string): Promise<RichTextInterface | undefined> {
  try {
    return await rem.getPowerupPropertyAsRichText(SOURCE_POWERUP, slot);
  } catch {
    return undefined;
  }
}

/** Rem id → resolved name. Passed around on its own rather than as part of the whole SyncContext, so
 *  the slot helpers (`slotToComparable`, `slotHealth`) can run without one. */
export type RefNameCache = Map<string, string>;

async function resolveRefName(plugin: RNPlugin, cache: RefNameCache, id: string): Promise<string> {
  const cached = cache.get(id);
  if (cached !== undefined) return cached;
  const r = await plugin.rem.findOne(id);
  const name = r ? await remName(plugin, r) : '';
  cache.set(id, name);
  return name;
}

/** Flatten a slot's RichText to a comparable string: references → their names, text as-is. */
async function slotToComparable(
  plugin: RNPlugin,
  cache: RefNameCache,
  rt: RichTextInterface | undefined
): Promise<string> {
  if (!rt) return '';
  let out = '';
  for (const el of rt) {
    if (typeof el === 'string') out += el;
    else if (el && (el as { i?: string }).i === 'q')
      out += await resolveRefName(plugin, cache, (el as { _id: string })._id);
    else if (el && (el as { i?: string }).i === 'm') out += (el as { text?: string }).text ?? '';
    else out += '\n';
  }
  return out.trim();
}

/** Canonical key for comparing a stored Link slot against a raw URL (ignore scheme/punctuation). */
const linkKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[^a-z0-9]+/g, '');

// ───────────────────────── Hierarchy + lookups ─────────────────────────

async function findSourcesParent(plugin: RNPlugin): Promise<PluginRem | undefined> {
  const root = await plugin.rem.findByName([HIERARCHY.root], null);
  if (!root) return undefined;
  return (await plugin.rem.findByName([HIERARCHY.sources], root._id)) ?? undefined;
}

/** Give a new rem its place, before anything is written to it. It stands at the top level until then, where the plugin may not delete, so
 *  what a failure or a closed tab leaves there stays. And RemNote moves a rem into one that is gone without a word, and moves nothing. */
async function place(plugin: RNPlugin, rem: PluginRem, parent: PluginRem, position?: number): Promise<void> {
  await rem.setParent(parent, position);
  if (!(await plugin.rem.findOne(rem._id))?.parent) throw new Error('what it belongs to is gone by now — press Refresh');
}

/** Make a rem of this name under `parent`. */
async function createNamed(plugin: RNPlugin, parent: PluginRem, name: string, position?: number, asDocument = false): Promise<PluginRem> {
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error(`createRem returned undefined for "${name}"`);
  try {
    await place(plugin, rem, parent, position);
    await rem.setText([name]);
    if (asDocument) await rem.setIsDocument(true);
  } catch (err) {
    await rem.remove().catch(() => undefined);
    throw err;
  }
  return rem;
}

/** Find (or create) `Readwise / Sources` and return the `Sources` rem. */
async function ensureSourcesParent(plugin: RNPlugin): Promise<PluginRem> {
  const root = await ensureRoot(plugin);
  return (await plugin.rem.findByName([HIERARCHY.sources], root._id)) ?? createNamed(plugin, root, HIERARCHY.sources, undefined, true);
}

/** Find the OLDEST non-structural child of `parent` named `name`. One scan per parent per run. */
async function oldestChildByName(
  plugin: RNPlugin,
  ctx: SyncContext,
  parent: PluginRem,
  name: string
): Promise<PluginRem | undefined> {
  let map = ctx.childNameMaps.get(parent._id);
  if (!map) {
    map = new Map<string, PluginRem>();
    for (const child of await parent.getChildrenRem()) {
      if (await isStructuralRem(child)) continue;
      const n = (await remName(plugin, child)).trim();
      if (!n) continue;
      const cur = map.get(n);
      if (!cur || child.createdAt < cur.createdAt) map.set(n, child);
    }
    ctx.childNameMaps.set(parent._id, map);
  }
  return map.get(name.trim());
}

function registerChildName(ctx: SyncContext, parent: PluginRem, name: string, child: PluginRem): void {
  ctx.childNameMaps.get(parent._id)?.set(name.trim(), child);
}

/** Find-or-create a lookup document (Categories/Authors/Locations) under the Readwise root. Cached. */
async function ensureLookupDoc(plugin: RNPlugin, ctx: SyncContext, docName: string): Promise<PluginRem> {
  const cacheKey = `doc ${docName}`;
  const cached = ctx.lookupCache.get(cacheKey);
  if (cached) return cached;
  const root = await ensureRoot(plugin);
  let doc = await oldestChildByName(plugin, ctx, root, docName);
  if (!doc) {
    doc = await createNamed(plugin, root, docName, undefined, true);
    registerChildName(ctx, root, docName, doc);
  }
  ctx.lookupCache.set(cacheKey, doc);
  return doc;
}

/** Find-or-create a PLAIN rem named `value` under lookup document `docName`. Cached. */
async function ensureRefRem(
  plugin: RNPlugin,
  ctx: SyncContext,
  docName: string,
  value: string
): Promise<PluginRem> {
  const cacheKey = `ref ${docName} ${value}`;
  const cached = ctx.lookupCache.get(cacheKey);
  if (cached) return cached;
  const doc = await ensureLookupDoc(plugin, ctx, docName);
  let rem = await oldestChildByName(plugin, ctx, doc, value);
  if (!rem) {
    rem = await createNamed(plugin, doc, value);
    registerChildName(ctx, doc, value, rem);
  }
  ctx.lookupCache.set(cacheKey, rem);
  return rem;
}

/** A single rem-reference rich text value. */
async function refValue(plugin: RNPlugin, rem: PluginRem): Promise<RichTextInterface> {
  return plugin.richText.rem(rem._id).value();
}

// ───────────────────────── Cross-device dedup (lookup rems) ─────────────────────────

/**
 * A group of same-name duplicate lookup rems (Categories/Authors/Locations/Dates) that a cross-device sync
 * race created. Folding one is DESTRUCTIVE — it moves the duplicate's children (which may be the user's
 * own notes), rewrites every rem in the knowledge base that references it, and deletes it — so it is a
 * previewable, tickable plan row like everything else, never an unconditional sweep.
 */
export interface LookupDuplicate {
  id: string; // `ld:<duplicate remId>`
  /** Which lookup document it sits under (Categories / Authors / Locations / Dates). */
  docName: string;
  /** Its name — for the nested Dates tree, its whole path ("2024-05"), since "05" alone is ambiguous. */
  name: string;
  canonical: PluginRem;
  duplicate: PluginRem;
  /** Non-structural children of the duplicate that will move to the canonical rem. */
  childCount: number;
  /** Rems in the KB whose references will be re-pointed at the canonical rem. */
  referenceCount: number;
}

/** Whether a lookup rem has something that a fold can't move over, so that deleting it would lose it: more than plain text in its name (a
 *  cloze, say), the back of a card, a tag, another name (an alias), a source, or rems that are tagged with it. The plugin makes them without
 *  any of these. */
async function hasItsOwn(rem: PluginRem): Promise<boolean> {
  const lists = await Promise.all([rem.getTagRems(), rem.getAliases(), rem.getSources(), rem.taggedRem()]);
  const inName = (rem.text ?? []).some((el) => typeof el !== 'string');
  return inName || !!rem.backText?.length || lists.some((list) => list.length > 0);
}

/**
 * Find same-name duplicate lookup rems under `Readwise/{Categories,Authors,Locations,Dates}`. READ-ONLY
 * — it only reports what folding WOULD do. The oldest copy is kept, unless a younger one has something of
 * its own; copies that have are never offered for deletion (review by Duet, finding S-2, 2026-12-25).
 * `rem.merge` is not used: it leaves references dangling. The Dates tree is searched level by level under
 * each KEPT copy (as Remzot folds its Dates); a fold that brings two same-named months together is found by
 * the next sync. Only years, months and days: two notes of the user's with the same text under one of them were offered as well,
 * until 2026-12-25.
 */
async function findLookupDuplicates(plugin: RNPlugin, log?: SyncLog): Promise<LookupDuplicate[]> {
  const out: LookupDuplicate[] = [];
  const root = await plugin.rem.findByName([HIERARCHY.root], null);
  if (!root) return out;

  const scan = async (parent: PluginRem, docName: string, path: string[] = []): Promise<void> => {
    const isDates = docName === HIERARCHY.dates;
    const groups = new Map<string, PluginRem[]>();
    for (const child of await parent.getChildrenRem()) {
      if (await isStructuralRem(child)) continue;
      const name = (await remName(plugin, child)).trim();
      if (!name || (isDates && !(path.length ? /^\d\d$/ : /^\d{4}$/).test(name))) continue;
      (groups.get(name) ?? groups.set(name, []).get(name)!).push(child);
    }
    for (const [name, rems] of groups) {
      rems.sort((a, b) => a.createdAt - b.createdAt);
      const withOwn: PluginRem[] = [];
      if (rems.length > 1) for (const rem of rems) if (await hasItsOwn(rem)) withOwn.push(rem);
      const kept = withOwn[0] ?? rems[0];
      if (withOwn.length > 1)
        log?.log('plan', `Not offered for folding: ${withOwn.length} copies of "${name}" under ${docName} each have something of their own (a card, a tag, an alias), or are used as a tag.`);
      for (const duplicate of rems) {
        if (duplicate === kept || withOwn.includes(duplicate)) continue;
        out.push({
          id: `ld:${duplicate._id}`,
          docName,
          name: [...path, name].join('-'),
          canonical: kept,
          duplicate,
          childCount: (await movableChildren(duplicate)).length,
          referenceCount: (await duplicate.remsReferencingThis()).length,
        });
      }
      if (isDates && path.length < 2) await scan(kept, docName, [...path, name]);
    }
  };
  for (const docName of [HIERARCHY.categories, HIERARCHY.authors, HIERARCHY.locations, HIERARCHY.dates]) {
    const doc = await plugin.rem.findByName([docName], root._id);
    if (doc) await scan(doc, docName);
  }
  if (out.length) log?.log('plan', `Found ${out.length} duplicate lookup rem(s) that could be folded into another copy.`);
  return out;
}

/** Point every reference to `from` at `to`, since `from` is about to be deleted, and have the user's portals show `to` in its place. Throws if
 *  anything points to it even then. */
async function repointReferences(plugin: RNPlugin, from: PluginRem, to: PluginRem): Promise<void> {
  const repoint = (rt: RichTextInterface): RichTextInterface =>
    rt.map((el) => {
      if (typeof el === 'string') return el;
      // `_id`: the reference; `aliasId`: the name it is shown by, where RemNote's own menus write the rem itself; `qId`: a link with a text of
      // its own. RemNote counts all three.
      const led: Record<string, unknown> = { ...el };
      for (const key of ['_id', 'aliasId', 'qId']) if (led[key] === from._id) led[key] = to._id;
      return led;
    }) as unknown as RichTextInterface;
  /** What refers to `from`. RemNote's own hidden search portal on it does so too, but goes with it: pointed elsewhere, it would no longer be
   *  known for RemNote's, and stand in the way of the delete as a bullet of the user's. */
  const citing = async (): Promise<PluginRem[]> => (await from.remsReferencingThis()).filter((rem) => !isReferencesPortal(rem));
  for (const { _id } of await citing()) {
    const refRem = await plugin.rem.findOne(_id); // as it is NOW: its whole text is written back
    // BOTH fields: a powerup property's VALUE lives in the property rem's backText, so rewriting only
    // `text` would leave every source's Author/Category/Location reference pointing at the rem we are
    // about to delete — turning a tidy-up into a library-wide dangling reference.
    if (refRem?.text) await refRem.setText(repoint(refRem.text));
    if (refRem?.backText) await refRem.setBackText(repoint(refRem.backText));
  }
  // (`getPortalType` answers nothing for a portal in which the user has put it; a search portal finds by itself what it shows.)
  for (const portal of await from.portalsAndDocumentsIn())
    if (portal.type === RemType.PORTAL && !(await portal.getPortalType())) await to.addToPortal(portal);
  const pointing = (await citing()).length;
  if (pointing) throw new Error(`${pointing} reference(s) still point to it, so it was not deleted`);
}

/** Fold ONE duplicate lookup rem into its canonical twin: move children, re-point every reference, then
 *  remove it. Throws on failure so the caller can count the row as failed and leave the rem in place. */
async function foldLookupDuplicate(plugin: RNPlugin, dup: LookupDuplicate, log?: SyncLog): Promise<void> {
  // Both copies are read again, now and between the steps: moving into a twin that was deleted meanwhile moves
  // nothing and reports nothing, and the delete below would take the user's notes with it (review by Astra,
  // finding R-1, 2026-12-24).
  const asShown = async (rem: PluginRem): Promise<PluginRem> => {
    const now = await plugin.rem.findOne(rem._id);
    if (!now || now.parent !== rem.parent || (await remName(plugin, now)) !== (await remName(plugin, rem)))
      throw new Error('one of the two copies has changed since the preview — press Refresh');
    return now;
  };
  const canonical = await asShown(dup.canonical);
  const duplicate = await asShown(dup.duplicate);
  const isBare = async (): Promise<void> => {
    if (await hasItsOwn(await asShown(duplicate)))
      throw new Error('the copy to delete has something of its own by now (a card, a tag, an alias), or is used as a tag — press Refresh');
  };
  await isBare();
  /** Also the last look before the delete, so its bullets come last: a note may have been typed there meanwhile. */
  const allMoved = async (): Promise<void> => {
    await Promise.all([asShown(canonical), isBare()]);
    const left = (await movableChildren(duplicate)).length;
    if (left) throw new Error(`${left} bullet(s) are still under the duplicate, so it was not deleted`);
  };
  let pos = (await canonical.getChildrenRem()).length; // append: setParent PREPENDS by default
  for (const child of await movableChildren(duplicate)) {
    await child.setParent(canonical, pos);
    pos += 1;
  }
  await allMoved();
  await repointReferences(plugin, duplicate, canonical);
  await allMoved();
  await duplicate.remove();
  log?.log('apply', `  folded duplicate "${dup.name}" under ${dup.docName} into the other copy.`);
}

/** Why a slot needs rewriting even though its VALUE compares equal (or isn't compared at all). */
export type SlotHealth = 'ok' | 'dangling' | 'empty' | 'short' | 'unknown';

/**
 * STRUCTURAL health of one plugin-owned slot. Deliberately never compares the rendered VALUE: a link
 * rem renders as the page title RemNote fetched, and an image element never round-trips, so a value
 * comparison on `link`/`readwiseUrl`/`cover` stages a row that can never be satisfied. This looks only
 * at whether the slot still holds what it is supposed to hold:
 *
 *  - `dangling` — it references a rem that no longer resolves. RemNote renders that as **"Loading"**
 *    and offers "Restore This Bullet"; the value diffs CANNOT see it, because a dangling reference
 *    resolves to '' and `link` is compared against the intact raw `linkUrl` copy. Verified live on
 *    2026-09-11: 334 documents holding 567 dangling references all reported "already in sync".
 *  - `empty`   — the slot holds nothing although Readwise has a value for it (a wiped property).
 *  Exported ONLY so the suite can drive every verdict directly (K10): the `unknown` branch needs a slot
 *  whose READ throws, and a rem's `getPowerupPropertyAsRichText` is an OWN property on each instance, so
 *  it cannot be stubbed via the prototype. Nothing outside this module calls it in production.
 *
 *  - `short`   — it holds FEWER references than it should (e.g. the `Readwise` slot lost one of its two
 *    links). Only reported when `wantCount` is passed, and only above zero refs, so a plain-text
 *    fallback is never mistaken for a truncated one.
 */
export async function slotHealth(
  plugin: RNPlugin,
  cache: RefNameCache,
  rem: PluginRem,
  slot: string,
  opts: { wantNonEmpty?: boolean; wantCount?: number; els?: RichTextInterface } = {}
): Promise<SlotHealth> {
  let els = opts.els;
  if (els === undefined) {
    // STRICT read, one retry. `getSlotRichText` swallows a failure and returns undefined, which is
    // indistinguishable from a genuinely unset slot — and concluding 'empty' from a FAILED read would
    // rewrite a perfectly healthy slot (for `readwise` that can even drop a url). Same swallowed-read
    // class the 2026-09-04 audit hardened the identity reads against; here it degrades to 'unknown',
    // which stages nothing.
    for (let attempt = 0; els === undefined && attempt < 2; attempt += 1) {
      try {
        els = (await rem.getPowerupPropertyAsRichText(SOURCE_POWERUP, slot)) ?? [];
      } catch {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (els === undefined) return 'unknown';
  }
  let refs = 0;
  for (const el of els) {
    if (typeof el === 'string') continue;
    const obj = el as { i?: string; _id?: string };
    if (obj.i !== 'q' || !obj._id) continue;
    refs += 1;
    if ((await resolveRefName(plugin, cache, obj._id)) !== '') continue;
    // An empty NAME means the target is GONE — or that it exists carrying blank text. Only the first is
    // repairable: `createLinkRem` returns the EXISTING rem for a known url, so rewriting a link slot
    // whose rem is merely unnamed hands back the very same rem and the row would restage for ever.
    if ((await plugin.rem.findOne(obj._id)) === undefined) return 'dangling';
  }
  const hasContent = els.some((el) => (typeof el === 'string' ? el.trim() !== '' : true));
  if (opts.wantNonEmpty && !hasContent) return 'empty';
  if (opts.wantCount !== undefined && refs > 0 && refs < opts.wantCount) return 'short';
  return 'ok';
}

// ───────────────────────── Ledger ─────────────────────────

/** A ledger checkpoint failed (after `writeLedger`'s own retry) in an add loop: the row stops there, so
 *  no more than LEDGER_CHECKPOINT highlights go unrecorded. Returns how many it did not attempt — counted
 *  as failed, so the toast says the next sync retries them. */
function stopAfterFailedCheckpoint(
  highlights: ReadwiseHighlight[],
  i: number,
  ledger: Set<string>,
  err: unknown,
  log?: SyncLog
): number {
  const rest = highlights.slice(i + 1).filter((x) => !ledger.has(String(x.id))).length;
  log?.log('apply', `  ledger checkpoint failed (${errMsg(err)}) — stopping this source here; the next sync adds the other ${rest}.`);
  return rest;
}

/** Read a slot WITHOUT swallowing failures. An UNSET slot legitimately comes back undefined/null and
 *  must read as '' — only a genuine read error may throw, so the caller can retry or fail loudly.
 *  (Calling `.trim()` straight on the result turned an unset slot into a TypeError, which crashed the
 *  whole preview on any document missing that property.) */
const readSlotStrict = async (rem: PluginRem, slot: string): Promise<string> =>
  ((await rem.getPowerupProperty(SOURCE_POWERUP, slot)) ?? '').trim();

/** The highlights that stand in a document, by their 📌. The ledger has them all, but for what a closed tab or another device kept from being
 *  recorded, and that was copied a second time until 2026-12-25 (up to `LEDGER_CHECKPOINT`). Papers have looked for the 📌 from the start. */
const standingIn = async (doc: PluginRem): Promise<Set<string>> => marksOn(await doc.getDescendants(), []);

async function missingFrom(es: ExistingSource, highlights: ReadwiseHighlight[]): Promise<Missing> {
  const missing = highlights.filter((h) => !es.ledger.has(String(h.id)));
  return sortOut(missing, missing.length ? await standingIn(es.rem) : new Set());
}
/** Highlights that no ledger has, by whether they stand there. */
function sortOut(highlights: ReadwiseHighlight[], standing: Set<string>): Missing {
  const stands = (h: ReadwiseHighlight): boolean => standing.has(String(h.id));
  return { highlights: highlights.filter((h) => !stands(h)), unrecorded: highlights.filter(stands).map((h) => String(h.id)) };
}

/** Read the ledger, retrying once. Unlike `getProp` this does NOT swallow a failure: a read that
 *  returns '' on error would be parsed as an EMPTY ledger, and writing that back would erase the
 *  document's whole dedup record and re-copy every highlight next run. Callers must let it throw so
 *  the row fails loudly and is retried instead. (An unset slot still reads as '' → an empty Set, which
 *  is correct for a document that has never been written to.) */
async function readLedger(rem: PluginRem, log?: SyncLog): Promise<Set<string>> {
  try {
    return parseLedger(await readSlotStrict(rem, SOURCE_SLOTS.syncedHighlightIds), log);
  } catch (err) {
    log?.log('apply', `  ledger read failed (${errMsg(err)}) — retrying once.`);
    await sleepMs(250);
    return parseLedger(await readSlotStrict(rem, SOURCE_SLOTS.syncedHighlightIds), log);
  }
}

/** Write the ledger, retrying once after a short pause: a highlight that it lacks is known by its 📌 only for as long as the user keeps it,
 *  and comes back once it is deleted. */
async function writeLedger(rem: PluginRem, ids: Set<string>, log?: SyncLog): Promise<void> {
  try {
    await setProp(rem, SOURCE_SLOTS.syncedHighlightIds, serializeLedger(ids));
  } catch (err) {
    log?.log('apply', `  ledger write failed (${errMsg(err)}) — retrying once.`);
    await sleepMs(250);
    await setProp(rem, SOURCE_SLOTS.syncedHighlightIds, serializeLedger(ids));
  }
}

// ───────────────────────── Context build + existing scan ─────────────────────────

/** The Incremental Everything enrolment rule the two settings ask for (`wanted`), and the one this run
 *  can follow (`mode`: 'off' when IE is not running). A never-set "…Reader sources only once archived"
 *  reads as its default, ON. */
async function readIncrementalMode(
  plugin: RNPlugin,
  log?: SyncLog
): Promise<{ wanted: IncrementalMode; mode: IncrementalMode }> {
  if (!(await plugin.settings.getSetting<boolean>(SETTINGS.initIncremental))) return { wanted: 'off', mode: 'off' };
  const readerGate = (await plugin.settings.getSetting<boolean>(SETTINGS.readerOnlyWhenArchived)) !== false;
  const wanted: IncrementalMode = readerGate ? 'readerWhenArchived' : 'always';
  if (!(await findPowerup(plugin, IE.powerup))) {
    log?.log(
      'plan',
      'Incremental Everything is not installed or not enabled — no source will be made incremental.'
    );
    return { wanted, mode: 'off' };
  }
  return { wanted, mode: wanted };
}

const wereHereKey = (powerupRem: PluginRem): string => `${SOURCES_HERE_KEY}:${powerupRem._id}`;

/** The sources that have ever been copied here (`SOURCES_HERE_KEY`). A failure stops nothing: one whose document was deleted counts as new. */
async function readWereHere(plugin: RNPlugin, powerupRem: PluginRem, log?: SyncLog): Promise<Map<number, string>> {
  try {
    return new Map((await plugin.storage.getSynced<[number, string][]>(wereHereKey(powerupRem))) ?? []);
  } catch (err) {
    log?.log('plan', `Could not read which sources were copied before (${errMsg(err)}): one whose document you deleted is offered as new.`);
    return new Map();
  }
}

/** Remember which sources are here: at the start of an apply, in case the tab is closed in it, and at the end. After a failed read nothing is
 *  written: that would forget all the others. */
async function rememberSources(plugin: RNPlugin, powerupRem: PluginRem, ctx: SyncContext, log?: SyncLog): Promise<void> {
  try {
    const known = new Map((await plugin.storage.getSynced<[number, string][]>(wereHereKey(powerupRem))) ?? []);
    const news = [...ctx.areHere].filter(([id, doc]) => known.get(id) !== doc);
    news.push(...[...ctx.wereHere].filter(([id]) => !known.has(id) && !ctx.areHere.has(id))); // a document that stands outside `Sources`
    for (const [id, doc] of news) known.set(id, doc);
    if (news.length) await plugin.storage.setSynced(wereHereKey(powerupRem), [...known]);
  } catch (err) {
    log?.log('apply', `Could not remember which sources are copied (${errMsg(err)}).`);
  }
}

/** Build a SyncContext from the popup's inputs (tag filter, included categories and the Reader map are
 *  all read/fetched by the popup and passed in), read the colour and Incremental Everything settings,
 *  and scan existing sources. `incMode` overrides the settings — for the test suite, which must not
 *  depend on (or change) the account's settings; `incWanted` (default: `incMode`) lets it stage "the
 *  option is on but IE is not running" without switching IE off. */
export async function buildSyncContext(
  plugin: RNPlugin,
  opts: {
    tagList: string[];
    included: Set<Category>;
    readerByExternalId: Map<string, ReaderInfo>;
    readerComplete: boolean;
    incMode?: IncrementalMode;
    incWanted?: IncrementalMode;
    log?: SyncLog;
  }
): Promise<SyncContext> {
  // Every property read below goes through the Readwise Source powerup. While it is NOT registered
  // (seen live 2026-11-24 after a plugin-host restart: "Cannot find powerup readwise-source") each
  // visible property reads as empty, so the preview staged a bogus "Will update source" row for EVERY
  // document. The apply already refuses in that state; the preview now refuses too.
  const sourcePowerup = await findPowerup(plugin, SOURCE_POWERUP);
  if (!sourcePowerup) {
    const msg = `${notRegistered('Readwise Source')} Nothing was compared.`;
    opts.log?.log('plan', `ERROR (precondition): ${msg}`);
    throw new Error(msg);
  }
  const applyColors = (await plugin.settings.getSetting<boolean>(SETTINGS.applyColors)) ?? false;
  const showLocation = (await plugin.settings.getSetting<boolean>(SETTINGS.showLocation)) ?? false;
  const modes = opts.incMode
    ? { wanted: opts.incWanted ?? opts.incMode, mode: opts.incMode }
    : await readIncrementalMode(plugin, opts.log);
  const incMode = modes.mode;
  opts.log?.log(
    'plan',
    `Incremental Everything: ${
      incMode === 'off'
        ? modes.wanted === 'off'
          ? 'off'
          : 'wanted, but not running — nothing will be enrolled'
        : incMode === 'always'
          ? 'enrol every new source, and any that gains a highlight'
          : 'enrol each source once — at its first sync, or (a Reader source still being read) when it moves into the Archive'
    }.`
  );
  const everyDoc = await sourcePowerup.taggedRem();
  const ctx: SyncContext = {
    tagList: opts.tagList,
    included: opts.included,
    applyColors,
    showLocation,
    readerByExternalId: opts.readerByExternalId,
    readerComplete: opts.readerComplete,
    lookupCache: new Map(),
    childNameMaps: new Map(),
    refNameCache: new Map(),
    orphanDocNames: [],
    doubledDocNames: [],
    existingSources: [],
    knownDocs: new Set(everyDoc.map((doc) => doc._id)),
    sourceByBookId: new Map(),
    wereHere: await readWereHere(plugin, sourcePowerup, opts.log),
    areHere: new Map(),
    incMode,
    incWanted: modes.wanted,
    incSetup: undefined,
  };
  await scanExistingSources(plugin, ctx, opts.log);
  // A renamed or moved folder isn't seen, and RemNote finds nothing by name in the first seconds after a page load: then EVERY source would be
  // offered as new.
  if (!ctx.existingSources.length && !ctx.orphanDocNames.length && ctx.knownDocs.size)
    throw new Error(
      `Remnote has ${ctx.knownDocs.size} source document(s), but none of them under Readwise/Sources, so their sources would be imported a second ` +
        'time. Have you renamed or moved Readwise or Sources? Put it back: "Readwise" at the top level, with "Sources" in it. Have you moved the ' +
        'documents? Move one back. Then press Refresh.'
    );
  // The user has moved the document of a source somewhere else: it isn't new either, whatever is remembered of it.
  const inSources = new Set(ctx.existingSources.map((es) => es.rem._id));
  for (const doc of everyDoc) {
    const id = inSources.has(doc._id) ? 0 : Number(await readSlotStrict(doc, SOURCE_SLOTS.userBookId));
    if (id && !ctx.wereHere.has(id)) ctx.wereHere.set(id, doc._id);
  }
  return ctx;
}

/** One pass over `Sources/` children (skipping structural rems + non-source docs) building the
 *  identity maps and reading each source's baseTitle + ledger. */
async function scanExistingSources(plugin: RNPlugin, ctx: SyncContext, log?: SyncLog): Promise<void> {
  const sourcesDoc = await findSourcesParent(plugin);
  if (!sourcesDoc) return;
  let n = 0;
  for (const child of await sourcesDoc.getChildrenRem()) {
    if (!(await child.hasPowerup(SOURCE_POWERUP))) continue; // a non-source doc the user added — leave it
    // STRICT read, with one retry: `getProp` would swallow a transient failure and return '', which is
    // indistinguishable from an unset slot — and a doc wrongly judged identity-less is re-created as a
    // SECOND full copy of the same source. Better to fail the preview loudly and be re-run.
    // So with the title and the author, without which the preview offered to change the document's name, and the category, which tells a
    // "… - Supplement" document.
    const readIdentity = async () => ({
      userBookIdStr: await readSlotStrict(child, SOURCE_SLOTS.userBookId),
      storedBase: await readSlotStrict(child, SOURCE_SLOTS.baseTitle),
      authorRt: await child.getPowerupPropertyAsRichText(SOURCE_POWERUP, SOURCE_SLOTS.author),
      categoryRt: await child.getPowerupPropertyAsRichText(SOURCE_POWERUP, SOURCE_SLOTS.category),
    });
    const { userBookIdStr, storedBase, authorRt, categoryRt } = await readIdentity().catch(async (err) => {
      log?.log('plan', `Identity read failed for a source doc (${errMsg(err)}) — retrying once.`);
      await sleepMs(250);
      return readIdentity();
    });
    const userBookId = Number(userBookIdStr);
    if (!userBookIdStr || !Number.isFinite(userBookId)) {
      // Genuinely identity-less: a doc left by a create the browser killed between tagging and stamping
      // the id. Skipped (add-only never deletes) — but SURFACED in the plan, because syncing on top of
      // it silently creates a second copy of that source.
      const orphanName = await remName(plugin, child);
      ctx.orphanDocNames.push(orphanName || '(untitled)');
      log?.log('plan', `WARNING: source doc "${orphanName}" carries the powerup but no Readwise book id — ignored (leftover of a failed create?); delete it by hand, or its source will be imported a second time.`);
      continue;
    }
    const externalId = await getProp(child, SOURCE_SLOTS.externalId);
    const name = await remName(plugin, child);
    // The Author property drives every display name now (`Author - Title`), so read it for EVERY doc
    // rather than lazily for colliding ones.
    const author = await slotToComparable(plugin, ctx.refNameCache, authorRt);
    // An Author reference whose target rem is gone resolves to '' — indistinguishable from "no author",
    // which would drop the author from the document's title for good. Flag it instead.
    let authorDangling = false;
    for (const el of authorRt ?? []) {
      if (typeof el === 'string') continue;
      const obj = el as { i?: string; _id?: string };
      if (obj.i === 'q' && obj._id && (await resolveRefName(plugin, ctx.refNameCache, obj._id)) === '') {
        authorDangling = true;
        break;
      }
    }
    const category = await slotToComparable(plugin, ctx.refNameCache, categoryRt);
    // (baseTitle was read strictly above: a swallowed failure here would fall back to parsing the doc
    // name, which can permanently rewrite a title.)
    const baseTitle = storedBase || rawTitleFromName(name, author);
    // Strict too: a silently-empty ledger here is the dedup record for the whole document.
    const ledger = await readLedger(child, log);
    const es: ExistingSource = { rem: child, userBookId, externalId, baseTitle, author, authorDangling, category, name, ledger };
    ctx.existingSources.push(es);
    n += 1;
    const prev = ctx.sourceByBookId.get(userBookId);
    if (prev)
      log?.log('plan', `WARNING: two source docs share Readwise book id ${userBookId} ("${prev.name}" / "${name}") — only the OLDEST is synced; merge or delete the other by hand.`);
    if (prev) ctx.doubledDocNames.push(name);
    if (!prev || child.createdAt < prev.rem.createdAt) ctx.sourceByBookId.set(userBookId, es);
  }
  log?.log('plan', `Scanned ${n} existing source doc(s).`);
}

// ───────────────────────── Desired metadata + title disambiguation ─────────────────────────

const categoryLabelOf = (source: ReadwiseSource): string => {
  const c = (source.category ?? '').trim().toLowerCase() as Category;
  return CATEGORY_LABEL[c] ?? (source.category ?? '').trim();
};

/** Reader info for a source (only reader sources have an external_id). */
const readerInfoOf = (source: ReadwiseSource, ctx: SyncContext): ReaderInfo | undefined =>
  source.external_id ? ctx.readerByExternalId.get(source.external_id) : undefined;

/** Whether the user has finished a source, by its Reader doc id (see `DoneState`). Takes the id rather
 *  than the source so an existing doc can be judged by its stored `externalId` when Readwise did not
 *  return it. Same three-way logic as `desiredLocation`, so it agrees with the Location property (a place that Reader has added since is
 *  unknown there, and `reading` here). */
function doneStateOf(externalId: string | null | undefined, ctx: SyncContext): DoneState {
  const ext = (externalId ?? '').trim();
  if (!ext) return 'no-signal';
  const info = ctx.readerByExternalId.get(ext);
  if (info) return info.location === READER_ARCHIVE ? 'archived' : 'reading';
  return ctx.readerComplete ? 'no-signal' : 'unknown';
}

/** Desired Location label. `known:false` = a reader source missing from an INCOMPLETE Reader map (the
 *  sweep failed mid-way), or at a place that Reader has added since: leave an existing location alone / write none on create, rather
 *  than assert "Not in Reader". When the sweep completed, a reader source missing from the map really is gone from
 *  Reader → "Not in Reader". Non-Reader sources (no external_id) are always "Not in Reader". */
function desiredLocation(source: ReadwiseSource, ctx: SyncContext): { label: string; known: boolean } {
  if (!source.external_id) return { label: NOT_IN_READER, known: true };
  const info = ctx.readerByExternalId.get(source.external_id);
  const label = info && LOCATION_LABEL[info.location ?? ''];
  if (info) return label ? { label, known: true } : { label: '', known: false };
  return ctx.readerComplete ? { label: NOT_IN_READER, known: true } : { label: '', known: false };
}

/** The source's own URL, else (Reader sources) the Reader doc's source URL. Empty-string-safe. */
const linkOf = (source: ReadwiseSource, ctx: SyncContext): string =>
  (source.source_url ?? '').trim() || (readerInfoOf(source, ctx)?.sourceUrl ?? '').trim();

/** The source's summary: the one in Reader, else the export's. The export has only what came with the page or what Reader had made by itself
 *  by the first highlight: often nothing, and never a summary that the user has asked for, written or corrected. (Of 410 sources compared on
 *  2026-12-30, 45 had one only in Reader, 9 a different one there, and none had one only in the export.) */
const summaryOf = (source: ReadwiseSource, ctx: SyncContext): string =>
  (readerInfoOf(source, ctx)?.summary ?? '').trim() || (source.summary ?? '').trim();

/** The two Readwise URLs for the source (classic + Reader), in order, blanks dropped. */
const readwiseUrlsOf = (source: ReadwiseSource, ctx: SyncContext): string[] =>
  [source.readwise_url, readerInfoOf(source, ctx)?.url].map((u) => (u ?? '').trim()).filter(Boolean);

/** A name-disambiguation candidate (existing or new). `base` is already `Author - Title`. */
interface NameEntry {
  base: string;
  userBookId: number;
  category: string;
  assign: (name: string) => void;
}

/** Build the display name at a given escalation depth (0=base, 1=+category, 2=+[id]). The author is
 *  already part of the base, so the old "+author" step is gone. Empty components are skipped (they
 *  don't appear and don't disambiguate — the depth keeps rising, with [id] guaranteeing uniqueness). */
function nameAtDepth(base: string, category: string, userBookId: number, depth: number): string {
  const comps = [category, `[${userBookId}]`].slice(0, depth).filter(Boolean);
  return [base, ...comps].join(DISAMBIG_SEP);
}

/**
 * Compute the symmetric, collision-disambiguated display name for every source (existing + new),
 * grouping by `Author - Title` built from the stored `baseTitle` + Author property (the doc name is
 * never parsed). All members of a colliding group get the next component together:
 * `Author - Title` → `Author - Title — Category` → `Author - Title — Category — [id]`.
 * `skipRemIds` leaves docs out entirely: supplement docs a staged merge will delete (they share their
 * main doc's title+author and would otherwise force a needless escalation), and docs whose author
 * can't be trusted this run.
 * Returns name maps keyed by existing rem id and by new userBookId.
 */
function computeDisplayNames(
  ctx: SyncContext,
  newSources: ReadwiseSource[],
  skipRemIds: Set<string>,
  /** Rem id → the source Readwise returned for it THIS run. Fresher than the stored slots, so a
   *  title/author change in Readwise actually renames the document (using only the stored baseTitle
   *  would compare a doc's name against a name derived from itself, and never stage a rename). */
  fetchedByRem: Map<string, ReadwiseSource>,
  /** Existing docs that are SUPPLEMENT DOCUMENTS — their name carries the ` - Supplement` suffix, which
   *  also keeps them from colliding with the main document they share a title and author with. */
  supplementDocRemIds: Set<string>,
  /** Sources being created AS supplement documents this run — same suffix. */
  newSupplementBookIds: Set<number>,
  log?: SyncLog
): { existingName: Map<string, string>; newName: Map<number, string> } {
  const existingName = new Map<string, string>();
  const newName = new Map<number, string>();

  const entries: NameEntry[] = [];
  for (const es of ctx.existingSources) {
    if (skipRemIds.has(es.rem._id)) continue;
    // Only the canonical (oldest) doc for a book id is named: two docs sharing an id would otherwise
    // escalate to the SAME `… — [id]` name, since the id is the last disambiguator.
    if (ctx.sourceByBookId.get(es.userBookId)?.rem._id !== es.rem._id) continue;
    const fetched = fetchedByRem.get(es.rem._id);
    const suffix = supplementDocRemIds.has(es.rem._id) ? SUPPLEMENT_DOC_SUFFIX : '';
    entries.push({
      base:
        (fetched
          ? displayBase(baseTitleOf(fetched), (fetched.author ?? '').trim())
          : displayBase(es.baseTitle, es.author)) + suffix,
      userBookId: es.userBookId,
      category: fetched ? categoryLabelOf(fetched) : es.category,
      assign: (name) => existingName.set(es.rem._id, name),
    });
  }
  for (const s of newSources) {
    entries.push({
      base:
        displayBase(baseTitleOf(s), (s.author ?? '').trim()) +
        (newSupplementBookIds.has(s.user_book_id) ? SUPPLEMENT_DOC_SUFFIX : ''),
      userBookId: s.user_book_id,
      category: categoryLabelOf(s),
      assign: (name) => newName.set(s.user_book_id, name),
    });
  }

  // Group by the full `Author - Title` base; singletons stay clean.
  const byBase = new Map<string, NameEntry[]>();
  for (const e of entries) (byBase.get(nameKey(e.base)) ?? byBase.set(nameKey(e.base), []).get(nameKey(e.base))!).push(e);

  for (const group of byBase.values()) {
    if (group.length === 1) {
      group[0].assign(group[0].base);
      continue;
    }
    // Escalate symmetrically.
    const depth = new Map<NameEntry, number>(group.map((e) => [e, 1] as const));
    const nameOf = (e: NameEntry): string => nameAtDepth(e.base, e.category, e.userBookId, depth.get(e)!);
    for (let pass = 0; pass < 2; pass++) {
      const byName = new Map<string, NameEntry[]>();
      for (const e of group) (byName.get(nameKey(nameOf(e))) ?? byName.set(nameKey(nameOf(e)), []).get(nameKey(nameOf(e)))!).push(e);
      for (const same of byName.values()) if (same.length > 1) for (const e of same) depth.set(e, Math.min(2, depth.get(e)! + 1));
    }
    for (const e of group) e.assign(nameOf(e));
    log?.log('plan', `Disambiguated ${group.length} sources sharing "${group[0].base}".`);
  }
  return { existingName, newName };
}

// ───────────────────────── Slot writers ─────────────────────────

async function writeAuthor(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem, author: string): Promise<void> {
  const a = author.trim();
  if (!a) return void (await setProp(rem, SOURCE_SLOTS.author, []));
  const ref = await ensureRefRem(plugin, ctx, HIERARCHY.authors, a);
  await setProp(rem, SOURCE_SLOTS.author, await refValue(plugin, ref));
}

async function writeCategory(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem, label: string): Promise<void> {
  const l = label.trim();
  if (!l) return void (await setProp(rem, SOURCE_SLOTS.category, []));
  const ref = await ensureRefRem(plugin, ctx, HIERARCHY.categories, l);
  await setProp(rem, SOURCE_SLOTS.category, await refValue(plugin, ref));
}

/** Find-or-create the child named `name` under `parent` — one level of the Dates tree. A new one goes
 *  in date ORDER among its siblings (their names are zero-padded numbers, so text order is date order);
 *  setParent alone would prepend it. */
async function ensureDateChild(plugin: RNPlugin, ctx: SyncContext, parent: PluginRem, name: string): Promise<PluginRem> {
  const found = await oldestChildByName(plugin, ctx, parent, name);
  if (found) return found;
  const kids = await parent.getChildrenRem();
  let pos = kids.length;
  for (let i = 0; i < kids.length; i++) {
    const n = (await remName(plugin, kids[i])).trim();
    if (/^\d+$/.test(n) && n > name) { // (not a note of the user's, or RemNote's hidden search portal)
      pos = i;
      break;
    }
  }
  const rem = await createNamed(plugin, parent, name, pos);
  registerChildName(ctx, parent, name, rem);
  return rem;
}

/** The `Readwise/Dates` path for `parts` ([year, month, day]): the year under the Dates doc, the month
 *  under the year, the day under the month — as Remzot's `Zotero/Dates`. One rem per level. */
async function ensureDatePathRems(plugin: RNPlugin, ctx: SyncContext, parts: string[]): Promise<PluginRem[]> {
  let parent = await ensureLookupDoc(plugin, ctx, HIERARCHY.dates);
  const rems: PluginRem[] = [];
  for (const part of parts) {
    parent = await ensureDateChild(plugin, ctx, parent, part);
    rems.push(parent);
  }
  return rems;
}

/** Write the Date slot: the path's rems as references joined by "-" (‹2024›-‹05›-‹17›), so each part
 *  links to every source from that year, month or day. Nothing to write without a dated highlight. */
async function writeDate(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem, parts: string[]): Promise<void> {
  if (!parts.length) return;
  const rems = await ensureDatePathRems(plugin, ctx, parts);
  let b = plugin.richText.rem(rems[0]._id);
  for (let i = 1; i < rems.length; i++) b = b.text('-').rem(rems[i]._id);
  await setProp(rem, SOURCE_SLOTS.date, await b.value());
}

async function writeLocation(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem, label: string): Promise<void> {
  const l = label.trim() || NOT_IN_READER;
  const ref = await ensureRefRem(plugin, ctx, HIERARCHY.locations, l);
  await setProp(rem, SOURCE_SLOTS.location, await refValue(plugin, ref));
}

async function writeLink(plugin: RNPlugin, rem: PluginRem, url: string): Promise<void> {
  const u = url.trim();
  const lr = u ? await plugin.rem.createLinkRem(u, false) : undefined;
  await setProp(rem, SOURCE_SLOTS.link, lr ? await refValue(plugin, lr) : u ? [u] : []);
  // The RAW url goes beside the reference, which can't be compared back to a url (see SOURCE_SLOTS.linkUrl). LAST: it is all that
  // the next sync compares, so written first it hid a link that was never changed (random weeks, 2026-12-25).
  await setProp(rem, SOURCE_SLOTS.linkUrl, u ? [u] : []);
}

async function writeReadwiseUrls(plugin: RNPlugin, rem: PluginRem, urls: string[]): Promise<void> {
  if (urls.length === 0) return void (await setProp(rem, SOURCE_SLOTS.readwiseUrl, []));
  const ids: string[] = [];
  for (const u of urls) {
    const lr = await plugin.rem.createLinkRem(u, false);
    if (lr) ids.push(lr._id);
  }
  // Fall back to plain text when ANY url failed to get a link rem, not just when they all did: writing
  // only the ones that worked leaves the slot looking TRUNCATED to the repair pass ('short'), which
  // would restage a row the writer cannot satisfy. `slotHealth`'s `refs > 0` clause then reads this
  // plain-text form as healthy.
  if (ids.length < urls.length) return void (await setProp(rem, SOURCE_SLOTS.readwiseUrl, [urls.join('\n')]));
  let b = plugin.richText.rem(ids[0]);
  for (let i = 1; i < ids.length; i++) b = b.text('\n').rem(ids[i]);
  await setProp(rem, SOURCE_SLOTS.readwiseUrl, await b.value());
}

async function writeCover(plugin: RNPlugin, rem: PluginRem, url: string): Promise<void> {
  const u = url.trim();
  if (!u) return void (await setProp(rem, SOURCE_SLOTS.cover, []));
  const write = async (): Promise<void> => setProp(rem, SOURCE_SLOTS.cover, await plugin.richText.image(u).value());
  // A url RemNote's image element rejects must never fail the source write — but it must not leave
  // the slot EMPTY either: the structural repair pass reads an empty slot as corrupt and would
  // restage the identical row on every single sync. Storing the raw url as text keeps the state
  // stable (and still tells the user what the cover was meant to be). It stays for good, so a second try comes first.
  await write()
    .catch(write)
    .catch(() => setProp(rem, SOURCE_SLOTS.cover, [u]).catch(() => undefined));
}

/** Append a plain body bullet (write-once summary / document_note) at `position`. No-op when empty. */
async function appendBodyBullet(plugin: RNPlugin, parent: PluginRem, text: string, position: number): Promise<void> {
  const t = text.trim();
  if (!t) return;
  const b = await plugin.rem.createRem();
  if (!b) throw new Error('createRem returned undefined for the summary or the note');
  await b.setParent(parent, position); // parent first: under the Readwise root it's removable on rollback
  await b.setText([t]);
}

/** Find (or create, as the LAST child) a source doc's `Supplements` header-1 rem. Idempotent. */
async function ensureSupplementsRem(plugin: RNPlugin, doc: PluginRem): Promise<PluginRem> {
  const children = await doc.getChildrenRem();
  const found = await findSupplementsRem(children);
  if (found) return found;
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error('createRem returned undefined for the Supplements header');
  try {
    await place(plugin, rem, doc, children.length); // last child — supplements sit below the source's own highlights
    // Header 1 — and NOT merely cosmetic: it is how the section is recognised next run, so that a plain
    // bullet reading "Supplements" can never be mistaken for it. So it comes BEFORE the text, and must work: a
    // plain "Supplements" that a closed tab left behind stayed, beside the second one that the next sync made.
    await rem.setFontSize('H1');
    await rem.setText([SUPPLEMENTS_HEADER]);
  } catch (err) {
    await rem.remove().catch(() => undefined);
    throw err;
  }
  return rem;
}

/** The document's `Supplements` section header, or undefined. ONLY a real header-1 counts: a plain
 *  bullet whose text happens to be "Supplements" — an imported highlight, or one the user typed — must
 *  never be adopted, or the plugin nests its content under a rem the user owns (verified 2026-09-05:
 *  taking the last text match did exactly that). The LAST H1 wins, since ours is always appended last. */
async function findSupplementsRem(children: PluginRem[]): Promise<PluginRem | undefined> {
  for (const c of [...children].reverse()) {
    if (!isSupplementsRem(c)) continue;
    if ((await c.getFontSize()) === 'H1') return c; // a failure stops the row: taken for "no heading", it brought a second one
  }
  return undefined;
}

/** Where a highlight's 📌 leads; undefined for any other bullet. */
const pinOf = (rem: PluginRem): string | undefined => {
  for (const el of rem.text ?? []) if (typeof el !== 'string' && el.i === 'm' && el.text === '📌') return (el as { iUrl?: string }).iUrl ?? '';
  return undefined;
};

/** Where a source doc's OWN next highlight goes: at the end, but ABOVE the `Supplements` header so that section stays last. Not above
 *  it, though, when the user has moved it up, with highlights of the source's own below it: they would go to the top. */
async function ownHighlightStart(doc: PluginRem): Promise<number> {
  const children = await doc.getChildrenRem();
  const header = await findSupplementsRem(children);
  const i = header ? children.findIndex((c) => c._id === header._id) : children.length;
  return children.slice(i + 1).some((c) => pinOf(c) !== undefined) ? children.length : i;
}

const lookOf = (ctx: SyncContext): HighlightLook => ({ colors: ctx.applyColors, location: ctx.showLocation });

// ───────────────────────── Incremental Everything (optional) ─────────────────────────

/**
 * One of an incremental parent's IE slots as trimmed text, '' when it has none. `getPowerupProperty`
 * answers UNDEFINED — not '' as its type says — for a slot never set, and the original Incremental
 * Everything has no `rotation` slot at all. Unguarded, a `Readwise` or `Sources` doc tagged incremental
 * without a priority made EVERY enrolment fail on `.trim()` of undefined (found live 2026-11-24; the
 * inheritance had read the slots that way since the first version, 2026-06-21). A failed read falls
 * back to IE's default like an empty one.
 */
async function readIeSlot(rem: PluginRem, slot: string): Promise<string> {
  try {
    const v = await rem.getPowerupProperty(IE.powerup, slot);
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Whether the running Incremental Everything registers `slot`, asked by IE's own code. First Added and
 * Rotation are registered only by mo's fork (incremental-everything-mo), not by the original IE. RemNote
 * answers `getPowerupSlotByCode` for a VISIBLE slot — both are visible in the fork — and THROWS for a
 * hidden one and for a code the running IE doesn't register (Remzot's live test, 2026-11-30); a lookup
 * that fails for any other reason answers false too, so the log says "not found", not "not there". Never
 * looked up by NAME: the fork's slot rems stay in the KB after the original IE replaces it, and RemNote
 * DROPS a write to a slot the running IE doesn't register without a word — a name match there made
 * Remzot's log claim writes that never happened. Ported from Remzot v0.6.2 (`2c3cc02`), 2026-12-01.
 */
async function hasIeSlot(plugin: RNPlugin, slot: string): Promise<boolean> {
  try {
    return !!(await plugin.powerup.getPowerupSlotByCode(IE.powerup, slot));
  } catch {
    return false;
  }
}

/** Today's daily document as a reference — IE's dates point at it. Asked twice, 250 ms apart: RemNote
 *  makes a missing daily doc on the first ask, and IE's own init notes that two asks at once can leave
 *  one answered with nothing (`initIncrementalRem`). `retry` false asks once: after it has failed twice
 *  in a run, until an ask succeeds again — otherwise every enrolment paid the wait and then failed anyway
 *  (review finding 6, 2026-12-01). */
async function todayDocRef(plugin: RNPlugin, retry = true): Promise<RichTextInterface | undefined> {
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    if (attempt) await new Promise<void>((r) => setTimeout(r, 250));
    const dailyDoc = await plugin.date.getDailyDoc(new Date());
    if (dailyDoc) return await plugin.richText.rem(dailyDoc).value();
  }
  return undefined;
}

/**
 * What `enrolIncremental` needs, resolved once per run (memoized on ctx); null when the run's mode is
 * `off` or Incremental Everything isn't running — cached too, so the log says so once. First Added and
 * Rotation are written only when the running IE registers them (`hasIeSlot`).
 */
async function getIncSetup(plugin: RNPlugin, ctx: SyncContext, log?: SyncLog): Promise<IncSetup | null> {
  if (ctx.incSetup !== undefined) return ctx.incSetup;
  let setup: IncSetup | null = null;
  // The mode the PREVIEW was computed under, not a fresh settings read: the apply does what was shown.
  if (ctx.incMode !== 'off') {
    if (!(await findPowerup(plugin, IE.powerup))) {
      log?.log('apply', 'Incremental Everything not installed or not enabled — skipped making sources incremental.');
    } else {
      const firstAdded = await hasIeSlot(plugin, IE.firstAddedSlot);
      const rotation = await hasIeSlot(plugin, IE.rotationSlot);
      setup = { firstAdded, rotation, inherited: new Map(), dailyDocMissed: false };
      log?.log(
        'apply',
        `Incremental setup: ${rotation ? 'a' : 'no'} Rotation slot found, ${firstAdded ? 'a' : 'no'} First Added slot found.`
      );
    }
  }
  ctx.incSetup = setup;
  return setup;
}

/**
 * The priority and Rotation a rem starts with, by where it is: `place` is what a paper's heading is under
 * (its page), and left out for a source doc, which is in `Readwise/Sources`. The closest incremental rem
 * from there upwards passes on its priority, and its Rotation unless that is "Default", as IE's
 * getInitialPriority / getInitialRotation do. The priority is read as IE reads one (`parseInt`: "35.5" →
 * 35, "12abc" → 12; no number → IE's default) and kept within 0–100: IE clamps its own, and the original
 * IE's schema rejects a history marker outside that range, so the rem drops out of its queue (mo's fork
 * clamps one on read, since 2026-08-14). Until 2026-12-01 the parent's text was written as it stood
 * ("high" became the Priority). Not followed: IE's own enrolment also looks at CARD priorities (the rem's
 * and its ancestors'), which Remwise doesn't.
 */
async function inheritedIn(
  plugin: RNPlugin,
  place: PluginRem | undefined,
  setup: IncSetup
): Promise<{ priority: number; rotation: string }> {
  const known = setup.inherited.get(place?._id ?? '');
  if (known) return known;
  let from = place ?? (await findSourcesParent(plugin)) ?? (await plugin.rem.findByName([HIERARCHY.root], null));
  while (from && !(await from.hasPowerup(IE.powerup))) from = await from.getParentRem();
  const priority = from ? parseInt(await readIeSlot(from, IE.prioritySlot), 10) : NaN;
  const rotation = from && setup.rotation ? await readIeSlot(from, IE.rotationSlot) : '';
  const inherited = {
    priority: Number.isFinite(priority) ? Math.min(100, Math.max(0, priority)) : IE.defaultPriority,
    rotation: rotation && rotation.toLowerCase() !== IE.defaultRotation.toLowerCase() ? rotation : IE.defaultRotation,
  };
  setup.inherited.set(place?._id ?? '', inherited);
  return inherited;
}

/** Why a doc is not (re-)enrolled: it already is incremental, or the user DISMISSED it in IE — "finish
 *  this item for good" swaps `incremental` for `dismissed` — or the check itself could not be read.
 *  Undefined = free to enrol. A failed read is never taken as "free": at plan time that would offer a
 *  doc the user may have dismissed. */
async function incrementalBlocker(rem: PluginRem): Promise<'incremental' | 'dismissed' | 'unreadable' | undefined> {
  try {
    if (await rem.hasPowerup(IE.powerup)) return 'incremental';
    if (await rem.hasPowerup(IE.dismissedPowerup)) return 'dismissed';
    return undefined;
  } catch {
    return 'unreadable';
  }
}

/**
 * Take the `incremental` powerup off again. On a paper's page `removePowerup` does nothing, without a word: it would
 * delete the property rows too, and Remwise may delete only under Readwise/ (found live 2026-12-24). `removeTag`
 * takes the tag alone; RemNote doesn't show the rows that stay, and the next enrolment fills them again.
 */
async function takeOffIncremental(plugin: RNPlugin, rem: PluginRem): Promise<void> {
  await rem.removePowerup(IE.powerup);
  if (!(await rem.hasPowerup(IE.powerup))) return;
  const powerup = await findPowerup(plugin, IE.powerup);
  if (powerup) await rem.removeTag(powerup._id);
  if (await rem.hasPowerup(IE.powerup)) throw new Error('RemNote left it on');
}

/**
 * Enrol ONE doc in Incremental Everything. Returns true when it was enrolled, false when it needs no
 * enrolment (already incremental, or dismissed in IE — never re-enrolled, see `IE.dismissedPowerup`).
 * THROWS when it cannot be done, so a `toMakeIncremental` row can be marked failed; the ride-along on
 * create / add rows goes through `makeIncremental`, which swallows that. `place`: see `inheritedIn`.
 */
async function enrolIncremental(
  plugin: RNPlugin,
  rem: PluginRem,
  ctx: SyncContext,
  log?: SyncLog,
  place?: PluginRem
): Promise<boolean> {
  const blocker = await incrementalBlocker(rem);
  if (blocker === 'unreadable') throw new Error('could not read whether the doc is already incremental');
  if (blocker) {
    if (blocker === 'dismissed') log?.log('apply', '  dismissed in Incremental Everything — not re-enrolled.');
    return false;
  }
  const setup = await getIncSetup(plugin, ctx, log);
  if (!setup) throw new Error('Incremental Everything is not installed (or making sources incremental is off)');
  // Write the slots IE's initIncrementalRem writes, by IE's own codes (consts.ts `IE`): nextRepDate and
  // originalIncDate = today's daily-doc reference, the priority, and repHist = one madeIncremental marker
  // with the fields IE's own init gives it; then, only where the running IE registers them (mo's fork),
  // First Added = today and the Rotation. NOT byte-identical to IE's own enrolment: IE takes the default
  // priority from ITS settings and dates the first review today + its Initial Interval, which another
  // plugin cannot read — Remwise uses 10 (or an incremental parent's) and today.
  //
  // The daily doc comes FIRST and the powerup is taken off again if a core write fails (review finding,
  // 2026-11-24): `incrementalBlocker` reads the bare powerup as "already incremental", so a doc left
  // half-enrolled was never offered again — and without a daily doc it got no dates at all, a rem IE's
  // own init refuses to make. Remzot v0.6.2 (`2c3cc02`) added the rest, ported 2026-12-01: the marker's
  // two fields, two asks for the daily doc, and First Added / Rotation outside the undo.
  //
  // Before the history marker, the `incremental` powerup itself must have STUCK: RemNote drops writes for
  // a powerup no running plugin registers without a word (Remzot's live test, 2026-11-30), so IE stopping
  // mid-apply would otherwise leave a doc counted as enrolled — and an `mi:` row would use its move up —
  // with nothing on it. This replaced Remzot's read-back of the PRIORITY after a second review
  // (2026-12-01): a stale or empty read undid enrolments IE would have accepted (IE takes a missing
  // priority from the history entry), and every undo is a chance for IE to dismiss the doc.
  //
  // The history marker is the LAST core write (review finding 2, 2026-12-01): IE's change listener reads
  // the history straight off a rem it doesn't know yet, and a powerup that is then gone, with a history on
  // the rem, is taken for the user removing it by hand — IE DISMISSES the doc (`transferToDismissed`; the
  // suite's L12 shows it happen), and Remwise never offers a dismissed doc again. So an undo leaves no
  // history on the rem. Two narrow routes remain: IE's SESSION CACHE can still hold a history for a doc
  // IE knew before, and a history write that lands but reports failure leaves one.
  const dateRef = await todayDocRef(plugin, !setup.dailyDocMissed);
  if (!dateRef) {
    setup.dailyDocMissed = true;
    throw new Error("today's daily document could not be read, so the doc was not made incremental");
  }
  setup.dailyDocMissed = false;
  const { priority, rotation } = await inheritedIn(plugin, place, setup);
  try {
    await rem.addPowerup(IE.powerup); // in here too: a call can do its work and still report failure
    await rem.setPowerupProperty(IE.powerup, IE.nextRepDateSlot, dateRef);
    await rem.setPowerupProperty(IE.powerup, IE.originalIncDateSlot, dateRef);
    await rem.setPowerupProperty(IE.powerup, IE.prioritySlot, [String(priority)]);
    // A check that cannot be made proves nothing either way, and the enrolment stands.
    let stuck = true;
    try {
      stuck = await rem.hasPowerup(IE.powerup);
    } catch (err) {
      log?.log('apply', `  could not check that the Incremental powerup stuck (${errMsg(err)}); kept.`);
    }
    if (!stuck) throw new Error('the Incremental powerup did not stick (is Incremental Everything still running?)');
    // The interval (0: the first review is today) and nextRepMs, the date IE falls back on when it can't
    // read the Next Rep Date reference — both in IE's own madeIncremental marker (fork and upstream).
    const now = Date.now();
    const marker = { date: now, scheduled: now, eventType: 'madeIncremental', priority, interval: 0, nextRepMs: now };
    await rem.setPowerupProperty(IE.powerup, IE.repHistSlot, [JSON.stringify([marker])]);
  } catch (err) {
    // Undo, so the doc reads as not-incremental and comes back (a row next sync, or its next ride-along).
    // No marker is on the doc unless its own write was the one that failed.
    try {
      await takeOffIncremental(plugin, rem);
    } catch (undoErr) {
      log?.log('apply', `  could NOT take the half-written Incremental powerup off again (${errMsg(undoErr)}) — remove it by hand so the doc is offered again.`);
    }
    throw err;
  }
  // mo's fork only, each on its own: the enrolment stands without them (IE then shows First Added as the
  // day the rem was made incremental, and an empty Rotation as the default). Until 2026-12-01 both were
  // core writes, so under the original IE they were dropped while the log claimed them — and a RemNote
  // build that refused them would have undone every enrolment.
  const extras: string[] = [];
  if (setup.firstAdded) {
    try {
      await rem.setPowerupProperty(IE.powerup, IE.firstAddedSlot, dateRef);
      extras.push('First Added today');
    } catch (err) {
      setup.firstAdded = false;
      log?.log('apply', `  First Added not written (${errMsg(err)}); not tried again this run.`);
    }
  }
  if (setup.rotation) {
    try {
      await rem.setPowerupProperty(IE.powerup, IE.rotationSlot, [rotation]);
      extras.push(`Rotation ${rotation}`);
    } catch (err) {
      setup.rotation = false;
      log?.log('apply', `  Rotation not written (${errMsg(err)}); not tried again this run.`);
    }
  }
  log?.log('apply', `Made incremental (priority ${priority}${extras.length ? `, ${extras.join(', ')}` : ''}).`);
  return true;
}

/** `enrolIncremental` for a Zotero paper's heading. The heading's own memory records it, as a source doc's
 *  Location does: it is done once, so a heading taken out of Incremental Everything is not put back. */
async function enrolPaperHeading(
  plugin: RNPlugin,
  heading: PluginRem,
  ctx: SyncContext,
  log?: SyncLog
): Promise<boolean> {
  const rem = await plugin.rem.findOne(heading._id); // where it is now
  if (!rem || !(await rem.hasPowerup(PAPER_POWERUP)))
    throw new Error('its heading has changed since the preview — press Refresh');
  const enrolled = await enrolIncremental(plugin, rem, ctx, log, await rem.getParentRem());
  await rememberIncremental(rem, log).catch((err) =>
    log?.log('apply', `  enrolled, but its heading could not record it (${errMsg(err)}).`)
  );
  return enrolled;
}

/** The ride-along form, for an add-highlights / add-supplements row (`always` mode), a create in `always`
 *  mode, and a paper's new heading: enrolment is secondary to what that row does, so a failure is logged
 *  and never fails the row; such a doc is retried the next time it gains a highlight, as it always was, and
 *  the heading gets a row of its own at the next sync. (A create in `readerWhenArchived` mode calls
 *  `enrolIncremental` itself, holding the Location back until it has worked — see `createSourceDoc`.) A
 *  'failed' one is counted for the completion toast (`enrolFailed`), since the row itself shows ✅ (review
 *  finding 6, 2026-11-25). */
async function makeIncremental(
  plugin: RNPlugin,
  rem: PluginRem,
  ctx: SyncContext,
  log?: SyncLog,
  enrol = enrolIncremental
): Promise<'enrolled' | 'not-needed' | 'failed'> {
  try {
    return (await enrol(plugin, rem, ctx, log)) ? 'enrolled' : 'not-needed';
  } catch (err) {
    log?.log('apply', `Incremental-init failed (non-fatal): ${errMsg(err)}`);
    return 'failed';
  }
}

// ───────────────────────── Diff ─────────────────────────

const displayValue = (s: string): string => (s.trim() ? (s.length > 80 ? s.slice(0, 79) + '…' : s) : '(empty)');

/** Compare an existing source's stored slots/name against fresh Readwise metadata. Also reports what the
 *  stored Location says (`StoredLocation`; 'unreadable' when this run does not know the location and so
 *  never read it) — the memory the Incremental Everything rule needs to see a MOVE into the Archive. */
async function diffSource(
  plugin: RNPlugin,
  ctx: SyncContext,
  es: ExistingSource,
  source: ReadwiseSource,
  desiredName: string | undefined
): Promise<{ changes: FieldChange[]; storedLocation: StoredLocation }> {
  const changes: FieldChange[] = [];

  // NOTE: 'name' is the only field whose `toDisplay` is WRITTEN verbatim by applyUpdate (setText), so
  // it must carry the FULL desired name, not the truncated displayValue used for the other (preview-only) rows.
  if (desiredName && nameKey(es.name) !== nameKey(desiredName))
    changes.push({ field: 'name', fromDisplay: es.name || UNTITLED, toDisplay: desiredName });

  const curAuthor = es.author; // read once in the scan (every display name needs it)
  const wantAuthor = (source.author ?? '').trim();
  if (nameKey(curAuthor) !== nameKey(wantAuthor))
    changes.push({ field: 'author', fromDisplay: displayValue(curAuthor), toDisplay: displayValue(wantAuthor) });

  const catRt = await getSlotRichText(es.rem, SOURCE_SLOTS.category);
  const curCat = es.category; // from the scan too, where a failed read isn't taken for an empty one
  const wantCat = categoryLabelOf(source);
  if (nameKey(curCat) !== nameKey(wantCat))
    changes.push({ field: 'category', fromDisplay: displayValue(curCat), toDisplay: displayValue(wantCat) });

  const loc = desiredLocation(source, ctx);
  let locRt: RichTextInterface | undefined;
  let locHealth: SlotHealth = 'unknown';
  let storedLocation: StoredLocation = { kind: 'unreadable' };
  if (loc.known) {
    locRt = await getSlotRichText(es.rem, SOURCE_SLOTS.location);
    // Structural verdict, once, for the value diff, the repair below and the stored-Location reading.
    // With no `locRt` (unset, or a read `getSlotRichText` swallowed) `slotHealth` re-reads STRICTLY, so a
    // failed read comes back 'unknown' — never 'empty', which would look like an unfinished first sync.
    locHealth = await slotHealth(plugin, ctx.refNameCache, es.rem, SOURCE_SLOTS.location, { wantNonEmpty: true, els: locRt });
    const curLoc = await slotToComparable(plugin, ctx.refNameCache, locRt);
    // Compare only a value that was actually READ (review finding 2, 2026-11-25). A swallowed failure
    // reads as '', and staging "(empty) → Archive" off it would write the Location while
    // `storedLocation` below says 'unreadable' — using up a move into the Archive (or a first-sync retry)
    // that this run could not see. An unset slot reads strictly as 'empty' and is still compared; a
    // dangling one the first read missed is left to the repair pass.
    if ((locRt !== undefined || locHealth === 'empty') && nameKey(curLoc) !== nameKey(loc.label))
      changes.push({ field: 'location', fromDisplay: displayValue(curLoc), toDisplay: displayValue(loc.label) });
    storedLocation =
      locHealth === 'dangling'
        ? { kind: 'broken' }
        : locHealth === 'empty'
          ? { kind: 'empty' }
          : locHealth === 'ok' && locRt !== undefined
            ? { kind: 'label', label: curLoc }
            : { kind: 'unreadable' };
  }

  // Link = the v2 source_url, else the Reader doc's source URL. When neither has one — the Reader doc is unknown this run (incomplete
  // sweep), or was deleted there — the link that the document has stays: it still leads to the source. Compare against the RAW url we stored when the link was written; the
  // visible slot holds a reference whose name may be a page title, which can never equal the url.
  // Fall back to the resolved name only for documents written before that slot existed — one applied
  // row then populates it and the comparison is exact from then on.
  const wantLink = linkOf(source, ctx);
  let linkRt: RichTextInterface | undefined;
  if (wantLink) {
    const storedUrl = await getProp(es.rem, SOURCE_SLOTS.linkUrl);
    linkRt = await getSlotRichText(es.rem, SOURCE_SLOTS.link);
    const curLink = storedUrl || (await slotToComparable(plugin, ctx.refNameCache, linkRt));
    if (linkKey(curLink) !== linkKey(wantLink))
      changes.push({ field: 'link', fromDisplay: displayValue(curLink), toDisplay: displayValue(wantLink) });
  }

  // ── Self-heal a CORRUPTED slot ───────────────────────────────────────────────────────────────────
  // A slot can be broken while its value still compares EQUAL, so none of the diffs above can see it:
  // a deleted lookup/link rem leaves a dangling reference that resolves to '' (RemNote renders it as
  // "Loading"), and `link` is compared against the intact raw `linkUrl` copy rather than the reference.
  // Without this pass such a document reports "already in sync" for ever and no re-sync can repair it
  // — verified live on 2026-09-11, where 334 documents holding 567 dangling references staged 0 rows.
  // Every check is STRUCTURAL (see `slotHealth`), never a value comparison, which is what lets
  // `readwise` and `cover` be repaired here without reintroducing the phantom diffs that kept them
  // create-only. Each broken slot stages ITS OWN field, so applyUpdate rewrites exactly that slot, and
  // the row is opt-out like any other.
  const staged = new Set(changes.map((c) => c.field));
  const cache = ctx.refNameCache;
  const heal = (field: UpdatableField, health: SlotHealth, to: string): void => {
    // 'unknown' = the slot could not be READ. Staging a rewrite off a failed read is how you destroy a
    // healthy slot, so it is treated as "no opinion" and nothing is staged.
    if (health === 'ok' || health === 'unknown' || staged.has(field)) return;
    staged.add(field);
    const from = health === 'dangling' ? '(dangling ref)' : health === 'short' ? '(incomplete)' : '(missing)';
    changes.push({ field, fromDisplay: from, toDisplay: to });
  };

  // Author: the scan already walked this slot's references, so reuse its verdict rather than re-read.
  // An empty author slot needs no heal — the value diff above stages it whenever Readwise has an
  // author, and when it doesn't there is nothing to write.
  if (es.authorDangling) heal('author', 'dangling', displayValue(wantAuthor));
  heal('category', await slotHealth(plugin, cache, es.rem, SOURCE_SLOTS.category, { wantNonEmpty: !!wantCat, els: catRt }), displayValue(wantCat));
  if (loc.known) heal('location', locHealth, displayValue(loc.label)); // a known label is never blank
  // Date (R-010): repair-only — missing, broken or short — never value-diffed (see SOURCE_UPDATABLE).
  const wantDate = firstHighlightDateParts(source);
  if (wantDate.length)
    heal(
      'date',
      await slotHealth(plugin, cache, es.rem, SOURCE_SLOTS.date, { wantNonEmpty: true, wantCount: wantDate.length }),
      displayValue(wantDate.join('-'))
    );
  if (wantLink)
    heal('link', await slotHealth(plugin, cache, es.rem, SOURCE_SLOTS.link, { wantNonEmpty: true, els: linkRt }), displayValue(wantLink));

  // `readwise` + `cover` are reachable ONLY through this repair pass — they are never value-diffed.
  // The readwise repair REPLACES the whole slot, so it may run only when this run actually knows the
  // full url set: with an INCOMPLETE Reader sweep and no Reader entry for a Reader source,
  // `readwiseUrlsOf` is missing the Reader url, and "repairing" would silently drop a healthy link.
  // Same reason the link and location diffs are gated on being KNOWN this run.
  const readwiseKnown = !(source.external_id ?? '').trim() || ctx.readerComplete || !!readerInfoOf(source, ctx);
  if (readwiseKnown) {
    const wantUrls = readwiseUrlsOf(source, ctx);
    heal(
      'readwise',
      await slotHealth(plugin, cache, es.rem, SOURCE_SLOTS.readwiseUrl, {
        wantNonEmpty: wantUrls.length > 0,
        wantCount: wantUrls.length,
      }),
      displayValue(wantUrls.join(', '))
    );
  }
  const wantCover = (source.cover_image_url ?? '').trim();
  heal('cover', await slotHealth(plugin, cache, es.rem, SOURCE_SLOTS.cover, { wantNonEmpty: !!wantCover }), displayValue(wantCover));

  return { changes, storedLocation };
}

// ───────────────────────── Compute plan ─────────────────────────

export async function computeSyncPlan(
  plugin: RNPlugin,
  sources: ReadwiseSource[],
  ctx: SyncContext,
  log?: SyncLog
): Promise<SyncPlan> {
  log?.section('Compute sync plan (add-only)');
  const inReader = sources.filter((s) => s.external_id);
  log?.log('plan', `Reader has ${inReader.filter((s) => readerInfoOf(s, ctx)).length} of the ${inReader.length} source(s) that came from it.`);
  // Duplicate lookup rems are DETECTED here and folded only if the user ticks the row. Computing a plan
  // is a PREVIEW and must not write — and folding one moves children (possibly the user's own notes),
  // rewrites every rem in the KB that references it, and deletes it.
  const toFoldLookupDuplicates = await findLookupDuplicates(plugin, log);

  // SUPPLEMENT DOCUMENTS: a doc holding a supplemental's highlights because its main source wasn't in
  // RemNote when they were copied (and every doc an older version created for a supplemental — same
  // thing). They are excluded from the main-source candidates below, and once their main source exists
  // the sync stages a merge. See the two declarations below for how one is identified.
  const returned = new Map(sources.map((s) => [s.user_book_id, s] as const));
  /** EVERY supplement document — excluded from main-source candidates, suffixed, and swept for merging. What Readwise says of its source
   *  decides; for one that it no longer returns, the stored Category (else the document of a supplemental that was deleted in Readwise
   *  became a main-source candidate, collided with the real document and churned its name); and only when that is empty or refers to
   *  nothing any more, the name: EXACTLY the one we would give it, for a book can be called "Dune - Supplement" itself. The OLDEST first: of two
   *  for one supplemental that one is kept up to date, and merged; the other then has nothing new, and is left to the user. */
  const allSupplementDocs: ExistingSource[] = ctx.existingSources
    .filter((es) => {
      const source = returned.get(es.userBookId);
      if (source) return isSupplemental(source);
      return es.category ? isSupplementDocCategory(es.category) : nameIsGeneratedSupplementName(es);
    })
    .sort((a, b) => a.rem.createdAt - b.rem.createdAt);
  const supplementDocRemIds = new Set(allSupplementDocs.map((es) => es.rem._id));
  /** book id → the OLDEST holding doc for it (oldest-wins, like `sourceByBookId`): with a cross-device
   *  duplicate, every copy is still excluded above, so one can never become the other's merge target. */
  const supplementDocs = new Map<number, ExistingSource>();
  for (const es of allSupplementDocs) if (returned.has(es.userBookId) && !supplementDocs.has(es.userBookId)) supplementDocs.set(es.userBookId, es);

  /** Which highlights, of a source without a document or of popular ones that no ledger has, stand somewhere under `Sources`. The user may
   *  have moved them there by hand, and deleted their document and its ledger with it. All 📌 are read once, and only if there are any such. */
  let standing: Set<string> | undefined;
  const notElsewhere = async (highlights: ReadwiseHighlight[]): Promise<Missing> => {
    if (!standing && highlights.length) {
      const sourcesDoc = await findSourcesParent(plugin);
      standing = sourcesDoc ? await standingIn(sourcesDoc) : new Set();
    }
    return sortOut(highlights, standing ?? new Set());
  };

  const pendingNew: {
    source: ReadwiseSource;
    eligible: ReadwiseHighlight[];
    unrecorded: string[];
    supplements: ReadwiseHighlight[];
    /** A supplement document is waiting for this source to exist so it can be folded into it — so the
     *  document must be created even with nothing of its own to put in it, or neither ever converges. */
    needed?: boolean;
  }[] = [];
  const existingTouched: { es: ExistingSource; source: ReadwiseSource; eligible: ReadwiseHighlight[] }[] = [];
  const supplementals: { source: ReadwiseSource; eligible: ReadwiseHighlight[] }[] = [];
  const papers: PaperSource[] = [];
  const papersHeldBack = { titles: [] as string[], tags: [] as string[] };
  // What goes wrong with the papers must not stop the ordinary sources: this plan then has no paper rows.
  let papersError: string | undefined;
  let paperHeadings: PaperHeading[] = [];
  try {
    paperHeadings = await readPaperHeadings(plugin, log);
  } catch (err) {
    papersError = errMsg(err);
  }
  const paperBookIds = new Set(paperHeadings.flatMap((h) => [...h.bookIds]));
  let matchingHighlights = 0;
  let excludedByCategory = 0;

  for (const s of sources) {
    if (s.is_deleted) continue;
    if (!matchesCategoryFilter(s, ctx.included)) {
      excludedByCategory += 1;
      continue;
    }
    // A highlight is eligible if its OWN tags match, OR the SOURCE carries a matching book_tag (then
    // ALL its highlights come along).
    const wholeSource = sourceMatchesTagFilter(s, ctx.tagList);
    const matching = (s.highlights ?? []).filter(
      (h) => !h.is_deleted && (wholeSource || matchesTagFilter(h, ctx.tagList))
    );
    // By id: a source that changes while its export is being fetched can bring a highlight on two pages.
    const eligible = [...new Map(matching.map((h) => [h.id, h])).values()];
    matchingHighlights += eligible.length;
    // A Zotero paper's highlights go to the paper's own page (planned below), and nothing else is made for
    // it: none of what follows sees it. Its citekey is in the export's link or in Reader's; and a source that
    // a paper's heading remembers stays a paper even if its link has lost it.
    const citekey =
      paperCitekey(s.source_url ?? '') ??
      paperCitekey(readerInfoOf(s, ctx)?.sourceUrl ?? '') ??
      (paperBookIds.has(String(s.user_book_id)) ? '' : undefined);
    if (citekey !== undefined) {
      const state = ctx.incMode === 'off' ? undefined : doneStateOf(s.external_id, ctx);
      if (eligible.length) papers.push({ source: s, citekey, eligible, state, summary: summaryOf(s, ctx) });
      else if ((s.highlights ?? []).some((h) => !h.is_deleted)) {
        // The tags all of them carry, for the popup's suggestion. The filter ignores case and splits at commas.
        const tags = (s.book_tags ?? []).map((t) => t.name.trim().toLowerCase()).filter((t) => t && !t.includes(','));
        papersHeldBack.tags = papersHeldBack.titles.length ? papersHeldBack.tags.filter((t) => tags.includes(t)) : tags;
        papersHeldBack.titles.push(baseTitleOf(s));
      }
      continue;
    }
    // A supplemental is routed to its main source below — or, failing that, to a document of its own.
    if (isSupplemental(s)) {
      supplementals.push({ source: s, eligible });
      continue;
    }
    const es = ctx.sourceByBookId.get(s.user_book_id);
    // Note: a source with no eligible highlights is still a candidate — it may earn a document from
    // its supplements alone. Only entries with content are emitted as creates below.
    if (!es) {
      const { highlights, unrecorded } = await notElsewhere(eligible);
      pendingNew.push({ source: s, eligible: highlights, unrecorded, supplements: [] });
    } else existingTouched.push({ es, source: s, eligible });
  }

  log?.log('plan', `${matchingHighlights} highlight(s) match the tag filter; ${excludedByCategory} source(s) left out by the category settings.`);
  if (papersHeldBack.titles.length) log?.log('plan', `Papers that the tag filter leaves out: ${papersHeldBack.titles.join(' | ')}`);

  // What Readwise says about each existing doc THIS run — fresher than its stored slots, and what the
  // naming + the supplement join must both use, or a renamed source stops matching.
  const fetchedByRem = new Map<string, ReadwiseSource>(existingTouched.map((t) => [t.es.rem._id, t.source]));
  const mainTitleAuthorOf = (es: ExistingSource): [string, string] => {
    const f = fetchedByRem.get(es.rem._id);
    return f ? [baseTitleOf(f), (f.author ?? '').trim()] : [es.baseTitle, es.author];
  };

  // ── Join each supplemental to its MAIN source (`homeOf`, `booksFor`).
  // Candidates are existing docs (excluding supplement docs) plus the sources being created this run.
  type MainTarget = { es?: ExistingSource; pending?: (typeof pendingNew)[number]; author: string; isBook: boolean };
  /** The sources by title, books and others. */
  const byTitle = new Map<string, MainTarget[]>();
  const indexMain = (title: string, target: MainTarget): void => {
    const key = titleOnlyKey(title);
    byTitle.set(key, [...(byTitle.get(key) ?? []), target]);
  };
  for (const es of ctx.existingSources) {
    if (supplementDocRemIds.has(es.rem._id)) continue;
    const [title, author] = mainTitleAuthorOf(es);
    indexMain(title, { es, author, isBook: isBookCategory(returned.get(es.userBookId)?.category ?? es.category) });
  }
  for (const p of pendingNew) indexMain(baseTitleOf(p.source), { pending: p, author: p.source.author ?? '', isBook: isBookCategory(p.source.category) });
  /** The sources that a supplemental can belong to: those with its title and its author, else the only one with its title that can be its
   *  book. A book goes before an article or a podcast of the same name. */
  const booksFor = (title: string, author: string): MainTarget[] => {
    const named = byTitle.get(titleOnlyKey(title)) ?? [];
    const booksFirst = (list: MainTarget[]): MainTarget[] => (list.some((c) => c.isBook) ? list.filter((c) => c.isBook) : list);
    const same = booksFirst(named.filter((c) => nameKey(c.author).toLowerCase() === nameKey(author).toLowerCase()));
    if (same.length) return same;
    const close = booksFirst(named.filter((c) => canBeItsBook(c.author, title, author)));
    return close.length === 1 ? close : [];
  };

  /** Every highlight id recorded by ANY document, built once on first use. For popular highlights only, which can come to be in another
   *  document than the one they are matched with now: a source's own are looked for in its own document. */
  let allLedgerIds: Set<string> | undefined;
  const anyLedgerHas = (id: string): boolean => {
    if (!allLedgerIds) {
      allLedgerIds = new Set<string>();
      for (const es of ctx.existingSources) for (const hid of es.ledger) allLedgerIds.add(hid);
    }
    return allLedgerIds.has(id);
  };

  /** Supplement highlights to append under an EXISTING main doc's `Supplements` header. */
  const supplementsByRemId = new Map<string, { es: ExistingSource } & Missing>();
  /** New highlights for a supplement DOCUMENT — one still waiting for its main source, or one whose fold
   *  into it is staged this same run. */
  const supplementDocAdds = new Map<string, { es: ExistingSource } & Missing>();
  /** Supplement documents whose main source now EXISTS — fold them in. */
  const toMergeSupplementDocs: SupplementMerge[] = [];
  /** Supplementals with no main source and no document yet — give them one to hold the highlights. */
  const newSupplementDocs: { source: ReadwiseSource; eligible: ReadwiseHighlight[]; unrecorded: string[] }[] = [];

  const mains = ctx.existingSources
    .filter((es) => !supplementDocRemIds.has(es.rem._id))
    .sort((a, b) => a.rem.createdAt - b.rem.createdAt);
  /** Where a supplemental's highlights belong: in the document that has some of them already, else in the one of this name; of several the
   *  OLDEST (their order in `Sources/` shifts). Or in a book that is being CREATED this run. By name alone they moved on to another book, and
   *  were copied there a second time, when a title was edited in Readwise or a second book of that name came along (random weeks, 2026-12-25). */
  const homeOf = (id: number, title: string, author: string, highlightIds: string[]) => {
    const named = booksFor(title, author);
    const coming = named.flatMap((c) => c.pending ?? []);
    // Remembered too, for when no ledger tells: Readwise has replaced them all by others, say.
    const known = mains.find((es) => highlightIds.some((h) => es.ledger.has(h))) ?? mains.find((es) => es.rem._id === ctx.wereHere.get(id));
    return {
      known,
      existing: known ?? mains.find((es) => named.some((c) => c.es === es)),
      pending: coming.find((p) => !ctx.wereHere.has(p.source.user_book_id)) ?? coming[0], // rather one that will be made than one that is unticked
    };
  };
  const titleAndAuthor = (s: ReadwiseSource): [string, string] => [baseTitleOf(s), (s.author ?? '').trim()];

  for (const es of ctx.existingSources) ctx.areHere.set(es.userBookId, es.rem._id);
  for (const { source, eligible } of supplementals) {
    const { known, existing, pending } = homeOf(source.user_book_id, ...titleAndAuthor(source), (source.highlights ?? []).map((h) => String(h.id)));
    if (known && !ctx.areHere.has(source.user_book_id)) ctx.areHere.set(source.user_book_id, known.rem._id);
    /** They were here, in a document of their own or in the book's, and the user has deleted it: they don't come back with another one, but are
     *  offered like any source whose document was deleted. */
    const deleted = ctx.wereHere.has(source.user_book_id) && !ctx.areHere.has(source.user_book_id);
    // Its own document, if one was created on an earlier run (or by an older version), gets the new ones, also when it is merged this same run:
    // the merge comes after the adds and carries them over, below the older ones. (Until 2026-11-24 they waited for the next run, unseen for
    // as long as the merge stayed unticked or kept failing.)
    const to = supplementDocs.get(source.user_book_id) ?? (deleted ? undefined : existing);
    // Copied once, whichever document has recorded it or has it: also one that lost its book since, or was only partly ticked.
    const { highlights, unrecorded } = await notElsewhere(eligible.filter((h) => !anyLedgerHas(String(h.id))));
    if (!highlights.length) continue;
    if (to) {
      const adds = to === existing ? supplementsByRemId : supplementDocAdds;
      const cur = adds.get(to.rem._id);
      adds.set(to.rem._id, {
        es: to,
        highlights: [...(cur?.highlights ?? []), ...highlights],
        unrecorded: [...(cur?.unrecorded ?? []), ...unrecorded],
      });
    } else if (pending && (!deleted || ctx.wereHere.has(pending.source.user_book_id))) {
      pending.supplements.push(...highlights);
      pending.unrecorded.push(...unrecorded);
    } else {
      // No book anywhere: they are held in a document of their own.
      newSupplementDocs.push({ source, eligible: highlights, unrecorded });
      log?.log(
        'plan',
        `  supplement "${baseTitleOf(source)}": ${deleted ? 'you deleted it with its document' : 'no main source yet'} — offered with its own "${SUPPLEMENT_DOC_SUFFIX.trim()}" document, which is merged once the source has one.`
      );
    }
  }

  // Every supplement document whose book is there is merged into it, also one that has nothing new this run (every one of its highlights filtered
  // out by the tag filter, say, or no longer returned).
  for (const es of allSupplementDocs) {
    const source = returned.get(es.userBookId);
    const { existing, pending } = homeOf(es.userBookId, ...(source ? titleAndAuthor(source) : ([es.baseTitle, es.author] as const)), [...es.ledger]);
    if (existing)
      toMergeSupplementDocs.push({
        id: `mg:${es.rem._id}`,
        userBookId: es.userBookId,
        supplementName: es.name,
        supplementRem: es.rem,
        targetName: existing.name,
        targetRem: existing.rem,
        ledgerCount: es.ledger.size,
      });
    // The book is only being created this run, so the next one merges it. It gets its document even with nothing of its own: else it is never
    // created, and this one is stranded for good.
    else if (pending) pending.needed = true;
  }

  // Only sources with content (own highlights or supplements) become documents.
  const creating = pendingNew.filter((p) => p.eligible.length > 0 || p.supplements.length > 0 || p.needed);
  // Docs about to be folded in are excluded from naming: they are deleted by the merge, so renaming
  // them first would be pure churn (and they share their main doc's title+author).
  const mergingRemIds = new Set(toMergeSupplementDocs.map((m) => m.supplementRem._id));
  // One that stays is compared with Readwise like every other document (its highlights are planned above): until 2026-12-25 its name and
  // properties were never repaired, nor finished when a closed tab had cut its creation short.
  for (const { source } of supplementals) {
    const es = supplementDocs.get(source.user_book_id);
    if (!es || mergingRemIds.has(es.rem._id)) continue;
    existingTouched.push({ es, source, eligible: [] });
    fetchedByRem.set(es.rem._id, source);
  }
  // A doc whose Author reference dangles and which Readwise did NOT return this run has no trustworthy
  // author, so its desired name can't be computed — leave its name alone rather than strip the author.
  const namingSkipRemIds = new Set(mergingRemIds);
  for (const es of ctx.existingSources)
    if (es.authorDangling && !fetchedByRem.has(es.rem._id)) {
      namingSkipRemIds.add(es.rem._id);
      log?.log('plan', `Leaving "${es.name}" un-renamed: its Author reference no longer resolves (restore or re-sync that source to fix the title).`);
    }
  const newSupplementBookIds = new Set(newSupplementDocs.map((n) => n.source.user_book_id));
  const newSources = [...creating, ...newSupplementDocs].map((n) => n.source);
  const names = (news: ReadwiseSource[]) =>
    computeDisplayNames(ctx, news, namingSkipRemIds, fetchedByRem, supplementDocRemIds, newSupplementBookIds, log);
  // One whose document was deleted has no part in the names of the others: it is hardly made again, and they would be told apart from nothing.
  const { existingName, newName } = names(newSources.filter((s) => !ctx.wereHere.has(s.user_book_id)));
  const nameIfMadeAgain = newSources.some((s) => ctx.wereHere.has(s.user_book_id)) ? names(newSources).newName : newName;

  const nameForNew = (source: ReadwiseSource, isSupplementDoc: boolean): string =>
    (ctx.wereHere.has(source.user_book_id) ? nameIfMadeAgain : newName).get(source.user_book_id) ??
    displayBase(baseTitleOf(source), (source.author ?? '').trim()) + (isSupplementDoc ? SUPPLEMENT_DOC_SUFFIX : '');
  // ── Incremental Everything: who is enrolled, decided HERE so the preview shows it ──────────────────
  // `readerWhenArchived` (the default) enrols each doc ONCE, on an event: at its first sync when it is
  // archived in Reader or has no "done" signal (not in Reader); a Reader source still being read, at the
  // sync that sees it MOVE into the Archive; a Reader source this run could not place (`unknown`), on a
  // later run that can. Gaining content never enrols it. `always` is the original rule: every create,
  // and every doc that gains content. A supplement document is enrolled in NEITHER: the fold deletes
  // it, and its IE history with it (review finding 9, 2026-11-24). With the option on but IE not
  // running (`incMode` 'off'), each decision is still made under the WANTED rule — only to be counted
  // for the popup's warning (`incMissed`); nothing is staged.
  const incRule: IncrementalMode = ctx.incMode !== 'off' ? ctx.incMode : ctx.incWanted;
  const ieMissing = ctx.incMode === 'off' && ctx.incWanted !== 'off';
  const missed = new Set<string>();
  /** Stage an enrolment decision — or, while IE is not running, only count it (once per doc; not one that the popup leaves unticked). */
  const stage = (wanted: boolean, key: string, ticked = true): boolean => {
    if (wanted && ieMissing) {
      if (ticked) missed.add(key);
      return false;
    }
    return wanted;
  };
  /** Whether a doc CREATED this run is enrolled as part of its create. */
  const enrolOnCreate = (source: ReadwiseSource): boolean => {
    if (incRule === 'always') return true;
    if (incRule !== 'readerWhenArchived') return false;
    const state = doneStateOf(source.external_id, ctx);
    return state === 'archived' || state === 'no-signal';
  };
  /** Whether an EXISTING doc gaining highlights/supplements is enrolled once they land — the original
   *  "earned new content" rule, `always` mode only. A doc already incremental or DISMISSED in IE is never
   *  enrolled, so the row's hint is true. */
  const enrolOnNewContent = async (rem: PluginRem): Promise<boolean> =>
    incRule === 'always' && (await incrementalBlocker(rem)) === undefined;
  /** The event, if any, that makes an EXISTING doc due for enrolment this run (`readerWhenArchived`
   *  only): this run's done-state against what its stored Location remembers from the last one. A doc
   *  stored as Archive already — the backlog — has no event, so it is never offered. */
  const enrolEvent = (state: DoneState, stored: StoredLocation): IncrementalReason | undefined => {
    if (incRule !== 'readerWhenArchived') return undefined;
    if (state === 'archived' && stored.kind === 'label' && NON_ARCHIVE_LOCATIONS.has(nameKey(stored.label))) return 'moved';
    if ((state === 'archived' || state === 'no-signal') && stored.kind === 'empty') return 'first';
    return undefined;
  };

  const toCreateSources: SourceCreateEntry[] = [
    ...creating.map(({ source, eligible, unrecorded, supplements }) => ({
      id: `sc:${source.user_book_id}`,
      userBookId: source.user_book_id,
      name: nameForNew(source, false),
      categoryLabel: categoryLabelOf(source),
      source,
      eligible,
      unrecorded,
      supplements,
      hadDocument: ctx.wereHere.has(source.user_book_id),
      isSupplementDoc: false,
      makeIncremental: stage(enrolOnCreate(source), `sc:${source.user_book_id}`, !ctx.wereHere.has(source.user_book_id)),
    })),
    // Supplement documents: the supplemental's highlights are the document's OWN bullets (the whole
    // document is the supplement), so a later merge can move them straight into the main doc.
    ...newSupplementDocs.map(({ source, eligible, unrecorded }) => ({
      id: `sc:${source.user_book_id}`,
      userBookId: source.user_book_id,
      name: nameForNew(source, true),
      categoryLabel: categoryLabelOf(source),
      source,
      eligible,
      unrecorded,
      supplements: [] as ReadwiseHighlight[],
      hadDocument: ctx.wereHere.has(source.user_book_id),
      isSupplementDoc: true,
      // Never enrolled, in either mode: the merge into the main document deletes this doc, and IE's
      // history for it with it (review finding 9, 2026-11-24). The main document's own rule decides.
      makeIncremental: false,
    })),
  ];

  const toUpdateSources: SourceUpdateEntry[] = [];
  const toAddHighlights: SourceAddHighlights[] = [];
  const toMakeIncremental: IncrementalEntry[] = [];
  const alreadyInSync: KeptEntry[] = [];
  const touchedRemIds = new Set<string>();

  for (const { es, source, eligible } of existingTouched) {
    touchedRemIds.add(es.rem._id);
    const { changes: diffed, storedLocation } = await diffSource(plugin, ctx, es, source, existingName.get(es.rem._id));
    const { highlights: newHls, unrecorded } = await missingFrom(es, eligible);
    if (newHls.length)
      toAddHighlights.push({
        id: `ha:${es.rem._id}`,
        sourceRemId: es.rem._id,
        name: es.name,
        rem: es.rem,
        highlights: newHls,
        unrecorded,
        makeIncremental: stage(await enrolOnNewContent(es.rem), es.rem._id),
      });
    // Done = archived in Reader, and enrolment is an EVENT (the user's rule, 2026-11-25): the move into
    // the Archive since the last sync, read off the doc's stored Location — or a first-sync enrolment
    // that never happened (Location still empty). Once the new Location is written the move is used up,
    // which is what keeps a doc the user took out of IE (by any means — "Remove from Incremental Queue"
    // does not dismiss) from being offered again, and the backlog of docs archived long ago from being
    // offered at all. The make-incremental row writes that Location itself, and only AFTER the
    // enrolment worked, so a failed one comes back; unticked, it leaves the Location to the update
    // row, which records the move — "not this one". The `dismissed` check still stops a doc the user
    // finished in IE. Only docs Readwise returned and the filters let through are considered: an
    // excluded or Readwise-deleted source is not this sync's business (its Location still updates, in
    // the untouched pass below — so its move is used up too).
    let enrol = false;
    let undecided = false;
    const reason = supplementDocRemIds.has(es.rem._id) ? undefined : enrolEvent(doneStateOf(source.external_id, ctx), storedLocation);
    if (reason) {
      const blocker = await incrementalBlocker(es.rem);
      if (blocker === 'unreadable') {
        // Undecided, so this run writes no new Location either: that would use the move (or the
        // first-sync retry) up without an enrolment, for good (review finding 2, 2026-11-25).
        undecided = true;
        log?.log('plan', `  could not read whether "${es.name}" is already incremental — not offered this run, and its Location is left as it is until a sync can tell.`);
      }
      enrol = stage(blocker === undefined, es.rem._id);
      if (enrol)
        toMakeIncremental.push({ id: `mi:${es.rem._id}`, name: es.name, rem: es.rem, reason, location: desiredLocation(source, ctx).label });
    }
    const changes = undecided ? diffed.filter((c) => c.field !== 'location') : diffed;
    if (changes.length) toUpdateSources.push({ id: `su:${es.rem._id}`, name: es.name, rem: es.rem, source, changes });
    if (!changes.length && !newHls.length && !supplementsByRemId.has(es.rem._id) && !supplementDocAdds.has(es.rem._id) && !enrol)
      alreadyInSync.push({ id: `k:${es.rem._id}`, name: es.name });
    await yieldToHost(); // the repair pass added slot reads per source; keep the iframe breathing
  }

  // A supplement document gains its new highlights as ordinary bullets — one still waiting for its main
  // source, or one whose fold is staged this run (one that stays is in `existingTouched` without highlights, so these
  // ids can't clash). Never enrolled: the fold deletes it sooner or later (review finding 9, 2026-11-24).
  for (const { es, ...missing } of supplementDocAdds.values())
    toAddHighlights.push({
      id: `ha:${es.rem._id}`,
      sourceRemId: es.rem._id,
      name: es.name,
      rem: es.rem,
      ...missing,
      makeIncremental: false,
    });

  const toAddSupplements: SupplementAddEntry[] = [];
  for (const { es, ...missing } of supplementsByRemId.values()) {
    toAddSupplements.push({
      id: `hs:${es.rem._id}`,
      name: es.name,
      rem: es.rem,
      ...missing,
      makeIncremental: stage(await enrolOnNewContent(es.rem), es.rem._id),
    });
  }

  // Existing docs NOT touched above (absent from the fetch, category-excluded, or deleted on the
  // Readwise side) can still need two Readwise-independent updates: a symmetric RENAME (this is also
  // what migrates every old `Title` doc to `Author - Title`) and a Reader LOCATION move. `source` is
  // undefined on these rows; applyUpdate writes `toDisplay` verbatim for both fields. Docs being
  // folded in are skipped — the merge deletes them.
  for (const es of ctx.existingSources) {
    if (touchedRemIds.has(es.rem._id) || mergingRemIds.has(es.rem._id)) continue;
    const changes: FieldChange[] = [];
    const desiredName = existingName.get(es.rem._id);
    if (desiredName && nameKey(es.name) !== nameKey(desiredName))
      changes.push({ field: 'name', fromDisplay: es.name || UNTITLED, toDisplay: desiredName });
    const label = LOCATION_LABEL[ctx.readerByExternalId.get(es.externalId)?.location ?? ''];
    if (label) {
      const curLoc = await slotToComparable(plugin, ctx.refNameCache, await getSlotRichText(es.rem, SOURCE_SLOTS.location));
      if (nameKey(curLoc) !== nameKey(label))
        changes.push({ field: 'location', fromDisplay: displayValue(curLoc), toDisplay: label });
    }
    if (changes.length)
      toUpdateSources.push({ id: `su:${es.rem._id}`, name: es.name, rem: es.rem, source: undefined, changes });
  }

  let papersPlan = noPapers();
  try {
    if (!papersError) papersPlan = await planPapers(plugin, papers, paperHeadings, ctx.paperItems, log);
  } catch (err) {
    papersError = errMsg(err);
  }
  if (papersError) log?.log('plan', `ERROR: ${papers.length} Zotero paper(s) left out: ${papersError}`);
  const { papersInSync, papersToEnrol, ...paperRows } = papersPlan;
  const enrolling = new Set<PaperEntry>();
  for (const entry of papersToEnrol) {
    // Incremental or dismissed already, or that can't be read: no row, and nothing recorded either.
    if (await incrementalBlocker(entry.home)) continue;
    toMakeIncremental.push({ id: `mi:${entry.home._id}`, name: entry.name, rem: entry.home, reason: 'paper' });
    enrolling.add(entry);
  }
  for (const entry of papersInSync) if (!enrolling.has(entry)) alreadyInSync.push({ id: `k:${entry.id}`, name: entry.name });

  log?.log(
    'plan',
    `Plan: ${toCreateSources.length} create (${newSupplementDocs.length} supplement doc(s)), ` +
      `${toUpdateSources.length} source update(s), ` +
      `${toAddHighlights.reduce((n, g) => n + g.highlights.length, 0)} highlight(s) to add, ` +
      `${toAddSupplements.reduce((n, g) => n + g.highlights.length, 0)} supplement(s) to add, ` +
      `${toMergeSupplementDocs.length} supplement doc(s) to merge, ${toFoldLookupDuplicates.length} duplicate lookup rem(s), ` +
      `${toMakeIncremental.length} existing doc(s) to make incremental ` +
      `(${toMakeIncremental.filter((e) => e.reason === 'moved').length} moved into the Archive, ${enrolling.size} heading(s) of papers), ` +
      `+${toCreateSources.filter((e) => e.makeIncremental).length} on create, ` +
      `+${paperRows.toAddPapers.filter((e) => e.makeIncremental).length} new heading(s) of papers, ` +
      `+${new Set([...toAddHighlights, ...toAddSupplements].filter((e) => e.makeIncremental).map((e) => e.rem._id)).size} with new content, ` +
      `${alreadyInSync.length} in sync.` +
      (ieMissing ? ` Incremental Everything is not running: ${missed.size} doc(s) NOT enrolled that otherwise would be.` : '')
  );
  return {
    toCreateSources,
    toUpdateSources,
    toAddHighlights,
    toAddSupplements,
    toMergeSupplementDocs,
    toFoldLookupDuplicates,
    toMakeIncremental,
    ...paperRows,
    papersError,
    papersHeldBack,
    incMode: ctx.incMode,
    incMissed: ieMissing ? missed.size : undefined,
    alreadyInSync,
    fetchedSources: sources.length,
    matchingHighlights,
    excludedByCategory,
    orphanDocNames: ctx.orphanDocNames,
    doubledDocNames: ctx.doubledDocNames,
  };
}

// ───────────────────────── Apply ─────────────────────────

/** The user's per-row selection from the preview. */
export interface ApplySelection {
  toCreateSources: SourceCreateEntry[];
  toUpdateSources: { entry: SourceUpdateEntry; fields: Set<UpdatableField> }[];
  toAddHighlights: { entry: SourceAddHighlights; highlightIds: Set<number> }[];
  toAddSupplements: { entry: SupplementAddEntry; highlightIds: Set<number> }[];
  toMergeSupplementDocs: SupplementMerge[];
  toFoldLookupDuplicates: LookupDuplicate[];
  toMakeIncremental: IncrementalEntry[];
  toAddPapers: PaperSelection[];
}

export interface ApplyCallbacks {
  /** How a row went; `why` it failed, or what in it did. */
  onItemDone?: (id: string, ok: boolean, why?: string) => void;
}

/** Write the changed slots for an existing source. */
async function applyUpdate(
  plugin: RNPlugin,
  ctx: SyncContext,
  entry: SourceUpdateEntry,
  fields: Set<UpdatableField>,
  syncedAt: number
): Promise<void> {
  const { rem, source } = entry;
  // Re-seed the RAW title on any update that carries a source (not just a rename): the display name is
  // derived from this slot, so letting it drift makes the name-parsing fallback in the scan compound an
  // old author into the title. FIRST: the next sync compares the name, so with a new name and the old title
  // it had nothing to offer, and named the document back once Readwise no longer sent the source.
  if (source) await setProp(rem, SOURCE_SLOTS.baseTitle, [baseTitleOf(source)]);
  for (const change of entry.changes) {
    if (!fields.has(change.field)) continue;
    switch (change.field) {
      case 'name':
        await rem.setText([change.toDisplay]);
        break;
      case 'author':
        if (source) await writeAuthor(plugin, ctx, rem, (source.author ?? '').trim());
        break;
      case 'category':
        if (source) await writeCategory(plugin, ctx, rem, categoryLabelOf(source));
        break;
      case 'location':
        // location-only entries carry the label in toDisplay (source is undefined).
        await writeLocation(plugin, ctx, rem, source ? desiredLocation(source, ctx).label : change.toDisplay);
        break;
      case 'link':
        if (source) await writeLink(plugin, rem, linkOf(source, ctx));
        break;
      // Reached only by the repair pass in diffSource (never value-diffed): rewrite the slot from
      // scratch, which mints fresh link rems for the urls and re-points the property at them.
      case 'readwise':
        if (source) await writeReadwiseUrls(plugin, rem, readwiseUrlsOf(source, ctx));
        break;
      case 'cover':
        if (source) await writeCover(plugin, rem, (source.cover_image_url ?? '').trim());
        break;
      case 'date': // repair-only too (see SOURCE_UPDATABLE)
        if (source) await writeDate(plugin, ctx, rem, firstHighlightDateParts(source));
        break;
    }
  }
  await stampSyncedAt(rem, syncedAt);
}

/** Create one source doc + its eligible highlights; ledger holds only the highlights that succeeded.
 *  Returns the number of highlights that FAILED (left out of the ledger → re-staged next run) and
 *  whether the doc was enrolled in Incremental Everything (only when `entry.makeIncremental`).
 *  Order matters. What is written only once — that it is a document, the summary, the note — comes before its ID: by that the next
 *  sync knows the document, and then adds only properties and highlights to it, so a tab closed in between left it without a summary
 *  for good. One that is left without its id is reported in the popup (`orphanDocNames`), and the source gets a whole one. Everything
 *  else comes after the id, so that a doc which is kept is known. On a failure before the first highlight the half-built doc is ROLLED
 *  BACK (removed; best effort — it sits under the Readwise root, which the manifest's Delete scope covers) so the create retries
 *  cleanly next run instead of leaving an orphan. This rollback of a doc created seconds earlier in the same failed operation is
 *  the one deliberate exception to add-only. */
async function createSourceDoc(
  plugin: RNPlugin,
  ctx: SyncContext,
  entry: SourceCreateEntry,
  parent: PluginRem,
  powerupRem: PluginRem,
  syncedAt: number,
  log?: SyncLog
): Promise<{ highlights: number; supplements: number; hlFailed: number; enrolled: boolean; enrolFailed: boolean }> {
  const s = entry.source;
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error('createRem returned undefined for a source');
  const ledger = new Set<string>(entry.unrecorded);
  let highlights = 0;
  let supplements = 0;
  // `readerWhenArchived` mode: a doc enrolled at its first sync gets its Location only once that
  // enrolment has been carried out — see the Location comment below.
  const holdLocation = entry.makeIncremental && ctx.incMode === 'readerWhenArchived';
  /** Once it is sure that the document stays. Its popular highlights belong here then, also those that failed. */
  const isHere = (): void => {
    for (const id of [entry.userBookId, ...entry.supplements.map((h) => h.book_id)]) if (id) ctx.areHere.set(id, rem._id);
  };
  try {
    // Parent FIRST: under Sources/ (→ the Readwise root) the doc is deletable, so the rollback below
    // can always clean up — a bare createRem() lives outside the manifest's Delete scope.
    await place(plugin, rem, parent, 0); // newest-first
    await rem.setText([entry.name]);
    await rem.addTag(powerupRem._id);
    await rem.setIsDocument(true);
    // Write-once body: summary then document_note, at EXPLICIT positions (setParent prepends by default). Skipped for a supplement
    // document: those bullets would be reparented into the main document's Supplements section by the merge, masquerading as
    // highlights next to the real summary.
    if (!entry.isSupplementDoc) {
      const body = [summaryOf(s, ctx), (s.document_note ?? '').trim()].filter(Boolean);
      for (const [i, text] of body.entries()) await appendBodyBullet(plugin, rem, text, i);
    }
    if (ledger.size) await writeLedger(rem, ledger, log); // what the user has moved to another document counts as copied from the start
    await setProp(rem, SOURCE_SLOTS.userBookId, [String(s.user_book_id)]);
    await setProp(rem, SOURCE_SLOTS.baseTitle, [baseTitleOf(s)]);
    // Popular highlights that the user had deleted with an older document, and has ticked again with this one, belong here from now on, whatever
    // becomes of this sync: else what is missing of them would count as deleted again.
    const again = entry.supplements.flatMap(({ book_id }) => (book_id && ctx.wereHere.has(book_id) ? [book_id] : []));
    for (const id of again) ctx.areHere.set(id, rem._id);
    if (again.length) await rememberSources(plugin, powerupRem, ctx, log);
    if (s.external_id) await setProp(rem, SOURCE_SLOTS.externalId, [s.external_id]);

    await writeAuthor(plugin, ctx, rem, (s.author ?? '').trim());
    await writeCategory(plugin, ctx, rem, categoryLabelOf(s));
    await writeDate(plugin, ctx, rem, firstHighlightDateParts(s));
    // An unknown location (Reader sweep incomplete this run) is left EMPTY so the next complete
    // sweep's diff fills it in — it is never asserted as "Not in Reader". In `readerWhenArchived` mode a
    // doc enrolled at its first sync gets its Location only once that enrolment has been carried out
    // (below): the Location is what tells later syncs where the doc was, so an empty one is how a
    // failed first-sync enrolment is offered again (`IncrementalReason` 'first').
    const loc = desiredLocation(s, ctx);
    if (loc.known && !holdLocation) await writeLocation(plugin, ctx, rem, loc.label);
    await writeLink(plugin, rem, linkOf(s, ctx));
    await writeReadwiseUrls(plugin, rem, readwiseUrlsOf(s, ctx));
    await writeCover(plugin, rem, (s.cover_image_url ?? '').trim());

    // The highlights too are appended at an EXPLICIT position, which keeps Readwise's order and the body above them.
    let pos = (await rem.getChildrenRem()).length;
    let hlFailed = 0;
    let sinceCheckpoint = 0;
    /** Write the ledger. A failure (after `writeLedger`'s own retry) THROWS: it stops the create, so no
     *  more than LEDGER_CHECKPOINT highlights go unrecorded (review finding 3, 2026-11-25). */
    const checkpoint = async (): Promise<void> => {
      try {
        await writeLedger(rem, ledger, log);
      } catch (err) {
        throw new Error(
          `ledger checkpoint failed (${errMsg(err)}) — stopped after ${highlights + supplements} highlight(s), at most ${sinceCheckpoint} of them unrecorded`
        );
      }
      sinceCheckpoint = 0;
    };
    for (const h of entry.eligible) {
      try {
        await addHighlight(plugin, rem, h, lookOf(ctx), pos, log);
        pos += 1; // only on success — a failed highlight removes itself, so the position is unchanged
        ledger.add(String(h.id));
        highlights += 1;
        sinceCheckpoint += 1;
      } catch (err) {
        hlFailed += 1;
        log?.log('apply', `  highlight ${h.id} failed (will retry next run): ${errMsg(err)}`);
      }
      // OUTSIDE the per-highlight try: a failed checkpoint is not a failed highlight (the bullet is
      // written and in `ledger`), and counting it as one tells the user to retry work that succeeded.
      // It does stop the create (see `checkpoint`).
      if (sinceCheckpoint >= LEDGER_CHECKPOINT) await checkpoint();
      await yieldToHost(); // breathe between highlights too — one big book is otherwise a tight burst
    }

    // Supplemental highlights (Readwise's curated popular highlights for this source) go under a
    // `Supplements` header-1 rem at the bottom — never in a document of their own.
    if (entry.supplements.length) {
      const supRem = await ensureSupplementsRem(plugin, rem);
      let supPos = (await supRem.getChildrenRem()).length;
      for (const h of entry.supplements) {
        try {
          await addHighlight(plugin, supRem, h, lookOf(ctx), supPos, log);
          supPos += 1;
          ledger.add(String(h.id));
          supplements += 1;
          sinceCheckpoint += 1;
        } catch (err) {
          hlFailed += 1;
          log?.log('apply', `  supplement ${h.id} failed (will retry next run): ${errMsg(err)}`);
        }
        // OUTSIDE the try, as in the own-highlight loop: a failed checkpoint is not a failed supplement,
        // but it stops the create.
        if (sinceCheckpoint >= LEDGER_CHECKPOINT) await checkpoint();
        await yieldToHost();
      }
    }
    await writeLedger(rem, ledger, log);
    await stampSyncedAt(rem, syncedAt, log);
    // Decided at plan time (and shown on the row): every create in `always` mode; in
    // `readerWhenArchived` mode all but a Reader source still being read (or one the sweep missed).
    // Never fails the row — the doc is complete either way — but a failure is counted for the toast.
    let enrolled = false;
    let enrolFailed = false;
    if (holdLocation) {
      let settled = false;
      try {
        enrolled = await enrolIncremental(plugin, rem, ctx, log);
        settled = true;
      } catch (err) {
        enrolFailed = true;
        log?.log(
          'apply',
          `  could not make "${entry.name}" incremental (${errMsg(err)}) — its Location is left empty, so the next sync offers it again.`
        );
      }
      if (settled && loc.known) {
        try {
          await writeLocation(plugin, ctx, rem, loc.label);
        } catch (err) {
          log?.log('apply', `  Location not written (${errMsg(err)}) — the next sync fills it in.`);
        }
      }
    } else if (entry.makeIncremental) {
      const r = await makeIncremental(plugin, rem, ctx, log);
      enrolled = r === 'enrolled';
      enrolFailed = r === 'failed';
    }
    isHere();
    return { highlights, supplements, hlFailed, enrolled, enrolFailed };
  } catch (err) {
    // Once highlights have landed, KEEP the doc (review finding, 2026-11-24). Rolling back threw away finished work — a late throw (the
    // Supplements header, say) deleted a complete book — and one remove() of a big doc raises RemNote's "type 'delete' to confirm"
    // dialog, which a plugin cannot answer: the call HANGS, and so does the apply. The next sync finds the doc by its id and adds what is
    // missing; what is there it knows from the ledger or, if that can't be written now either, by the 📌.
    const keep = highlights + supplements > 0;
    if (keep) {
      isHere();
      await writeLedger(rem, ledger, log).catch(() => undefined);
      log?.log('apply', `  kept the doc for "${entry.name}" (${highlights + supplements} highlight(s) already copied) — the next sync adds what is missing.`);
      // `always` mode has no first-sync retry, so a kept doc would be enrolled only once it gains another
      // highlight: enrol it now (review finding 5, 2026-11-25). In `readerWhenArchived` mode its Location
      // was held back, so the next sync offers it as an unfinished first sync instead.
      if (entry.makeIncremental && !holdLocation) await makeIncremental(plugin, rem, ctx, log);
    } else {
      try {
        // Nothing copied yet: the doc is small — properties and body bullets — so one remove() is safe.
        // remove() DOES cascade inside the manifest's delete scope — verified 2026-09-05 by removing a
        // real source document: its highlight bullet, that bullet's note child and all seven property
        // rems were gone afterwards. (An earlier note here claimed the opposite; that probe had used a
        // TOP-LEVEL rem, which the plugin is not permitted to delete at all, so the parent survived and
        // its intact child was misread as an orphan.)
        await rem.remove();
        log?.log('apply', `  rolled back the half-created doc for "${entry.name}" — the create will retry next run.`);
      } catch (rmErr) {
        log?.log('apply', `  could NOT roll back the half-created doc for "${entry.name}" (${errMsg(rmErr)}) — it may linger (under Sources/ if it got that far, otherwise as a stray top-level rem); delete it by hand.`);
      }
    }
    throw err;
  }
}

/** Append selected new highlights to an existing source, and grow its ledger with only the ones that wrote. Its own go at the end, but
 *  above the `Supplements` header; `popular` ones (supplementals) at the bottom of that section, which is created on first use. Both share
 *  the one ledger: Readwise highlight ids are unique. */
async function applyAddHighlights(
  plugin: RNPlugin,
  ctx: SyncContext,
  { rem, unrecorded }: Missing & { rem: PluginRem },
  highlights: ReadwiseHighlight[],
  popular: boolean,
  syncedAt: number,
  log?: SyncLog
): Promise<{ added: number; failed: number }> {
  const ledger = await readLedger(rem, log);
  for (const id of unrecorded) ledger.add(id);
  // Inserting the own ones at a fixed index shifts the header right each time, keeping both orders correct.
  const parent = popular ? await ensureSupplementsRem(plugin, rem) : rem;
  let pos = popular ? (await parent.getChildrenRem()).length : await ownHighlightStart(rem);
  let added = 0;
  let failed = 0;
  let sinceCheckpoint = 0;
  for (let i = 0; i < highlights.length; i += 1) {
    const h = highlights[i];
    if (ledger.has(String(h.id))) continue;
    try {
      await addHighlight(plugin, parent, h, lookOf(ctx), pos, log);
      pos += 1;
      ledger.add(String(h.id));
      if (h.book_id) ctx.areHere.set(h.book_id, rem._id);
      added += 1;
      sinceCheckpoint += 1;
    } catch (err) {
      failed += 1;
      log?.log('apply', `  highlight ${h.id} failed (will retry next run): ${errMsg(err)}`);
    }
    // OUTSIDE the try: a failed checkpoint is not a failed highlight — but it stops the row.
    if (sinceCheckpoint >= LEDGER_CHECKPOINT) {
      try {
        await writeLedger(rem, ledger, log);
        sinceCheckpoint = 0;
      } catch (err) {
        failed += stopAfterFailedCheckpoint(highlights, i, ledger, err, log);
        break;
      }
    }
    await yieldToHost(); // breathe between highlights too — one big source is otherwise a tight burst
  }
  try {
    await writeLedger(rem, ledger, log);
  } catch (err) {
    // The highlights ARE in RemNote but (no more than LEDGER_CHECKPOINT of them) not recorded — say so.
    log?.log('apply', `  WARNING: the ledger for this source could not be written (${errMsg(err)}): the last ${sinceCheckpoint} highlight(s) are not recorded. The next sync knows them by their 📌, unless you delete one before.`);
    throw err;
  }
  await stampSyncedAt(rem, syncedAt, log);
  return { added, failed };
}

/**
 * Apply the selection. Order: fold duplicate lookup rems → update sources → add highlights → add
 * supplements → add to papers' pages → create sources → merge supplement docs → make archived docs (and
 * papers' headings) incremental. Aborts up-front (zero changes) if a powerup it needs isn't registered
 * (plugin not reloaded). Per-row `onItemDone` for progress. `failed` counts ROWS that threw;
 * `highlightsFailed` counts individual highlights that failed inside an otherwise-successful row (left out
 * of the ledger, so the next sync re-stages them); `madeIncremental` counts every doc enrolled in
 * Incremental Everything, ride-alongs included, and `enrolFailed` the ride-along enrolments that failed
 * inside a row that otherwise worked.
 */
export async function applySyncPlan(
  plugin: RNPlugin,
  selection: ApplySelection,
  ctx: SyncContext,
  callbacks: ApplyCallbacks = {},
  log?: SyncLog
): Promise<{
  created: number;
  updated: number;
  highlightsAdded: number;
  supplementsAdded: number;
  /** What Zotero papers got: highlights, summaries and notes, and on how many pages. */
  addedToPapers: number;
  paperPages: number;
  highlightsFailed: number;
  /** Supplement documents folded into their main document (and deleted). */
  mergedDocs: number;
  /** Duplicate lookup rems folded into their canonical twin (and deleted). */
  foldedLookups: number;
  /** Docs enrolled in Incremental Everything: `toMakeIncremental` rows plus create/add ride-alongs. */
  madeIncremental: number;
  /** Ride-along enrolments that failed inside a create / add row that otherwise worked (the row shows ✅,
   *  so the toast says it separately). A failed `toMakeIncremental` row is in `failed` instead. */
  enrolFailed: number;
  failed: number;
}> {
  const onItemDone = (id: string, ok: boolean, why?: string): void => {
    log?.log('apply', `  ${id} ${ok ? 'done' : 'FAILED'}${why ? ` (${why})` : ''}`);
    callbacks.onItemDone?.(id, ok, why);
  };
  const partly = (n: number): string | undefined => (n ? `${n} highlight${n === 1 ? '' : 's'} failed` : undefined);
  const powerupRem = await findPowerup(plugin, SOURCE_POWERUP);
  if (!powerupRem) {
    const msg = `${notRegistered('Readwise Source')} No changes were made.`;
    log?.log('apply', `ERROR (precondition): ${msg}`);
    throw new Error(msg);
  }
  // `?? []` here and below: see the make-incremental loop.
  if (selection.toAddPapers?.length && !(await findPowerup(plugin, PAPER_POWERUP))) {
    log?.log('apply', `ERROR (precondition): ${PAPER_POWERUP_MISSING}`);
    throw new Error(`${PAPER_POWERUP_MISSING} No changes were made.`);
  }

  const syncedAt = Date.now();
  let created = 0;
  let updated = 0;
  let highlightsAdded = 0;
  let supplementsAdded = 0;
  let addedToPapers = 0;
  let paperPages = 0;
  let highlightsFailed = 0;
  let mergedDocs = 0;
  let merged = 0;
  let foldedLookups = 0;
  let madeIncremental = 0;
  let enrolFailed = 0;
  let failed = 0;
  const countEnrolment = (r: 'enrolled' | 'not-needed' | 'failed'): void => {
    if (r === 'enrolled') madeIncremental += 1;
    else if (r === 'failed') enrolFailed += 1;
  };

  log?.section('Apply');

  // The preview can be minutes old, and another window or device may have synced or tidied up since. A document that is gone would swallow
  // what is written to it (RemNote moves a rem into a deleted one without a word, and moves nothing), and one that has been made since would
  // be there twice. Either stops its row (random weeks, 2026-12-25). For papers, `applyPaper` does the same.
  const isThere = async (...rems: PluginRem[]): Promise<void> => {
    for (const rem of rems) if (!(await plugin.rem.findOne(rem._id))) throw new Error('its document is gone since the preview — press Refresh');
  };
  /** What the documents made since hold: their source, and their highlights (popular ones can be in the book's by now). */
  let madeSince: Set<string> | undefined;
  const isNew = async ({ userBookId, eligible, supplements }: SourceCreateEntry): Promise<void> => {
    if (!madeSince) {
      const held = new Set<string>();
      // Also one that was made since and is deleted already.
      for (const id of (await readWereHere(plugin, powerupRem, log)).keys()) if (!ctx.wereHere.has(id) && !ctx.areHere.has(id)) held.add(`source ${id}`);
      for (const doc of await powerupRem.taggedRem()) {
        if (ctx.knownDocs.has(doc._id)) continue;
        held.add(`source ${await readSlotStrict(doc, SOURCE_SLOTS.userBookId)}`);
        for (const id of await readLedger(doc, log)) held.add(id);
      }
      madeSince = held;
    }
    const seen = madeSince;
    if (seen.has(`source ${userBookId}`) || [...eligible, ...supplements].some((h) => seen.has(String(h.id))))
      throw new Error('its document has been made since the preview — press Refresh');
  };

  await rememberSources(plugin, powerupRem, ctx, log);

  // Housekeeping FIRST, but only for the rows the user ticked: fold same-name duplicate lookup rems so
  // the writes below reference one canonical rem each. The lookup caches were filled while planning
  // against the pre-fold tree, so drop them — a cached entry could point at a rem this just removed.
  if (selection.toFoldLookupDuplicates.length) {
    for (const dup of selection.toFoldLookupDuplicates) {
      try {
        await foldLookupDuplicate(plugin, dup, log);
        foldedLookups += 1;
        onItemDone(dup.id, true);
      } catch (err) {
        failed += 1;
        log?.log('apply', `FOLD FAILED for duplicate "${dup.name}" under ${dup.docName}: ${errMsg(err)}`);
        onItemDone(dup.id, false, errMsg(err));
      }
      await yieldToHost();
    }
    ctx.lookupCache.clear();
    ctx.childNameMaps.clear();
  }

  // A doc with a TICKED make-incremental row has its Location written by THAT row, after the enrolment
  // worked — the stored Location is what tells the next sync whether the doc has moved into the
  // Archive, so writing it first would use the move up even if the enrolment then failed. Unticked, the
  // update row records the move as usual: "not this one". `?? []`: see the make-incremental loop.
  const enrolRemIds = new Set((selection.toMakeIncremental ?? []).map((e) => e.rem._id));
  /** remId → the update row whose Location the make-incremental row writes; `alone` = that was the
   *  row's only ticked field, so the row's ✅/❌ waits for the outcome of that write. */
  const heldLocation = new Map<string, { entry: SourceUpdateEntry; alone: boolean }>();
  for (const { entry, fields: picked } of selection.toUpdateSources) {
    let fields = picked;
    if (enrolRemIds.has(entry.rem._id) && fields.has('location')) {
      fields = new Set(fields);
      fields.delete('location');
      heldLocation.set(entry.rem._id, { entry, alone: fields.size === 0 });
      if (!fields.size) continue;
    }
    try {
      await isThere(entry.rem);
      await applyUpdate(plugin, ctx, entry, fields, syncedAt);
      updated += 1;
      onItemDone(entry.id, true);
    } catch (err) {
      failed += 1;
      log?.log('apply', `UPDATE FAILED for ${entry.name}: ${errMsg(err)}`);
      onItemDone(entry.id, false, errMsg(err));
    }
    await yieldToHost(); // let the widget iframe paint/GC between items (avoids the OOM frame-crash)
  }

  for (const { entry, highlightIds } of selection.toAddHighlights) {
    try {
      const picked = entry.highlights.filter((h) => highlightIds.has(h.id));
      await isThere(entry.rem);
      const { added, failed: hlFailed } = await applyAddHighlights(plugin, ctx, entry, picked, false, syncedAt, log);
      highlightsAdded += added;
      highlightsFailed += hlFailed;
      // The original "earned new content" rule, decided at plan time (`entry.makeIncremental`): an
      // existing source that just gained ≥1 highlight gets enrolled — `always` mode only (a
      // `readerWhenArchived` doc is enrolled once, at its first sync or on its move into the Archive).
      // makeIncremental re-checks for a doc already incremental or dismissed, and never throws.
      if (added > 0 && entry.makeIncremental) countEnrolment(await makeIncremental(plugin, entry.rem, ctx, log));
      onItemDone(entry.id, true, partly(hlFailed));
    } catch (err) {
      failed += 1;
      log?.log('apply', `ADD-HIGHLIGHTS FAILED for ${entry.name}: ${errMsg(err)}`);
      onItemDone(entry.id, false, errMsg(err));
    }
    await yieldToHost(); // let the widget iframe paint/GC between items (avoids the OOM frame-crash)
  }

  for (const { entry, highlightIds } of selection.toAddSupplements) {
    try {
      const picked = entry.highlights.filter((h) => highlightIds.has(h.id));
      await isThere(entry.rem);
      const { added, failed: hlFailed } = await applyAddHighlights(plugin, ctx, entry, picked, true, syncedAt, log);
      supplementsAdded += added;
      highlightsFailed += hlFailed;
      // Same enrolment rule as own-highlights: a source that just earned content gets enrolled.
      if (added > 0 && entry.makeIncremental) countEnrolment(await makeIncremental(plugin, entry.rem, ctx, log));
      onItemDone(entry.id, true, partly(hlFailed));
    } catch (err) {
      failed += 1;
      log?.log('apply', `ADD-SUPPLEMENTS FAILED for ${entry.name}: ${errMsg(err)}`);
      onItemDone(entry.id, false, errMsg(err));
    }
    await yieldToHost();
  }

  for (const picked of selection.toAddPapers ?? []) {
    try {
      const { added, failed: hlFailed, remembered, heading } = await applyPaper(plugin, picked, lookOf(ctx), log);
      addedToPapers += added;
      highlightsFailed += hlFailed;
      if (added) paperPages += 1;
      if (!remembered) failed += 1;
      if (added && heading && picked.entry.makeIncremental)
        countEnrolment(await makeIncremental(plugin, heading, ctx, log, enrolPaperHeading));
      const unrecorded = remembered ? undefined : 'copied, but its heading could not record it: the next sync goes by the 📌';
      onItemDone(picked.entry.id, remembered && !hlFailed, partly(hlFailed) ?? unrecorded);
    } catch (err) {
      failed += 1;
      log?.log('apply', `PAPER FAILED for ${picked.entry.name}: ${errMsg(err)}`);
      onItemDone(picked.entry.id, false, errMsg(err));
    }
    await yieldToHost();
  }

  let parent: PluginRem | undefined;
  for (const entry of selection.toCreateSources) {
    try {
      await isNew(entry);
      parent = parent ?? (await ensureSourcesParent(plugin)); // in here: a failure is this row's, and doesn't end the apply
      const r = await createSourceDoc(plugin, ctx, entry, parent, powerupRem, syncedAt, log);
      highlightsAdded += r.highlights;
      supplementsAdded += r.supplements;
      highlightsFailed += r.hlFailed;
      if (r.enrolled) madeIncremental += 1;
      if (r.enrolFailed) enrolFailed += 1;
      created += 1;
      onItemDone(entry.id, true, partly(r.hlFailed));
    } catch (err) {
      failed += 1;
      log?.log('apply', `CREATE FAILED for ${entry.name}: ${errMsg(err)}`);
      onItemDone(entry.id, false, errMsg(err));
    }
    await yieldToHost(); // let the widget iframe paint/GC between items (avoids the OOM frame-crash)
  }

  // Merges run LAST: a supplement document may be folded into a main document created moments ago in
  // the create phase above.
  for (const move of selection.toMergeSupplementDocs) {
    try {
      merged += await foldSupplementDoc(plugin, move, log);
      ctx.areHere.set(move.userBookId, move.targetRem._id);
      mergedDocs += 1;
      onItemDone(move.id, true);
    } catch (err) {
      failed += 1;
      log?.log('apply', `MERGE FAILED for "${move.supplementName}": ${errMsg(err)}`);
      onItemDone(move.id, false, errMsg(err));
    }
    await yieldToHost();
  }

  // Enrol LAST, once every row above has finished writing the docs: a doc enters the Incremental
  // Everything queue complete, with this run's highlights. Its new Location — held back from its update
  // row, above — is written only once the enrolment is settled (done, or not needed: already
  // incremental or dismissed), so a failed enrolment leaves the old one and the next sync offers the
  // same move again. (A paper's heading remembers it itself: `enrolPaperHeading`.) `?? []` keeps a caller
  // that predates this field (the test suite's selection builders) working.
  for (const entry of selection.toMakeIncremental ?? []) {
    const held = heldLocation.get(entry.rem._id);
    try {
      if (entry.reason !== 'paper') await isThere(entry.rem); // (a paper's heading is looked up again by `enrolPaperHeading`)
      log?.log(
        'apply',
        `Making "${entry.name}" incremental (${
          entry.reason === 'moved'
            ? 'moved into the Archive'
            : entry.reason === 'first'
              ? 'not enrolled at its first sync'
              : 'the heading on its page: the paper is archived'
        }).`
      );
      const enrol = entry.reason === 'paper' ? enrolPaperHeading : enrolIncremental;
      if (await enrol(plugin, entry.rem, ctx, log)) madeIncremental += 1;
    } catch (err) {
      failed += 1;
      log?.log(
        'apply',
        `MAKE-INCREMENTAL FAILED for ${entry.name}: ${errMsg(err)} — nothing was recorded, so the next sync offers it again.`
      );
      onItemDone(entry.id, false, errMsg(err));
      if (held?.alone) {
        // Its one ticked field — this Location — was not written either: count it, as its ❌ shows
        // (review finding 6, 2026-11-25).
        failed += 1;
        onItemDone(held.entry.id, false, errMsg(err));
      }
      await yieldToHost();
      continue;
    }
    onItemDone(entry.id, true);
    // Settled (enrolled, or already incremental / dismissed): record the move so it is not offered
    // again. THIS row writes the Location, whether or not the update row's Location field was ticked:
    // the Location is the memory, and an enrolled doc whose move stayed unrecorded would come back once
    // taken out of IE (review finding 4, 2026-11-25).
    try {
      if (entry.location !== undefined) await writeLocation(plugin, ctx, entry.rem, entry.location);
      if (held?.alone) {
        updated += 1;
        onItemDone(held.entry.id, true);
      }
    } catch (err) {
      log?.log('apply', `  enrolled, but its Location could not be written (${errMsg(err)}) — the next sync updates it.`);
      if (held?.alone) {
        failed += 1;
        onItemDone(held.entry.id, false, errMsg(err));
      }
    }
    await yieldToHost();
  }

  await rememberSources(plugin, powerupRem, ctx, log);

  log?.log(
    'apply',
    `Done: ${created} created, ${updated} updated, ${highlightsAdded} highlights + ${supplementsAdded} supplement(s) added, ` +
      `${addedToPapers} item(s) added on ${paperPages} paper page(s) (${highlightsFailed} failed), ${mergedDocs} supplement doc(s) merged (${merged} bullet(s) moved), ` +
      `${foldedLookups} duplicate lookup rem(s) folded, ${madeIncremental} made incremental (${enrolFailed} more failed), ` +
      `${failed} row(s) failed.`
  );
  return {
    created,
    updated,
    highlightsAdded,
    supplementsAdded,
    addedToPapers,
    paperPages,
    highlightsFailed,
    mergedDocs,
    foldedLookups,
    madeIncremental,
    enrolFailed,
    failed,
  };
}

// ───────────────────────── Supplement documents: fold one into its main document ──
//
// A supplemental whose main source isn't in RemNote yet is kept in its own `… - Supplement` document
// (an older version gave EVERY supplemental one). Once the main document exists, the sync stages a
// `toMergeSupplementDocs` row that folds it in under the main document's `Supplements` header-1 rem.
// The bullets are REPARENTED, never copied — so highlights the user has edited, tagged or turned into
// flashcards keep their identity, history and scheduling.

/** One supplement document and the main document it will be folded into. Staged by the sync
 *  (`toMergeSupplementDocs`) and applied by `foldSupplementDoc`. */
export interface SupplementMerge {
  id: string; // `mg:<remId>`
  /** The supplemental's, not the book's. */
  userBookId: number;
  supplementName: string;
  supplementRem: PluginRem;
  targetName: string;
  targetRem: PluginRem;
  /** Ledger ids that will be merged into the main document. The popup shows this rather than how many
   *  bullets will move: counting those costs an `isStructuralRem` probe per child, far too expensive at
   *  plan time across a whole library. */
  ledgerCount: number;
}

/** Count the children that would actually move (skipping RemNote's property/slot machinery). */
async function movableChildren(rem: PluginRem): Promise<PluginRem[]> {
  const out: PluginRem[] = [];
  for (const child of await rem.getChildrenRem()) {
    if (await isStructuralRem(child)) continue;
    out.push(child);
  }
  return out;
}

/** The values of a `Tags` property: what stands between its commas. */
const valuesOf = (rt: RichTextInterface | undefined): RichTextInterface =>
  (rt ?? []).filter((el) => !/^[\s,]*$/.test(typeof el === 'string' ? el : el.i === 'm' ? el.text : '-'));

/**
 * Fold ONE supplement document into its main document: REPARENT every bullet under the main doc's
 * `Supplements` header (created on first use), merge the ledgers, then remove the emptied document.
 * Bullets are MOVED, not copied, so user edits, tags and flashcards keep their rem identity and
 * scheduling. So does what the user put on the document itself (review, 2026-12-25): the values in `Tags` and every reference to it go
 * to the main document; a tag, another name, a source or a back side can't be moved, so with one of them nothing is merged. The document
 * is removed only when nothing is left on it. Returns the number of bullets moved; throws if anything fails (the caller counts
 * the row as failed and the document stays put, so the fold is simply retried next run). Applies the sync's
 * `toMergeSupplementDocs` rows.
 */
async function foldSupplementDoc(
  plugin: RNPlugin,
  { supplementRem: from, supplementName, targetRem: to, targetName }: SupplementMerge,
  log?: SyncLog
): Promise<number> {
  /** Both documents are there, and deleting this one would lose nothing. Looked at again between the steps, as a fold of entries does. */
  const nothingInTheWay = async (): Promise<void> => {
    const [now, main] = [await plugin.rem.findOne(from._id), await plugin.rem.findOne(to._id)];
    if (!now || !main) throw new Error('one of the two documents is gone by now — press Refresh');
    if (now.parent !== from.parent) throw new Error('it has been moved since the preview — press Refresh'); // where it is now it can't be deleted, perhaps
    // Powerups don't count: this plugin's own, and Incremental Everything's, whose history goes with the document (accepted by the user on 2026-12-23).
    const tags = await Promise.all((await now.getTagRems()).map((tag) => tag.isPowerup()));
    const others = await Promise.all([now.getAliases(), now.getSources(), now.taggedRem()]);
    if (tags.includes(false) || others.flat().length || now.backText?.length)
      throw new Error('it has a tag, another name, a source or a back side, or is used as a tag, which would be lost: move that to the other document first');
  };
  await nothingInTheWay();

  // The ledgers FIRST: what is recorded in the main document isn't copied again, whatever becomes of the rest. (Written after the moves,
  // it was missing when a closed tab had cut them short and the emptied document was then deleted by hand: every highlight came twice.)
  // These reads MUST be strict: a swallowed failure would read as an empty ledger, and writing that back would erase the main
  // document's entire dedup record.
  const targetLedger = await readLedger(to, log);
  for (const id of await readLedger(from, log)) targetLedger.add(id);
  await writeLedger(to, targetLedger, log);

  let bullets = 0;
  await nothingInTheWay();
  const supRem = await ensureSupplementsRem(plugin, to);
  const already = await supRem.getChildrenRem();
  const pins = new Set(already.map(pinOf).filter(Boolean));
  /** Before anything on the document itself is touched, and last of all: a note may just have been typed there. */
  const allMoved = async (): Promise<void> => {
    const left = await movableChildren(from);
    if (left.length && left.every((child) => pins.has(pinOf(child))))
      throw new Error(`${left.length} of its highlights are in "${targetName}" already, so it stays: move what is yours on it, then delete it by hand`);
    if (left.length) throw new Error(`${left.length} bullet(s) are still on it, so it was not deleted — press Refresh`);
  };
  let pos = already.length; // append below anything already there
  for (const child of await movableChildren(from)) {
    if (pins.has(pinOf(child))) continue; // two devices can make two documents for one supplemental: the second has the same ones
    await child.setParent(supRem, pos);
    pos += 1;
    bullets += 1;
    await yieldToHost();
  }
  await allMoved();

  const tagsOf = async (rem: PluginRem): Promise<RichTextInterface> => (await rem.getPowerupPropertyAsRichText(SOURCE_POWERUP, SOURCE_SLOTS.tags)) ?? [];
  const missingTags = async (): Promise<RichTextInterface> => {
    const which = (el: RichTextInterface[number]): string => (typeof el !== 'string' && el.i === 'q' ? el._id : JSON.stringify(el));
    const there = new Set(valuesOf(await tagsOf(to)).map(which));
    return valuesOf(await tagsOf(from)).filter((el) => !there.has(which(el)));
  };
  const tags = await missingTags();
  if (tags.length) {
    await setProp(to, SOURCE_SLOTS.tags, tags.reduce<RichTextInterface>((all, el) => (all.length ? [...all, ',', el] : [el]), await tagsOf(to)));
    if ((await missingTags()).length) throw new Error(`its Tags could not be moved to "${targetName}"`);
  }

  await nothingInTheWay();
  await repointReferences(plugin, from, to);
  await allMoved();
  await from.remove();
  log?.log('apply', `Folded "${supplementName}" into "${targetName}" and removed the empty document.`);
  return bullets;
}
