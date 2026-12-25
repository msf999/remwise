import {
  declareIndexPlugin,
  PropertyLocation,
  PropertyType,
  type ReactRNPlugin,
  WidgetLocation,
} from '@remnote/plugin-sdk';
import '../style.css';
import '../index.css';
import {
  CATEGORIES,
  CATEGORY_LABEL,
  categorySettingId,
  PAPER_POWERUP,
  PAPER_SLOTS,
  SETTINGS,
  SOURCE_POWERUP,
  SOURCE_SLOTS,
  SYNC_WIDGET,
} from '../lib/consts';
// Namespace imports used ONLY by the dev-server-gated test hook at the end of onActivate.
import * as consts from '../lib/consts';
import * as papers from '../lib/papers';
import * as api from '../lib/readwiseApi';
import * as shared from '../lib/shared';
import * as sync from '../lib/sync';
import * as text from '../lib/text';

async function onActivate(plugin: ReactRNPlugin) {
  // ── Settings ──────────────────────────────────────────────────────────────
  await plugin.settings.registerStringSetting({
    id: SETTINGS.apiKey,
    title: 'Readwise access token',
    description:
      'Get it from https://readwise.io/access_token. A read-only token is fine (Remwise only reads). ' +
      'Remwise checks it for you when you open the Sync Readwise popup.',
  });

  await plugin.settings.registerStringSetting({
    id: SETTINGS.tagFilter,
    title: 'Tags to copy (comma-separated)',
    description:
      'Copy highlights carrying one of these tags (case-insensitive). If a SOURCE itself has the tag ' +
      '(a book/article tag in Readwise), ALL of its highlights are copied. Leave empty to copy every ' +
      'highlight. Tip: on your first sync, try a single tag (e.g. "science") to see how it looks.',
    defaultValue: '',
  });

  await plugin.settings.registerBooleanSetting({
    id: SETTINGS.applyColors,
    title: 'Apply highlight colors',
    description:
      "When ON, each NEW highlight's Readwise color (yellow/blue/pink/orange/green/purple) is applied as a " +
      "RemNote highlight color. Pink becomes red, because plugins can't set pink. Highlights already in RemNote " +
      'are never edited, so they stay as they are. When OFF (the default), highlights come without colors.',
    defaultValue: false,
  });

  await plugin.settings.registerBooleanSetting({
    id: SETTINGS.showLocation,
    title: "Show each highlight's location",
    description:
      'When ON, each NEW highlight ends with where it sits in its source: "p. 42" for a page, "loc. 1234" ' +
      'for a Kindle location, "12:34" for a podcast or video (sources that give no such place get nothing). ' +
      'Highlights already in RemNote are never edited, so they stay as they are. OFF by default.',
    defaultValue: false,
  });

  for (const c of CATEGORIES) {
    await plugin.settings.registerBooleanSetting({
      id: categorySettingId(c),
      title: `Include ${CATEGORY_LABEL[c]}`,
      description:
        `Include Readwise ${CATEGORY_LABEL[c].toLowerCase()} when syncing. ` +
        '(Turn all five category toggles off and nothing syncs.)',
      defaultValue: true,
    });
  }

  await plugin.settings.registerBooleanSetting({
    id: SETTINGS.initIncremental,
    title: 'Make source docs Incremental (Incremental Everything)',
    description:
      'When ON, Remwise enrols source documents into the Incremental Everything plugin (due today). By ' +
      'default (see the next setting) each source is enrolled once: when it is first synced, or — a ' +
      'source you are still reading in Readwise Reader — when you archive it there. For a Zotero paper it is ' +
      'the "Readwise Highlights" heading on its page, once you have archived the paper. Requires that plugin ' +
      'installed and running; otherwise nothing is enrolled, and the sync preview warns you. A document ' +
      'you dismissed in Incremental Everything is never enrolled again. NOTE: Incremental Everything takes ' +
      'newly-enrolled docs into its queue when it next starts — or at once when you run its "Refresh ' +
      'IncRem Cache" command (recent versions; with an older one, reload it).',
    defaultValue: false,
  });

  await plugin.settings.registerBooleanSetting({
    id: SETTINGS.readerOnlyWhenArchived,
    title: '…Reader sources only once archived (done)',
    description:
      'Applies when "Make source docs Incremental" is ON. When ON (the default), every source is enrolled ' +
      'ONCE. A source from Readwise Reader is enrolled when you have finished it, i.e. archived it in ' +
      'Reader: at its first sync if it is archived already, otherwise at the first sync after you archive ' +
      'it (listed under "Will make Incremental" in the preview). Every other source (books from Kindle and ' +
      'other e-readers, tweets and podcasts saved outside Reader, manual imports) has no "done" signal and ' +
      'is enrolled at its first sync. A document taken out of Incremental Everything is not enrolled ' +
      'again unless a sync sees it out of the Archive and a later one sees it archived again. A document ' +
      'synced while "Make source docs Incremental" was off is enrolled only if a later sync sees it move ' +
      "into Reader's Archive. When OFF, every source is enrolled when it is created and again whenever " +
      'it gains a new highlight. Either way, a "- Supplement" document is never enrolled, and a Zotero ' +
      'paper only once it is archived.',
    defaultValue: true,
  });

  // ── Powerup: marks a Rem as a synced Readwise source + holds its metadata and dedup ledger ──
  // Re-registration does NOT change an EXISTING property's type/location (fresh installs only); on an
  // existing KB align each one once via its property-definition config menu in RemNote.
  await plugin.app.registerPowerup({
    name: 'Readwise Source',
    code: SOURCE_POWERUP,
    description: 'Marks a Rem as a source imported from Readwise and holds its metadata.',
    options: {
      properties: [
        { code: SOURCE_SLOTS.author, name: 'Author', onlyProgrammaticModifying: true,
          propertyType: PropertyType.TEXT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        { code: SOURCE_SLOTS.category, name: 'Category', onlyProgrammaticModifying: true,
          propertyType: PropertyType.TEXT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        // The day of the source's first highlight, as a Year-Month-Day path under Readwise/Dates (2026-11-25).
        { code: SOURCE_SLOTS.date, name: 'Date', onlyProgrammaticModifying: true,
          propertyType: PropertyType.TEXT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        { code: SOURCE_SLOTS.location, name: 'Location', onlyProgrammaticModifying: true,
          propertyType: PropertyType.TEXT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        { code: SOURCE_SLOTS.link, name: 'Link', onlyProgrammaticModifying: true,
          propertyType: PropertyType.URL, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        { code: SOURCE_SLOTS.readwiseUrl, name: 'Readwise', onlyProgrammaticModifying: true,
          propertyType: PropertyType.TEXT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        { code: SOURCE_SLOTS.cover, name: 'Cover', onlyProgrammaticModifying: true,
          propertyType: PropertyType.TEXT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        // User-owned: created empty, written only when a "- Supplement" document's tags move to its book.
        { code: SOURCE_SLOTS.tags, name: 'Tags',
          propertyType: PropertyType.MULTI_SELECT, propertyLocation: PropertyLocation.ONLY_DOCUMENT },
        // Hidden identity / bookkeeping.
        { code: SOURCE_SLOTS.linkUrl, name: 'Link URL', onlyProgrammaticModifying: true, hidden: true },
        { code: SOURCE_SLOTS.userBookId, name: 'Readwise Book ID', onlyProgrammaticModifying: true, hidden: true },
        { code: SOURCE_SLOTS.baseTitle, name: 'Base Title', onlyProgrammaticModifying: true, hidden: true },
        { code: SOURCE_SLOTS.externalId, name: 'Reader Doc ID', onlyProgrammaticModifying: true, hidden: true },
        { code: SOURCE_SLOTS.syncedHighlightIds, name: 'Synced Highlight IDs', onlyProgrammaticModifying: true, hidden: true },
        { code: SOURCE_SLOTS.lastSyncedAt, name: 'Last Synced', onlyProgrammaticModifying: true, hidden: true },
      ],
    },
  });

  // ── Powerup: marks the "Readwise Highlights" heading on a Zotero paper's page (R-025, 2026-12-23) ──
  // Separate from the one above, whose visible properties would show on the page. Hidden slots only.
  await plugin.app.registerPowerup({
    name: 'Readwise Paper Highlights',
    code: PAPER_POWERUP,
    description:
      "Marks the heading on a paper's page that holds its Readwise highlights, and remembers which ones were copied.",
    options: {
      properties: [
        { code: PAPER_SLOTS.bookIds, name: 'Readwise Book IDs', onlyProgrammaticModifying: true, hidden: true },
        { code: PAPER_SLOTS.syncedHighlightIds, name: 'Synced Highlight IDs', onlyProgrammaticModifying: true, hidden: true },
      ],
    },
  });
  // RemNote shows a powerup as a tag beside the rem. On this heading it says nothing, so hide it. With a
  // second tag RemNote writes "2 tags" instead, which this leaves alone, and so its list of them (looked at
  // 2026-12-24). If RemNote renames these classes, the tag merely shows again.
  await plugin.app
    .registerCSS(
      PAPER_POWERUP,
      `[data-rem-tags~="${PAPER_POWERUP}"] .hierarchy-editor__tag-bar__tag:has(.rem-powerup-icon) { display: none; }`
    )
    .catch(() => undefined); // it is only for looks: the popup and the command below must come all the same

  // ── Sync popup + commands ──────────────────────────────────────────────────
  await plugin.app.registerWidget(SYNC_WIDGET, WidgetLocation.Popup, {
    dimensions: { height: 800, width: 1000 },
  });

  // The ONLY command, named "Remwise: …" like the sibling plugins' ("Remzot: …", "Rem2Tex: …"). Omnibar
  // position is NOT controllable from the SDK (Command has no priority/order field) and is NOT
  // alphabetical — RemNote ranks commands by recency/frequency of use. quickCode 'rw' opens it directly.
  await plugin.app.registerCommand({
    id: 'sync-readwise',
    name: 'Remwise: Sync Readwise',
    quickCode: 'rw',
    action: async () => {
      // clickOutsideToClose = false: the popup closes only through its own ✕, which is disabled while an
      // apply runs. A click on the backdrop used to be able to kill the frame mid-apply — a half-written
      // row and up to LEDGER_CHECKPOINT − 1 duplicate highlights next run (review finding, 2026-11-24).
      await plugin.widget.openPopup(SYNC_WIDGET, undefined, false);
    },
  });

  // ── Automated-test hook — DEV ONLY ────────────────────────────────────────
  // Exposes the plugin handle and the engine on this widget's window so the test harness
  // (scripts/suite.js + scripts/popup-ui.js, driven over the Chrome DevTools Protocol by scripts/cdp.js) can run the REAL
  // engine against the REAL knowledge base using SYNTHETIC Readwise data — the only way to cover
  // edge cases the live API will never hand us on demand. Gated on the bundle being served from the
  // local dev server, so a packaged build never activates it. NOTE: the engine is imported
  // STATICALLY above (a dynamic import broke the widget bundle), so the code IS present in the
  // packaged index.js — inert, but present. It only calls the same public functions the popup calls,
  // so it cannot change how the plugin behaves.
  try {
    if (typeof location !== 'undefined' && location.hostname === 'localhost') {
      (globalThis as unknown as Record<string, unknown>).__remwise = { plugin, sync, papers, shared, text, api, consts };
    }
  } catch {
    /* a test hook must never break activation */
  }
}

async function onDeactivate(_: ReactRNPlugin) {}

declareIndexPlugin(onActivate, onDeactivate);
