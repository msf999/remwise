/** Shared identifiers used across registration and runtime so they never drift. */

/** Plugin setting ids. Every sync is a FULL fetch — the former opt-in "Quick sync" delta mode
 *  (`readwise-incremental` + a stored last-sync date) was removed on 2026-09-02; see CLAUDE.md. */
export const SETTINGS = {
  apiKey: 'readwise-api-token',
  /** Comma-separated highlight tags to copy; empty = copy all. */
  tagFilter: 'readwise-tag-filter',
  /** When ON, apply each highlight's Readwise color as a RemNote highlight color. Default OFF. */
  applyColors: 'readwise-apply-colors',
  /** When ON, a NEW highlight ends with where it sits in its source ("p. 42", "loc. 1234", "12:34").
   *  Default OFF (mo, 2026-11-25: "build it but make it off by default"; REMINDERS.md R-008). */
  showLocation: 'readwise-show-highlight-location',
  /**
   * When ON, enrol source docs in Incremental Everything — WHEN is decided by `readerOnlyWhenArchived`.
   * (The id predates that option, when "on create" was the only behaviour; ids are permanent.) A Zotero
   * paper has no source doc: the heading on its page is enrolled, once, when the paper is archived in
   * Reader, whatever `readerOnlyWhenArchived` says (mo, 2026-12-24).
   */
  initIncremental: 'init-incremental-on-create',
  /**
   * Default ON. Each source is enrolled ONCE, on an event (the user's rule, 2026-11-25): a READER source
   * when it is DONE — archived in Readwise Reader — at its first sync if it already is, else at the sync
   * that sees it move into the Archive; every other source at its first sync, because only Reader
   * documents carry a "done" signal (the v2 export has no finished/read flag at all — the user's choice,
   * 2026-11-24). OFF = the original rule for every source: on create, and whenever it gains a highlight.
   */
  readerOnlyWhenArchived: 'incremental-reader-only-when-archived',
} as const;

