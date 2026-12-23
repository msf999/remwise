/** Small rem, ledger and highlight helpers shared by the two engines: `sync.ts` (documents under
 *  `Readwise/Sources`) and `papers.ts` (Zotero papers' own pages). Moved out of `sync.ts` unchanged on
 *  2026-12-23, except `addHighlight`, which now returns the bullet and takes an optional `HighlightText`. */
import { PORTAL_TYPE, RemType, type PluginRem, type RNPlugin, type RichTextInterface } from '@remnote/plugin-sdk';
import { HIERARCHY } from './consts';
import type { SyncLog } from './log';
import { colorFormat, highlightLocationLabel } from './readwiseApi';
import type { ReadwiseHighlight } from './types/readwise';

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Yield to the macrotask queue so the plugin-widget iframe can paint, run GC, and answer the host's
 *  liveness pings BETWEEN apply items. Without this a large apply is one tight burst of thousands of
 *  SDK round-trips and the iframe can exhaust its renderer-process memory → the browser kills the frame
 *  (the grey "sad tab" crash seen on big syncs). A macrotask (setTimeout) — not a microtask — is what
 *  actually lets the event loop breathe between items. */
export const yieldToHost = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
export const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function remName(plugin: RNPlugin, rem: PluginRem): Promise<string> {
  return rem.text ? (await plugin.richText.toString(rem.text)).trim() : '';
}

/** NFC + whitespace-collapse for name/value comparisons (stops phantom re-write loops). */
export function nameKey(s: string): string {
  return s.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * RemNote's hidden References section: a SEARCH portal it stores INSIDE a document (`query:<the doc>`)
 * the first time a doc with backlinks is shown. It never renders as a bullet, but `getChildrenRem()`
 * returns it, so a fold used to MOVE it as if it were content — into the canonical lookup rem, or into a
 * main document's Supplements section (review finding, 2026-11-24; Remzot's `isSearchPortal`, its R-031).
 * A portal the USER made is a different portal type and stays content. Only portals pay a host call.
 */
async function isSearchPortal(rem: PluginRem): Promise<boolean> {
  if (rem.type !== RemType.PORTAL) return false;
  try {
    return (await rem.getPortalType()) === PORTAL_TYPE.SEARCH_PORTAL;
  } catch {
    return false;
  }
}

/** True for RemNote's internal machinery rems (powerup defs, slots, property rems). Never content. */
export async function isStructuralRem(rem: PluginRem): Promise<boolean> {
  if (await isSearchPortal(rem)) return true;
  const flags = await Promise.all([
    rem.isPowerup().catch(() => false),
    rem.isPowerupProperty().catch(() => false),
    rem.isPowerupSlot().catch(() => false),
    rem.isPowerupEnum().catch(() => false),
    rem.isPowerupPropertyListItem().catch(() => false),
    rem.isSlot().catch(() => false),
  ]);
  return flags.some(Boolean);
}

export async function ensureRoot(plugin: RNPlugin): Promise<PluginRem> {
  let root = await plugin.rem.findByName([HIERARCHY.root], null);
  if (!root) {
    root = await plugin.rem.createRem();
    if (!root) throw new Error('Failed to create the Readwise root document.');
    await root.setText([HIERARCHY.root]);
    await root.setIsDocument(true);
  }
  return root;
}

/**
 * `getPowerupByCode`, but `undefined` when no ENABLED plugin registers the code. The host does not
 * resolve to undefined for such a code — it THROWS "Cannot find powerup" — even when the powerup's rem
 * is still in the knowledge base (found live 2026-11-24 with Incremental Everything switched off: an
 * unguarded lookup made the whole preview fail whenever "Make source docs Incremental" was on).
 * `rem.hasPowerup` of an unregistered code is safe: it just answers false.
 */
export async function findPowerup(plugin: RNPlugin, code: string): Promise<PluginRem | undefined> {
  try {
    return (await plugin.powerup.getPowerupByCode(code)) ?? undefined;
  } catch {
    return undefined;
  }
}

// ───────────────────────── Ledger ─────────────────────────

/** Parse the synced-highlight-ids ledger. Missing/blank → empty Set (silently — a fresh doc has none);
 *  present-but-unparseable → empty Set PLUS a warning log line (never silently empties a corrupt
 *  ledger). Always WRITE with serializeLedger. */
export function parseLedger(raw: string, log?: SyncLog): Set<string> {
  const s = (raw ?? '').trim();
  if (!s) return new Set();
  try {
    const arr = JSON.parse(s);
    if (Array.isArray(arr)) return new Set(arr.map((x) => String(x)));
    throw new Error('not an array');
  } catch {
    log?.log('plan', 'WARNING: a source has an unreadable sync ledger — treating as empty; its highlights may be re-copied.');
    return new Set();
  }
}

