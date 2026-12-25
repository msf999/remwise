/** Small rem, ledger and highlight helpers shared by the two engines: `sync.ts` (documents under
 *  `Readwise/Sources`) and `papers.ts` (Zotero papers' own pages). */
import { RemType, type PluginRem, type RNPlugin, type RichTextInterface } from '@remnote/plugin-sdk';
import { HIERARCHY } from './consts';
import type { SyncLog } from './log';
import { colorFormat, highlightLocationLabel } from './readwiseApi';
import { markdownText } from './text';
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
 * RemNote's hidden References section: a search portal it stores INSIDE a document (`query:<the doc>`, or `query:#<the tag>`)
 * the first time a doc with backlinks is shown. It never renders as a bullet, but `getChildrenRem()`
 * returns it, so a fold used to MOVE it as if it were content — into the canonical lookup rem, or into a
 * main document's Supplements section (review finding, 2026-11-24; Remzot's `isSearchPortal`, its R-031).
 * A search portal that the USER made has the same type but asks for something else, and is content (seen in both libraries on
 * 2026-12-25; until then it was taken for RemNote's, and deleted with the document that was folded).
 */
export function isReferencesPortal(rem: PluginRem): boolean {
  if (rem.type !== RemType.PORTAL) return false;
  const query = [...(rem.text ?? [])], about = query.pop();
  return typeof about === 'object' && about.i === 'q' && about._id === rem.parent && ['query:', 'query:#'].includes(query.join(''));
}

/** True for RemNote's internal machinery rems (powerup defs, slots, property rems). Never content. */
export async function isStructuralRem(rem: PluginRem): Promise<boolean> {
  if (isReferencesPortal(rem)) return true;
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

/** What to say when one of Remwise's own powerups is not there: every property would read as empty. */
export const notRegistered = (name: string): string =>
  `${name} powerup is not registered — switch Remwise off and on in RemNote's Settings → Plugins, then sync again.`;

/** What this run knows about whether the user has finished a source. Mirrors the Location property:
 *  - `archived`  — in Reader's archive: done.
 *  - `reading`   — in Reader, anywhere else (inbox, later, shortlist, feed): not done yet.
 *  - `no-signal` — not in Reader (no `external_id`, or a COMPLETE sweep did not find it): Kindle and
 *                  other e-readers, tweets/podcasts saved elsewhere, supplementals, manual imports, a
 *                  Reader doc since deleted. Readwise has no "done" for these — the v2 export has no
 *                  finished/read field at all.
 *  - `unknown`   — a Reader source an INCOMPLETE sweep did not reach. Never read as done. */
export type DoneState = 'archived' | 'reading' | 'no-signal' | 'unknown';

// ───────────────────────── Ledger ─────────────────────────

/** Parse a source's synced-highlight-ids ledger into a Set. Missing/blank → an empty one, silently (a new document has none yet). One that
 *  isn't a list any more, because two devices' writes have run together, say, is picked apart: what can still be read in it counts, since
 *  what is forgotten comes back as new if the user has deleted it. */
export function parseLedger(raw: string, log?: SyncLog): Set<string> {
  const s = (raw ?? '').trim();
  if (!s) return new Set();
  try {
    const arr = JSON.parse(s);
    if (Array.isArray(arr)) return new Set(arr.map((x) => String(x)));
  } catch {
    /* below */
  }
  const ids = new Set(Array.from(s.matchAll(/"([^"[\],\\]+)"/g), (found) => found[1]));
  log?.log('plan', `WARNING: a damaged sync ledger: ${ids.size} entries could be read in it. What stands in the document counts as copied; what you deleted there may come back.`);
  return ids;
}

export const serializeLedger = (ids: Set<string>): RichTextInterface => [JSON.stringify([...ids])];

/** Checkpoint the ledger every N added highlights, so a failure late in a long row leaves at most N
 *  copied-but-unrecorded highlights. The next sync knows those by their 📌, but one that the user deletes before then comes back. A
 *  checkpoint that fails STOPS the row (review finding 3, 2026-11-25): carrying on while checkpoints
 *  fail let that tail grow without bound. */
export const LEDGER_CHECKPOINT = 5;

// ───────────────────────── Highlight bullets ─────────────────────────

/** How a new highlight bullet looks: its Readwise colour, and where it sits in its source. */
export interface HighlightLook {
  colors: boolean;
  location: boolean;
}

/** Create one highlight bullet and return it: its text (color-formatted when `look.colors`, followed by its
 *  location when `look.location`), with an optional note child. Text and note go through `asText`, a paper's
 *  own rules; without it the text goes through `markdownText` and the note stays as it was typed. The rich
 *  text is built BEFORE the rem exists (a parse failure leaves nothing behind), the rem is parented FIRST
 *  (under the Readwise root it is removable), and any failure after that removes the partial bullet again —
 *  the highlight isn't ledgered, so the next run re-adds it cleanly instead of duplicating it. */
export async function addHighlight(
  plugin: RNPlugin,
  sourceDoc: PluginRem,
  h: ReadwiseHighlight,
  look: HighlightLook,
  position: number,
  log?: SyncLog,
  asText?: (text: string) => RichTextInterface
): Promise<PluginRem> {
  const text = (h.text ?? '').trim() || '(empty highlight)';
  let rt = asText ? asText(text) : await markdownText(plugin, text);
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

  // Moved into a document that is gone by now, a rem stays at the top level, without a word: every highlight that is left would end up there.
  // (A paper's is made in the staging bullet, and its move to the page is checked.)
  if (!asText && !(await plugin.rem.findOne(sourceDoc._id))) throw new Error('the document it belongs to is gone — press Refresh');
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error('createRem returned undefined for a highlight');
  try {
    // Explicit position: setParent PREPENDS by default, which would reverse Readwise's order.
    await rem.setParent(sourceDoc, position);
    if (note) {
      const noteRem = await plugin.rem.createRem();
      if (!noteRem) throw new Error("createRem returned undefined for a highlight's note");
      await noteRem.setParent(rem);
      await noteRem.setText(asText ? asText(note) : [note]);
    }
    // LAST: a highlight that stands there with its 📌 counts as copied, so its note has to be there by then.
    await rem.setText(rt);
  } catch (err) {
    // Sanctioned delete #3 of 5 (see the Delete-scope design note): the per-bullet counterpart of
    // createSourceDoc's rollback. Best effort — if `setParent` was what failed, the rem is not yet under
    // the Readwise root and the manifest's Delete scope does not reach it.
    await rem.remove().catch(() => undefined); // removes the note child with it
    throw err;
  }
  return rem;
}