/** The five Readwise source categories. Each gets its own "include" boolean setting (default ON). */
export const CATEGORIES = ['books', 'articles', 'tweets', 'podcasts', 'supplementals'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Human label for a category (also the text of its rem under `Readwise/Categories`). */
export const CATEGORY_LABEL: Record<Category, string> = {
  books: 'Books',
  articles: 'Articles',
  tweets: 'Tweets',
  podcasts: 'Podcasts',
  supplementals: 'Supplementals',
};

/** Per-category "include in sync" boolean-setting id. */
export const categorySettingId = (c: Category): string => `readwise-cat-${c}`;

/**
 * Incremental Everything (IE) integration. IE marks a rem "incremental" via its `incremental` powerup
 * + slots; the SDK has no cross-plugin command API, so we replicate IE's `initIncrementalRem` tagging
 * directly (see `enrolIncremental` in sync.ts). These codes mirror IE's own consts (verified against
 * the IE source) — keep in sync if IE renames them. We write the SAME slots IE writes
 * (nextRepDate/originalIncDate = today's daily-doc ref; the priority as a one-string array; repHist = a
 * `madeIncremental` marker with IE's `interval` and `nextRepMs`; and, where the running IE registers
 * them, firstAdded = today and the rotation), but NOT the same values IE would choose: IE takes its
 * default priority from its own settings and dates the first review today + its Initial Interval, and
 * a plugin cannot read another plugin's settings — so Remwise uses 10 (or an incremental parent's
 * priority) and today (review finding, 2026-11-24).
 * NOTE: IE's queue is the list it loads when it starts and on its "Refresh IncRem Cache" command; its
 * change listener never adds a rem it doesn't already know (Remzot's live test, 2026-11-30). So a doc
 * Remwise enrols joins the queue at IE's next start — or at once after that command, which the original
 * IE has only since 2026-11-10 (upstream `adf960df`); with an older one, reloading IE is the way.
 */
export const IE = {
  powerup: 'incremental',
  prioritySlot: 'priority',
  nextRepDateSlot: 'nextRepDate',
  repHistSlot: 'repHist',
  originalIncDateSlot: 'originalIncDate',
  /** "First Added" and "Rotation": registered ONLY by mo's fork (incremental-everything-mo), not by the
   *  original IE, so `enrolIncremental` writes them only when the running IE registers them (`hasIeSlot`). */
  firstAddedSlot: 'firstAdded',
  rotationSlot: 'rotation',
  /** Default priority IE assigns (0–100); used when no parent folder is tagged incremental, or when the
   *  tagged one's priority holds no number. */
  defaultPriority: 10,
  /** IE's default rotation value (the rotation slot holds this unless inherited from a parent). */
  defaultRotation: 'Default',
  /**
   * The powerup IE moves a rem to when the user DISMISSES it ("finish this item for good"): IE adds
   * `dismissed` (holding the rep history) and removes `incremental` — see incremental-everything-mo's
   * `src/lib/dismissed/index.ts` (`transferToDismissed`) and `src/lib/consts.ts` (`dismissedPowerupCode`).
   * A doc carrying it is never enrolled again: re-adding `incremental` would undo the user's decision,
   * and leave the rem holding BOTH powerups, a state IE itself never creates (its own re-activation
   * removes `dismissed` and merges the history back).
   */
  dismissedPowerup: 'dismissed',
} as const;

/**
 * Document-title format. A source doc is named `Author - Title` so every author's works sort together
 * (and the author is visible on the flashcard's source in the queue); a source with no author is just
 * `Title`. Collisions escalate with the EM-DASH separator — `Author - Title — Category` →
 * `Author - Title — [id]` — so a disambiguation suffix never looks like part of the author-title pair.
 */
export const AUTHOR_TITLE_SEP = ' - ';
export const DISAMBIG_SEP = ' — ';

/**
 * Readwise's `supplementals` category (its curated popular highlights for a book). These are NOT given
 * their own source document: their highlights live under a `Supplements` header inside the MAIN
 * source's document (matched by title + author). Docs created for a supplemental by an older version
 * are folded in by the sync, like any supplement document (see `SUPPLEMENT_DOC_SUFFIX`).
 */
export const SUPPLEMENTAL_CATEGORY = 'supplementals';
/** Name of the header-1 rem holding a source's supplemental highlights. */
export const SUPPLEMENTS_HEADER = 'Supplements';
/**
 * Suffix for a SUPPLEMENT DOCUMENT — the holding pen for a supplemental whose main source isn't in
 * RemNote yet. It keeps the highlights rather than dropping them; once the main source shows up, the
 * sync stages a "Will merge" row that moves the bullets into its `Supplements` section and deletes the
 * emptied document. Docs an older version created for every supplemental are the same thing and merge
 * the same way.
 */
export const SUPPLEMENT_DOC_SUFFIX = ' - Supplement';

/** Powerup that marks a Rem as a synced Readwise source and holds its metadata + dedup ledger. */
export const SOURCE_POWERUP = 'readwise-source';

/** Property (slot) codes on the Readwise Source powerup. */
export const SOURCE_SLOTS = {
  // Visible, plugin-owned metadata (display order).
  author: 'author',
  category: 'category',
  /** The day of the source's FIRST highlight as a Year-Month-Day reference path under `Readwise/Dates`
   *  (‹2024›-‹05›-‹17›), as Remzot's Date is under `Zotero/Dates` (REMINDERS.md R-010, 2026-11-25). */
  date: 'date',
  location: 'location',
  link: 'link',
  readwiseUrl: 'readwiseUrl',
  cover: 'cover',
  // User-owned: created empty, never compared. Only a merge writes it: the values on a "… - Supplement" document go over to its book.
  tags: 'tags',
  // Hidden, plugin-owned.
  /** The RAW url last written to the visible `link` slot. The visible slot holds a REFERENCE to a link
   *  rem whose NAME can be a page title rather than the url (RemNote derives one), and such a rem is
   *  not even tagged with the built-in Link powerup — so its url is unreadable and comparing the
   *  resolved name against the url stages a "link" row that can never be satisfied. Diffing against
   *  this stored copy instead is exact. Verified live 2026-09-05 on a title-named archive.org link. */
  linkUrl: 'linkUrl',
  userBookId: 'userBookId',
  baseTitle: 'baseTitle',
  externalId: 'externalId',
  syncedHighlightIds: 'syncedHighlightIds',
  lastSyncedAt: 'lastSyncedAt',
} as const;

/**
 * Source fields the re-sync may refresh (diffed by `diffSource`, written by `applyUpdate`). `name` is
 * the document TITLE (a `displayTitle`, reconciled via `setText` — not a slot); the rest are slots.
 * `tags` is user-owned (see SOURCE_SLOTS).
 *
 * `readwise` (the `readwiseUrl` slot) and `cover` are here ONLY so a CORRUPTED slot can be repaired —
 * they are still never value-diffed, because a link rem renders as a page title and an image element
 * never round-trips, so comparing either stages a row that can never be satisfied (the Zot2Rem lesson).
 * `diffSource` reaches them exclusively through the STRUCTURAL `slotHealth` check. See the self-heal
 * block there and the 2026-09-11 changelog entry.
 *
 * `date` (2026-11-25) is repair-only too, for another reason: it is the browser's LOCAL day of the first
 * highlight, so value-diffing it would re-date part of the library whenever a sync runs in another time
 * zone. It is written on create, and on an existing doc only when missing, broken or short — which is
 * also how every doc made before it existed gets one.
 */
export const SOURCE_UPDATABLE = ['name', 'author', 'category', 'date', 'location', 'link', 'readwise', 'cover'] as const;
export type UpdatableField = (typeof SOURCE_UPDATABLE)[number];

/**
 * Document hierarchy under the `Readwise` root. `sources` holds the synced source docs; the rest are
 * lookup documents whose entries are plain rems that source properties reference (and dedup).
 */
export const HIERARCHY = {
  root: 'Readwise',
  sources: 'Sources',
  categories: 'Categories',
  authors: 'Authors',
  locations: 'Locations',
  /** A Year → Month → Day tree; each source's Date property references one path through it. */
  dates: 'Dates',
} as const;

/** Reader (v3) `location` value → display label. Non-Reader sources get `NOT_IN_READER`. */
export const LOCATION_LABEL: Record<string, string> = {
  new: 'Inbox',
  later: 'Later',
  shortlist: 'Shortlist',
  archive: 'Archive',
  feed: 'Feed',
};
export const NOT_IN_READER = 'Not in Reader';
/** The Reader `location` that means the user has FINISHED a document — the "done" signal the
 *  "…Reader sources only once archived" option keys on. Nothing outside Reader says when a thing is done. */
export const READER_ARCHIVE = 'archive';

/**
 * Readwise highlight `color` → RemNote highlight-color format token (a `RichTextFormatName`).
 *
 * ⚠️ `pink → Red`, NOT `Pink`. `RemColor.Pink` exists in the SDK's TypeScript enum and `'Pink'` type-
 * checks fine, but the host REJECTS it at runtime: `richText.applyTextFormatToRange` answers
 * "Invalid Method Arguments … format parameter: Invalid input". Verified live 2026-09-05 by applying
 * every name — Yellow/Blue/Orange/Green/Purple/Red all work, Pink alone throws. An earlier session
 * "corrected" the original plan's `pink → Red` to `pink → Pink` on the strength of the enum alone and
 * never ran it, which silently dropped every pink highlight (the throw skipped the whole bullet).
 * Do NOT change this back without applying 'Pink' against a live host first.
 */
export const COLOR_MAP: Record<string, string> = {
  yellow: 'Yellow',
  blue: 'Blue',
  pink: 'Red',
  orange: 'Orange',
  green: 'Green',
  purple: 'Purple',
};

/**
 * ZOTERO PAPERS (REMINDERS.md R-025, 2026-12-23). Zotwise uploads mo's Zotero papers to Reader with
 * `#citekey=<percent-encoded citekey>` at the end of their link, and Remzot makes a page named exactly
 * like the citekey under `Zotero/Items`. A paper's highlights go on that page, under a "Readwise
 * Highlights" heading; nothing is kept for it under `Readwise/`.
 */
export const PAPER = {
  /** Where Remzot keeps the papers' pages. Looked in directly, and nowhere else: many papers also have a
   *  document of the same name in Uploaded Files. */
  root: 'Zotero',
  items: 'Items',
  /** The heading's text. An untagged heading that already has this name is used, not doubled. */
  heading: 'Readwise Highlights',
  /** Labels, so that Reader's summary and mo's note don't read as the paper's own words. */
  labels: { summary: 'Summary: ', note: 'Note: ' },
  /** The bullet under `Readwise/` in which a page's heading or bullets are built before they are moved there.
   *  Seen only while a sync writes, or after one was cut off by a closed tab. */
  staging: 'Unfinished copy (safe to delete)',
} as const;

/**
 * Powerup on that HEADING (not on the page, whose properties are Remzot's). Hidden slots only, so it adds
 * nothing visible to the page. A powerup's slots can't be cleanly removed once shipped: think twice before
 * adding one.
 */
export const PAPER_POWERUP = 'readwise-paper-highlights';
export const PAPER_SLOTS = {
  /** JSON array of the Readwise sources (`user_book_id`) copied under the heading. This, not the page's
   *  name, is how a paper is found again: a citekey can change, and a paper uploaded twice is two sources. */
  bookIds: 'bookIds',
  /** The ledger, as on a source doc: a JSON array of what was copied: highlight ids, plus
   *  `PAPER_SUMMARY_MARK` and one `paperNoteMark` per source. The other marks below are in it too. */
  syncedHighlightIds: 'syncedHighlightIds',
} as const;
/** Ledger entry for the paper's summary. Copied once per PAGE: a second upload brings its own summary. */
export const PAPER_SUMMARY_MARK = 'summary';
/** Ledger entry for one source's whole-paper note. Copied once per SOURCE: each upload has its own note. */
export const paperNoteMark = (bookId: number): string => `note:${bookId}`;
/** Ledger entry for "this heading was made Incremental". Done once: one that is taken out of Incremental
 *  Everything later is not put back. */
export const PAPER_INCREMENTAL_MARK = 'incremental';
/** Ledger entry for the page a heading was made on. Only there does it take in a further upload of its paper: moved to
 *  another paper's page, it keeps to its own (review by Duet, finding S-1, 2026-12-25). */
export const paperPageMark = (pageId: string): string => `page:${pageId}`;

/** In the plugin's synced storage, with the id of the source powerup's rem behind it (another in each knowledge base): all sources that have ever
 *  been copied there, as [Readwise id, id of the document]. A document that the user deletes takes its ledger with it, so nothing else would tell
 *  that its source isn't new. */
export const SOURCES_HERE_KEY = 'sources-copied-here';

/** Widget file name (matches src/widgets/readwise_sync.tsx). */
export const SYNC_WIDGET = 'readwise_sync';