export const serializeLedger = (ids: Set<string>): RichTextInterface => [JSON.stringify([...ids])];

/** Checkpoint the ledger every N added highlights, so a failure late in a long row leaves at most N
 *  copied-but-unrecorded highlights (the one thing that can produce duplicates on the next run). A
 *  checkpoint that fails STOPS the row (review finding 3, 2026-11-25): carrying on while checkpoints
 *  fail let that tail grow without bound — hundreds of highlights copied twice. */
export const LEDGER_CHECKPOINT = 5;

// ───────────────────────── Highlight bullets ─────────────────────────

/** How a new highlight bullet looks: its Readwise colour, and where it sits in its source. */
export interface HighlightLook {
  colors: boolean;
  location: boolean;
}

/** How a highlight's text and its note become rich text. */
export interface HighlightText {
  body: (plugin: RNPlugin, text: string) => Promise<RichTextInterface>;
  note: (note: string) => RichTextInterface;
}

/** An ordinary source's: RemNote's own Markdown parser, and the note as it was typed. */
const PLAIN_TEXT: HighlightText = {
  body: (plugin, text) => plugin.richText.parseFromMarkdown(text),
  note: (note) => [note],
};

/** Create one highlight bullet and return it: its text through `asText` (color-formatted when `look.colors`,
 *  followed by its location when `look.location`), with an optional note child. The rich text is built BEFORE
 *  the rem exists (a parse failure leaves nothing behind), the rem is parented FIRST (under the Readwise root
 *  it is removable), and any failure after that removes the partial bullet again — the highlight isn't
 *  ledgered, so the next run re-adds it cleanly instead of duplicating it. */
export async function addHighlight(
  plugin: RNPlugin,
  sourceDoc: PluginRem,
  h: ReadwiseHighlight,
  look: HighlightLook,
  position: number,
  log?: SyncLog,
  asText: HighlightText = PLAIN_TEXT
): Promise<PluginRem> {
  const text = (h.text ?? '').trim() || '(empty highlight)';
  let rt = await asText.body(plugin, text);
  const fmt = look.colors ? colorFormat(h.color) : undefined;
  if (fmt) {
    // Colour is decoration: if the host rejects the format name (it validates more strictly than the
    // SDK's own types — 'Pink' type-checks but throws), import the highlight PLAIN rather than lose it.
    // Without this, one unsupported colour drops the bullet AND keeps it out of the ledger, so it is
    // retried and fails on every future sync.
    try {
      const plain = await plugin.richText.toString(rt);
      rt = await plugin.richText.applyTextFormatToRange(rt, 0, plain.length, fmt as never);
    } catch (err) {
      log?.log('apply', `  highlight ${h.id}: colour "${fmt}" rejected by RemNote (${errMsg(err)}) — imported as plain text.`);
    }
  }
  // "Show each highlight's location" (default OFF; REMINDERS.md R-008, 2026-11-25): where it sits in its
  // source, as plain text after the highlight — outside the colour range, before the pin.
  const where = look.location ? highlightLocationLabel(h) : '';
  if (where) rt = [...rt, ` (${where})`];
  // Append a 📌 pin — a markdown hyperlink to the highlight's classic Readwise open-link
  // (readwise.io/open/<id>) — preceded by an explicit space element so it's separated from the
  // highlight text (parseFromMarkdown trims a leading space). Parsed separately so the pin never
  // inherits the highlight color; the URL is embedded directly in the link element.
  const sourceUrl = (h.readwise_url ?? '').trim() || (h.url ?? '').trim();
  if (sourceUrl) {
    const pinRt = await plugin.richText.parseFromMarkdown(`[📌](${sourceUrl})`);
    rt = [...rt, ' ', ...pinRt];
  }
  const note = (h.note ?? '').trim();

  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error('createRem returned undefined for a highlight');
  try {
    // Explicit position: setParent PREPENDS by default, which would reverse Readwise's order.
    await rem.setParent(sourceDoc, position);
    await rem.setText(rt);
    if (note) {
      const noteRem = await plugin.rem.createRem();
      if (noteRem) {
        await noteRem.setParent(rem);
        await noteRem.setText(asText.note(note));
      }
    }
  } catch (err) {
    // Sanctioned delete #3 of 5 (see the Delete-scope design note): the per-bullet counterpart of
    // createSourceDoc's rollback. Best effort — if `setParent` was what failed, the rem is not yet under
    // the Readwise root and the manifest's Delete scope does not reach it.
    await rem.remove().catch(() => undefined); // removes the note child with it
    throw err;
  }
  return rem;
}
