import { renderWidget, usePlugin } from '@remnote/plugin-sdk';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import manifest from '../../public/manifest.json';
import { HIERARCHY, PAPER, SETTINGS, type UpdatableField } from '../lib/consts';
import { SyncLog } from '../lib/log';
import type { PaperEntry } from '../lib/papers';
import {
  fetchExport,
  fetchReaderDocs,
  getIncludedCategories,
  getToken,
  isAbortError,
  isToastedError,
  parseTagFilter,
  say,
  verifyToken,
} from '../lib/readwiseApi';
import {
  applySyncPlan,
  type ApplySelection,
  buildSyncContext,
  computeSyncPlan,
  type IncrementalReason,
  type SourceCreateEntry,
  type SyncContext,
  type SyncPlan,
} from '../lib/sync';

/** Copy text to the clipboard, falling back to a hidden textarea (the clipboard API can be blocked
 *  inside iframes). */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const clip = (s: string | null | undefined, n = 90): string => {
  const one = (s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const Check = (props: { checked: boolean; indeterminate?: boolean; disabled?: boolean; onChange: () => void }) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!props.indeterminate && !props.checked;
  }, [props.indeterminate, props.checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      style={{ cursor: 'pointer', flexShrink: 0 }}
      checked={props.checked}
      disabled={props.disabled}
      onChange={props.onChange}
    />
  );
};

// ── Module-level styles + Section ──────────────────────────────────────────────
// `Section` MUST live outside `ReadwiseSync`: a component defined inside another component's body gets
// a brand-new identity on every render, so React unmounts and remounts its entire subtree — here the
// whole (possibly 1000+-row) preview list — on every checkbox click or status update. At module level
// it is a stable type, so React reconciles the existing DOM in place (a re-render, not a remount).
const GREY = 'var(--rn-clr-content-secondary, #6b7280)';
const AMBER = '#c2620c'; // reads on RemNote's light and on its dark background
const LINE = '1px solid var(--rn-clr-border-opaque, #e5e7eb)';
const rowStyle: CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '3px 0' };
const sectionStyle: CSSProperties = { border: LINE, borderRadius: 8, marginBottom: 10 };
const headerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 12px',
  cursor: 'pointer',
  fontWeight: 600,
};
const bodyStyle: CSSProperties = { padding: '4px 12px 10px 12px' };
/** Appended to a create / add row that also enrols its doc in Incremental Everything (decided by the
 *  plan: `makeIncremental` on the entry). An EXISTING doc enrolled by the default rule — it moved into
 *  the Archive, or its first-sync enrolment never happened — gets its own section instead. */
const INC_HINT = ' · will be made Incremental';
const NEEDED_HINT = ' · its popular highlights wait for it in a “… - Supplement” document';
/** Why an existing doc is in the "Will make Incremental" section (`IncrementalEntry.reason`). */
const INC_REASON: Record<IncrementalReason, string> = {
  moved: 'moved to the Archive in Reader',
  first: 'not made Incremental at its first sync — retrying',
  paper: `Zotero paper archived in Reader: its “${PAPER.heading}” heading`,
};

/** The tickable parts of a Zotero paper's row, in the order they stand on its page. */
const paperParts = (e: PaperEntry): { id: string; text: string }[] => [
  ...(e.summary ? [{ id: `${e.id}:summary`, text: PAPER.labels.summary + e.summary.text }] : []),
  ...e.notes.map((n) => ({ id: `${e.id}:note:${n.bookId}`, text: PAPER.labels.note + n.text })),
  ...e.highlights.map((h) => ({ id: `${e.id}:${h.id}`, text: h.text })),
];
const papersPage = `${PAPER.root}/${PAPER.items}`;

/** Select-all state for a section header; omitted for a read-only section. */
interface SelectAll {
  allOn: boolean;
  someOn: boolean;
  disabled: boolean;
  onToggleAll: () => void;
}

const Section = (props: {
  title: string;
  count: number;
  isOpen: boolean;
  onToggle: () => void;
  select?: SelectAll;
  children: ReactNode;
}) => {
  if (props.count === 0) return null;
  return (
    <div style={sectionStyle}>
      <div style={headerStyle} onClick={props.onToggle}>
        <span style={{ width: 14 }}>{props.isOpen ? '▾' : '▸'}</span>
        {props.select && (
          <span onClick={(e) => e.stopPropagation()}>
            <Check
              checked={props.select.allOn}
              indeterminate={props.select.someOn}
              disabled={props.select.disabled}
              onChange={props.select.onToggleAll}
            />
          </span>
        )}
        <span>
          {props.title} ({props.count})
        </span>
      </div>
      {props.isOpen && <div style={bodyStyle}>{props.children}</div>}
    </div>
  );
};

export const ReadwiseSync = () => {
  const plugin = usePlugin();

  const [status, setStatus] = useState('Ready. Click "Get from Readwise" to preview what will sync.');
  /** A non-fatal problem worth keeping on screen (e.g. the Reader location sweep stopped early). */
  const [warning, setWarning] = useState('');
  const [busy, setBusy] = useState(false);
  /** True only while applySyncPlan is running — drives the compact panel that hides the big list. */
  const [syncApplying, setSyncApplying] = useState(false);
  const [applied, setApplied] = useState(false);
  const [plan, setPlan] = useState<SyncPlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Set<string>>(new Set());
  /** Row id → why it failed, or what in it did. */
  const [reasons, setReasons] = useState<Map<string, string>>(new Map());
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set(['already', 'log']));
  const [hasLog, setHasLog] = useState(false);
  const [tags, setTags] = useState<string[]>([]);

  const ctxRef = useRef<SyncContext | null>(null);
  const logRef = useRef<SyncLog | null>(null);
  const previewStartedRef = useRef(false);
  // Cancels an in-flight fetch when the popup closes: fetchExport + the minute-long throttled Reader
  // sweep would otherwise keep running, setting state on an unmounted widget and toasting into the void.
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  // On open: show the active tag filter AND validate the token so a missing/invalid one is caught right
  // here (with a friendly pointer to settings) instead of mid-fetch as an HTTP 401. The tag line is set
  // regardless; only the STATUS text is gated on `previewStartedRef` (the user clicking "Get from
  // Readwise" mid-check) so the async verify result never clobbers a fetch that's already underway.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const tagList = parseTagFilter(await plugin.settings.getSetting<string>(SETTINGS.tagFilter));
      const token = await getToken(plugin);
      if (cancelled) return;
      setTags(tagList);
      if (previewStartedRef.current) return;
      if (!token) {
        setStatus('No Readwise token set — add one in the plugin settings (readwise.io/access_token) to sync.');
        return;
      }
      setStatus('Checking your Readwise token…');
      const check = await verifyToken(token);
      if (cancelled || previewStartedRef.current) return;
      setStatus(
        check === 'ok'
          ? 'Ready. Click "Get from Readwise" to preview what will sync.'
          : check === 'invalid'
            ? 'Readwise rejected your token — check it in the plugin settings (readwise.io/access_token).'
            : 'Couldn’t reach Readwise to check your token (offline, or Readwise is busy) — you can still try "Get from Readwise".'
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [plugin]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const setMany = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) (on ? next.add(id) : next.delete(id));
      return next;
    });

  const toggleCollapse = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });

  // ── Preview ────────────────────────────────────────────────────────────────
  const handlePreview = async () => {
    previewStartedRef.current = true;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setApplied(false);
    setPlan(null);
    setDone(new Set());
    setFailed(new Set());
    setReasons(new Map());
    setProgress(null);
    setWarning('');
    const log = (logRef.current ??= new SyncLog()); // one for as long as the popup is open: what went wrong is looked for after a Refresh
    try {
      const tagList = parseTagFilter(await plugin.settings.getSetting<string>(SETTINGS.tagFilter));
      const included = await getIncludedCategories(plugin);
      setTags(tagList);
      const { major, minor, patch } = manifest.version;
      log.log('plan', `Remwise ${major}.${minor}.${patch}. Tags: ${tagList.join(', ') || '(all)'}. Categories: ${[...included].join(', ') || '(none)'}.`);
      if (included.size === 0) {
        setStatus('All five "Include …" category settings are off — nothing to sync. Turn at least one on in the plugin settings.');
        log.log('plan', 'No category included — nothing fetched.');
        return;
      }

      const onWait = (seconds: number) => {
        if (mountedRef.current) setStatus(`Readwise doesn't answer, or asks for a pause. Trying again in ${Math.round(seconds)} seconds…`);
      };
      setStatus('Fetching your full Readwise library…');
      const { sources } = await fetchExport(plugin, {
        signal: ac.signal,
        onProgress: (s, h) => {
          if (mountedRef.current) setStatus(`Fetched ${s} sources, ${h} highlights…`);
        },
        onWait,
        log,
      });

      setStatus('Fetching Readwise Reader locations… (≈20 requests/min)');
      const reader = await fetchReaderDocs(plugin, {
        signal: ac.signal,
        onProgress: (n, of) => {
          if (!mountedRef.current) return;
          setProgress({ completed: n, total: Math.max(n, of) });
          setStatus('Fetching Readwise Reader locations… (≈20 requests/min)');
        },
        onWait,
        log,
      });
      setProgress(null);
      // Collected, not set one-by-one: a second setWarning would silently replace the first.
      const warnings: string[] = [];
      if (!reader.complete)
        warnings.push(
          `Reader locations are incomplete this run (${reader.error ?? 'unknown error'}; ${reader.docs.size} docs mapped) — ` +
            'unmapped sources keep their current location and link, and one created now gets them from a later complete run.'
        );

      setStatus('Comparing against RemNote…');
      const ctx = await buildSyncContext(plugin, {
        tagList,
        included,
        readerByExternalId: reader.docs,
        readerComplete: reader.complete,
        log,
      });
      ctxRef.current = ctx;
      const p = await computeSyncPlan(plugin, sources, ctx, log);
      if (ac.signal.aborted) return;
      setPlan(p);
      if (p.orphanDocNames.length)
        warnings.push(
          `${p.orphanDocNames.length} document(s) under Readwise/Sources carry the plugin's tag but no Readwise id ` +
            `(${p.orphanDocNames.slice(0, 3).join(', ')}${p.orphanDocNames.length > 3 ? ', …' : ''}): left by an interrupted sync, or ` +
            'tagged or copied by hand. Their sources get a new document, so delete the ones with nothing of yours in them.'
        );
      if (p.doubledDocNames.length)
        warnings.push(
          `${p.doubledDocNames.length} source(s) have two documents under Readwise/Sources ` +
            `(${p.doubledDocNames.slice(0, 3).join(', ')}${p.doubledDocNames.length > 3 ? ', …' : ''}). Only the older one is kept up to ` +
            'date (the one further down in Sources, if you have not moved it): move what you want to keep into it, and delete the other.'
        );
      // "Make source docs Incremental" is on but Incremental Everything is not running. By default each
      // doc is enrolled once, on an event (its first sync, its move into the Archive), and applying
      // records that event whether or not anything was enrolled, so these are not offered again; under
      // the original rule a doc is enrolled later only when it next gains a highlight. "Up to": without
      // IE running, a doc already in its queue can't be told apart (review finding 8, 2026-11-25).
      if (p.incMissed !== undefined)
        warnings.push(
          p.incMissed > 0
            ? `Incremental Everything isn't running, so up to ${p.incMissed} document(s) that should be made Incremental now ` +
                (ctx.incWanted === 'readerWhenArchived'
                  ? "won't be — and once you apply, they won't be offered again."
                  : "won't be, until they next gain a highlight.") +
                ' To enrol them, enable Incremental Everything, then press Refresh before applying.'
            : "Incremental Everything isn't running, so nothing will be made Incremental."
        );
      if (p.papersHeldBack.titles.length) {
        const { titles, tags: carried } = p.papersHeldBack;
        warnings.push(
          `${titles.length} Zotero paper(s) have highlights that your tag filter leaves out ` +
            `(${titles.slice(0, 3).map((t) => `“${t}”`).join(', ')}${titles.length > 3 ? ', …' : ''}). To copy them to the papers' pages, ` +
            (carried.length
              ? `add ${carried.slice(0, 3).map((t) => `“${t}”`).join(' or ')} to the tag filter in the plugin settings`
              : 'give the papers one of the filter’s tags in Readwise') +
            ', then press Refresh.'
        );
      }
      if (p.papersError)
        warnings.push(`Zotero papers are left out of this preview; press Refresh to try again. The reason: ${p.papersError}`);
      if (p.paperLeftovers)
        warnings.push(
          `An interrupted sync left ${p.paperLeftovers} unfinished piece(s) in “${PAPER.staging}”, under ${HIERARCHY.root}. ` +
            "You can delete that bullet: whatever is not on a paper's page yet is offered again below."
        );
      if (warnings.length) setWarning(warnings.join(' '));

      // Default selection: everything actionable is ticked, but for sources whose document the user has deleted.
      const sel = new Set<string>();
      for (const e of p.toCreateSources) if (!e.hadDocument) sel.add(e.id);
      for (const e of p.toUpdateSources) for (const c of e.changes) sel.add(`${e.id}:${c.field}`);
      for (const e of p.toAddHighlights) for (const h of e.highlights) sel.add(`${e.id}:${h.id}`);
      for (const e of p.toAddSupplements) for (const h of e.highlights) sel.add(`${e.id}:${h.id}`);
      for (const m of p.toMergeSupplementDocs) sel.add(m.id);
      for (const d of p.toFoldLookupDuplicates) sel.add(d.id);
      for (const e of p.toMakeIncremental) sel.add(e.id);
      for (const e of p.toAddPapers) for (const part of paperParts(e)) sel.add(part.id);
      setSelected(sel);

      const hlToAdd = p.toAddHighlights.reduce((n, g) => n + g.highlights.length, 0);
      const supToAdd = p.toAddSupplements.reduce((n, g) => n + g.highlights.length, 0);
      const toCreate = p.toCreateSources.filter((e) => !e.hadDocument).length;
      const deleted = p.toCreateSources.length - toCreate;
      const actionable =
        toCreate +
        p.toUpdateSources.length +
        hlToAdd +
        supToAdd +
        p.toMergeSupplementDocs.length +
        p.toFoldLookupDuplicates.length +
        p.toMakeIncremental.length +
        p.toAddPapers.length;
      const waiting =
        (p.papersWaiting.length
          ? ` ${p.papersWaiting.length} paper${p.papersWaiting.length === 1 ? ' is' : 's are'} waiting for a page in ${papersPage}.`
          : '') +
        (deleted ? ` ${deleted} source${deleted === 1 ? '' : 's'} whose document you deleted or moved: listed, not ticked.` : '');
      // The empty-plan message keys off WHY it's empty: nothing fetched / nothing matched the tag filter
      // within the included categories (naming both filters, since `matchingHighlights` only counts
      // category-included sources) / everything already copied — not just the raw fetch count.
      const excluded = p.excludedByCategory
        ? ` (${p.excludedByCategory} source${p.excludedByCategory === 1 ? ' was' : 's were'} skipped by your "Include …" category settings)`
        : '';
      setStatus(
        actionable > 0
          ? `Found ${p.fetchedSources} sources (${p.matchingHighlights} matching highlights) — ` +
              `${toCreate} to create, ${p.toUpdateSources.length} source update(s), ${hlToAdd} highlight(s)` +
              `${supToAdd ? ` and ${supToAdd} supplement(s)` : ''} to add` +
              `${p.toMergeSupplementDocs.length ? `, ${p.toMergeSupplementDocs.length} supplement document(s) to fold in` : ''}` +
              `${p.toFoldLookupDuplicates.length ? `, ${p.toFoldLookupDuplicates.length} duplicate entr${p.toFoldLookupDuplicates.length === 1 ? 'y' : 'ies'} to fold` : ''}` +
              `${p.toAddPapers.length ? `, ${p.toAddPapers.length} paper page(s) to add to` : ''}` +
              `${p.toMakeIncremental.length ? `, ${p.toMakeIncremental.length} to make Incremental` : ''}.${waiting}`
          : p.fetchedSources === 0
            ? 'Readwise returned no sources for this account.'
            : p.matchingHighlights === 0
              ? tagList.length
                ? `No highlight in the included categories carries the tag${tagList.length > 1 ? 's' : ''} ${tagList.join(', ')}${excluded} — try another tag, clear the filter to copy everything, or check the category settings.`
                : `Readwise returned ${p.fetchedSources} sources, but none has highlights in the included categories${excluded}.`
              : p.papersError
                ? 'Nothing to apply now, but the Zotero papers could not be checked.'
                : waiting
                  ? `Nothing to apply now.${waiting}`
                  : 'Everything is already in sync.'
      );
    } catch (err) {
      if (isAbortError(err) || ac.signal.aborted) {
        log.log('fetch', 'Cancelled (popup closed).');
        return;
      }
      log.log('error', errText(err));
      if (!isToastedError(err)) say(plugin, `Readwise sync failed: ${errText(err)}`);
      setStatus(`Failed: ${errText(err)}`);
    } finally {
      if (mountedRef.current && abortRef.current === ac) {
        setHasLog(true);
        setProgress(null);
        setBusy(false);
      }
    }
  };

  // ── Apply ────────────────────────────────────────────────────────────────
  const handleApply = async () => {
    const p = plan;
    const ctx = ctxRef.current;
    if (!p || !ctx) return;
    const log = logRef.current ?? new SyncLog();

    const selection: ApplySelection = {
      toCreateSources: p.toCreateSources.filter((e) => selected.has(e.id)),
      toUpdateSources: p.toUpdateSources
        .map((entry) => ({
          entry,
          fields: new Set<UpdatableField>(entry.changes.filter((c) => selected.has(`${entry.id}:${c.field}`)).map((c) => c.field)),
        }))
        .filter((x) => x.fields.size > 0),
      toAddHighlights: p.toAddHighlights
        .map((entry) => ({
          entry,
          highlightIds: new Set<number>(entry.highlights.filter((h) => selected.has(`${entry.id}:${h.id}`)).map((h) => h.id)),
        }))
        .filter((x) => x.highlightIds.size > 0),
      toAddSupplements: p.toAddSupplements
        .map((entry) => ({
          entry,
          highlightIds: new Set<number>(entry.highlights.filter((h) => selected.has(`${entry.id}:${h.id}`)).map((h) => h.id)),
        }))
        .filter((x) => x.highlightIds.size > 0),
      toMergeSupplementDocs: p.toMergeSupplementDocs.filter((m) => selected.has(m.id)),
      toFoldLookupDuplicates: p.toFoldLookupDuplicates.filter((d) => selected.has(d.id)),
      toMakeIncremental: p.toMakeIncremental.filter((e) => selected.has(e.id)),
      toAddPapers: p.toAddPapers
        .filter((entry) => paperParts(entry).some((part) => selected.has(part.id)))
        .map((entry) => ({
          entry,
          highlightIds: new Set<number>(entry.highlights.filter((h) => selected.has(`${entry.id}:${h.id}`)).map((h) => h.id)),
          summary: selected.has(`${entry.id}:summary`),
          noteBookIds: new Set<number>(
            entry.notes.filter((n) => selected.has(`${entry.id}:note:${n.bookId}`)).map((n) => n.bookId)
          ),
        })),
    };

    const total =
      selection.toCreateSources.length +
      selection.toUpdateSources.length +
      selection.toAddHighlights.length +
      selection.toAddSupplements.length +
      selection.toMergeSupplementDocs.length +
      selection.toFoldLookupDuplicates.length +
      selection.toMakeIncremental.length +
      selection.toAddPapers.length;
    if (total === 0) {
      say(plugin, 'Nothing selected to apply.');
      return;
    }

    setBusy(true);
    setSyncApplying(true);
    setDone(new Set()); // a re-run after a thrown apply starts from a clean slate
    setFailed(new Set());
    setReasons(new Map());
    setProgress({ completed: 0, total });
    setStatus('Applying…');
    try {
      const result = await applySyncPlan(
        plugin,
        selection,
        ctx,
        {
          onItemDone: (id, ok, why) => {
            setProgress((pr) => (pr ? { completed: pr.completed + 1, total: pr.total } : pr));
            (ok ? setDone : setFailed)((prev) => new Set(prev).add(id));
            if (why) setReasons((prev) => new Map(prev).set(id, why));
          },
        },
        log
      );
      setApplied(true);
      // `problems` is for FAILURES only — anything listed there ends with "retry them".
      const problems: string[] = [];
      if (result.highlightsFailed) problems.push(`${result.highlightsFailed} highlight(s) failed`);
      if (result.failed) problems.push(`${result.failed} item(s) failed`);
      const msg =
        `Readwise sync applied — ${result.created} source(s) created, ${result.updated} updated, ` +
        `${result.highlightsAdded} highlight(s)` +
        (result.supplementsAdded ? ` and ${result.supplementsAdded} supplement(s)` : '') +
        ' added' +
        (result.paperPages ? `, ${result.addedToPapers} item(s) added to ${result.paperPages} paper page(s)` : '') +
        (result.mergedDocs ? `, ${result.mergedDocs} supplement document(s) folded in` : '') +
        (result.foldedLookups ? `, ${result.foldedLookups} duplicate lookup rem(s) folded` : '') +
        (result.madeIncremental ? `, ${result.madeIncremental} made Incremental` : '') +
        (problems.length ? `; ${problems.join(', ')}: see the rows below. Click Refresh to re-check and retry them.` : '.') +
        // A ride-along enrolment that failed leaves its row ✅, so it is said here (review finding 6).
        (result.enrolFailed
          ? ` ${result.enrolFailed} document(s) couldn't be made Incremental — ` +
            (ctx.incMode === 'readerWhenArchived'
              ? 'Refresh offers them again.'
              : 'each is enrolled when it next gains a highlight, a Zotero paper after Refresh.')
          : '') +
        // Incremental Everything takes in a doc another plugin enrolled only when it next starts or on its own
        // command (Remzot's live test, 2026-11-30), so say how to see them in its queue now.
        (result.madeIncremental ? ` Run Incremental Everything's "Refresh IncRem Cache" (or reload it) to see the new ones in its queue now.` : '');
      setStatus(msg);
      say(plugin, msg);
    } catch (err) {
      const m = errText(err);
      log.log('error', m);
      setStatus(`Apply failed: ${m}`);
      say(plugin, `Readwise sync failed: ${m}`);
    } finally {
      setHasLog(true);
      setSyncApplying(false);
      setBusy(false);
    }
  };

  // ── Render helpers ──────────────────────────────────────────────────────────
  const mark = (id: string): ReactNode => (
    <>
      {done.has(id) ? ' ✅' : failed.has(id) ? ' ❌' : ''}
      {reasons.has(id) && <span style={{ color: AMBER, fontWeight: 400, fontSize: 12 }}> {clip(reasons.get(id), 200)}</span>}
    </>
  );

  /** A source to make a document for. */
  const createRow = (e: SourceCreateEntry, indent: number) => (
    <div key={e.id} style={{ ...rowStyle, paddingLeft: indent }}>
      <Check checked={selected.has(e.id)} disabled={busy || applied} onChange={() => toggle(e.id)} />
      <span>
        {e.name}
        <span style={{ color: GREY }}>
          {' '}· {e.eligible.length} highlight{e.eligible.length === 1 ? '' : 's'}
          {e.supplements.length ? ` · ${e.supplements.length} supplement${e.supplements.length === 1 ? '' : 's'}` : ''}
          {e.isSupplementDoc && !e.hadDocument ? ' · no source document yet — held here until one appears' : ''}
          {e.eligible.length + e.supplements.length === 0 ? NEEDED_HINT : ''}
          {e.makeIncremental ? INC_HINT : ''}
        </span>
        {mark(e.id)}
      </span>
    </div>
  );

  /** Open/close + select-all props for a selectable `Section`, derived from the current state. */
  const sectionProps = (key: string, leafIds: string[]) => {
    const allOn = leafIds.length > 0 && leafIds.every((id) => selected.has(id));
    return {
      isOpen: !collapsed.has(key),
      onToggle: () => toggleCollapse(key),
      select: {
        allOn,
        someOn: leafIds.some((id) => selected.has(id)),
        disabled: busy || applied,
        onToggleAll: () => setMany(leafIds, !allOn),
      },
    };
  };

  const toCreate = plan ? plan.toCreateSources.filter((e) => !e.hadDocument) : [];
  const createLeafIds = toCreate.map((e) => e.id);
  /** Sources whose document the user has deleted or moved: a section of their own, so that no "select all" of the new ones ticks them. */
  const hadDocument = plan ? plan.toCreateSources.filter((e) => e.hadDocument) : [];
  // Group the "Will create" rows one level by category (sorted by category name); each category
  // becomes a collapsible sub-group with its own select-all + count.
  const createGroups: [string, SourceCreateEntry[]][] = [];
  if (plan) {
    const byCat = new Map<string, SourceCreateEntry[]>();
    for (const e of toCreate) {
      const k = e.categoryLabel || 'Uncategorized';
      const arr = byCat.get(k);
      if (arr) arr.push(e);
      else byCat.set(k, [e]);
    }
    createGroups.push(...Array.from(byCat).sort((a, b) => a[0].localeCompare(b[0])));
  }
  const updateLeafIds = plan ? plan.toUpdateSources.flatMap((e) => e.changes.map((c) => `${e.id}:${c.field}`)) : [];
  const addLeafIds = plan ? plan.toAddHighlights.flatMap((e) => e.highlights.map((h) => `${e.id}:${h.id}`)) : [];
  const supLeafIds = plan ? plan.toAddSupplements.flatMap((e) => e.highlights.map((h) => `${e.id}:${h.id}`)) : [];
  const mergeLeafIds = plan ? plan.toMergeSupplementDocs.map((m) => m.id) : [];
  const dupLeafIds = plan ? plan.toFoldLookupDuplicates.map((d) => d.id) : [];
  const incLeafIds = plan ? plan.toMakeIncremental.map((e) => e.id) : [];
  const paperLeafIds = plan ? plan.toAddPapers.flatMap((e) => paperParts(e).map((part) => part.id)) : [];

  const pct = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0;
  // While an apply is in flight, hide the (potentially 1000+ row) results list AND the Log box.
  // Re-rendering that whole tree on every applied item — on top of the apply's own thousands of SDK
  // calls — can exhaust the plugin-widget iframe's renderer memory, and the browser kills the frame (the
  // grey "sad tab" crash on big syncs). During apply we render only a compact progress panel; the full
  // list returns with ✅/❌ once `applied` flips true. Keyed on the sync apply ALONE, not on `busy`,
  // which the preview's fetch sets too.
  const applying = syncApplying;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--rn-clr-background-primary, #fff)',
        color: 'var(--rn-clr-content-primary, #111)',
        fontSize: 14,
      }}
    >
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderBottom: LINE }}>
        <span style={{ fontWeight: 700, fontSize: 16 }}>Readwise Sync</span>
        <div style={{ flex: 1 }} />
        <button
          onClick={handlePreview}
          disabled={busy}
          style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #d1d5db', cursor: busy ? 'default' : 'pointer' }}
        >
          {previewStartedRef.current ? 'Refresh' : 'Get from Readwise'}
        </button>
        <button
          onClick={handleApply}
          disabled={busy || applied || !plan}
          style={{
            padding: '6px 14px',
            borderRadius: 6,
            border: 'none',
            background: busy || applied || !plan ? '#9ca3af' : '#2563eb',
            color: '#fff',
            cursor: busy || applied || !plan ? 'default' : 'pointer',
          }}
        >
          Apply changes
        </button>
        <button
          onClick={() => plugin.widget.closePopup()}
          disabled={syncApplying}
          title={
            syncApplying
              ? 'Wait — closing now would leave the knowledge base half-written'
              : 'Close'
          }
          style={{
            padding: '4px 10px',
            borderRadius: 6,
            border: '1px solid #d1d5db',
            cursor: syncApplying ? 'default' : 'pointer',
            opacity: syncApplying ? 0.5 : 1,
          }}
        >
          ✕
        </button>
      </div>

      {/* Status + progress */}
      <div style={{ padding: '10px 16px' }}>
        <div style={{ marginBottom: progress ? 6 : 0 }}>{status}</div>
        {progress && (
          <div>
            <div style={{ height: 8, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${pct}%`, background: '#2563eb' }} />
            </div>
            <div style={{ fontSize: 12, color: GREY, marginTop: 2 }}>
              {progress.completed}/{progress.total}
            </div>
          </div>
        )}

        {warning && <div style={{ marginTop: 6, fontSize: 12, color: AMBER }}>⚠ {warning}</div>}

        {/* Tag filter: which tags are being matched, or that everything will be copied. */}
        <div style={{ marginTop: 6, fontSize: 12, color: GREY }}>
          {tags.length ? (
            <>
              Matching tags:{' '}
              <span style={{ color: 'inherit', fontWeight: 600 }}>{tags.join(', ')}</span> — plus every
              highlight from a source that carries one of these tags.
            </>
          ) : (
            <>
              No tag filter set —{' '}
              <span style={{ color: 'inherit', fontWeight: 600 }}>copying every highlight</span>. Set a tag
              filter in the plugin settings to narrow it.
            </>
          )}
          {plan?.excludedByCategory
            ? ` Your “Include …” settings leave out ${plan.excludedByCategory} source${plan.excludedByCategory === 1 ? '' : 's'}.`
            : ''}
        </div>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflow: 'auto', padding: '0 16px 16px 16px' }}>
        {plan && applying && (
          <div style={{ padding: '12px 4px', color: 'inherit' }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Applying changes…</div>
            <div style={{ fontSize: 13, color: GREY }}>
              {done.size} done{failed.size ? ` · ${failed.size} failed` : ''}. The detailed list is hidden while
              applying to keep the popup light (a big sync can otherwise exhaust the popup’s memory and the
              browser closes it) — it reappears with ✅/❌ when finished.
            </div>
          </div>
        )}
        {plan && !applying && (
          <>
            <Section title="Will create (sources)" count={createLeafIds.length} {...sectionProps('create', createLeafIds)}>
              {createGroups.map(([cat, entries]) => (
                // Indent each category group under "Will create"; rows (paddingLeft 44) sit a full step
                // DEEPER than the category header (its checkbox is ~22px in), so they read as nested
                // under the category, not level with it.
                <div key={cat} style={{ marginLeft: 16 }}>
                  <Section
                    title={cat}
                    count={entries.length}
                    {...sectionProps(`create:${cat}`, entries.map((e) => e.id))}
                  >
                    {entries.map((e) => createRow(e, 44))}
                  </Section>
                </div>
              ))}
            </Section>

            <Section title="Will update source" count={plan.toUpdateSources.length} {...sectionProps('update', updateLeafIds)}>
              {plan.toUpdateSources.map((e) => (
                <div key={e.id} style={{ marginBottom: 6 }}>
                  <div style={{ fontWeight: 600 }}>
                    {e.name}
                    {mark(e.id)}
                  </div>
                  {e.changes.map((c) => (
                    <div key={`${e.id}:${c.field}`} style={{ ...rowStyle, paddingLeft: 16 }}>
                      <Check checked={selected.has(`${e.id}:${c.field}`)} disabled={busy || applied} onChange={() => toggle(`${e.id}:${c.field}`)} />
                      <span>
                        <b>{c.field}</b>: <span style={{ color: GREY }}>{c.fromDisplay}</span> → {c.toDisplay}
                      </span>
                    </div>
                  ))}
                </div>
              ))}
            </Section>

            <Section title="Will add highlights" count={plan.toAddHighlights.length} {...sectionProps('add', addLeafIds)}>
              {plan.toAddHighlights.map((e) => (
                <div key={e.id} style={{ marginBottom: 6 }}>
                  <div style={{ fontWeight: 600 }}>
                    {e.name}{' '}
                    <span style={{ color: GREY }}>
                      (+{e.highlights.length}){e.makeIncremental ? INC_HINT : ''}
                    </span>
                    {mark(e.id)}
                  </div>
                  {e.highlights.map((h) => (
                    <div key={`${e.id}:${h.id}`} style={{ ...rowStyle, paddingLeft: 16 }}>
                      <Check checked={selected.has(`${e.id}:${h.id}`)} disabled={busy || applied} onChange={() => toggle(`${e.id}:${h.id}`)} />
                      <span>{clip(h.text)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </Section>

            <Section title="Will add supplements" count={plan.toAddSupplements.length} {...sectionProps('sup', supLeafIds)}>
              {plan.toAddSupplements.map((e) => (
                <div key={e.id} style={{ marginBottom: 6 }}>
                  <div style={{ fontWeight: 600 }}>
                    {e.name}{' '}
                    <span style={{ color: GREY }}>
                      (+{e.highlights.length} under “Supplements”){e.makeIncremental ? INC_HINT : ''}
                    </span>
                    {mark(e.id)}
                  </div>
                  {e.highlights.map((h) => (
                    <div key={`${e.id}:${h.id}`} style={{ ...rowStyle, paddingLeft: 16 }}>
                      <Check checked={selected.has(`${e.id}:${h.id}`)} disabled={busy || applied} onChange={() => toggle(`${e.id}:${h.id}`)} />
                      <span>{clip(h.text)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </Section>

            <Section title="Will add to Zotero papers" count={plan.toAddPapers.length} {...sectionProps('papers', paperLeafIds)}>
              <div style={{ paddingLeft: 16, marginBottom: 6, fontSize: 12, color: GREY }}>
                Under the “{PAPER.heading}” heading on each paper's own page in {papersPage}. Nothing else on the page is changed.
              </div>
              {plan.toAddPapers.map((e) => (
                <div key={e.id} style={{ marginBottom: 6 }}>
                  <div style={{ fontWeight: 600 }}>
                    {e.name}{' '}
                    <span style={{ color: GREY, fontWeight: 400 }}>
                      · {clip(e.title)} (+{paperParts(e).length})
                      {e.place ? ` · its heading is in “${clip(e.place)}” now` : ''}
                      {e.makeIncremental ? `${INC_HINT} (the heading)` : ''}
                    </span>
                    {mark(e.id)}
                  </div>
                  {paperParts(e).map((part) => (
                    <div key={part.id} style={{ ...rowStyle, paddingLeft: 16 }}>
                      <Check checked={selected.has(part.id)} disabled={busy || applied} onChange={() => toggle(part.id)} />
                      <span>{clip(part.text)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </Section>

            <Section
              title="Zotero papers waiting for their page"
              count={plan.papersWaiting.length}
              isOpen={!collapsed.has('waiting')}
              onToggle={() => toggleCollapse('waiting')}
            >
              <div style={{ paddingLeft: 16, fontSize: 12, color: GREY }}>
                {plan.paperItemsMissing
                  ? `RemNote found no ${papersPage}, where Remzot makes these pages. If it is there, press Refresh; if not, sync Remzot first.`
                  : `No page with exactly this name directly under ${papersPage}. Remzot makes these pages: sync it, then press Refresh here.`}
              </div>
              {plan.papersWaiting.map((w, i) => (
                <div key={`${w.citekey}:${i}`} style={{ ...rowStyle, paddingLeft: 16 }}>
                  <span>
                    {w.citekey}
                    <span style={{ color: GREY }}>
                      {' '}· {clip(w.title)} · {w.highlights} highlight{w.highlights === 1 ? '' : 's'}
                    </span>
                  </span>
                </div>
              ))}
            </Section>

            <Section
              title="Will make Incremental"
              count={plan.toMakeIncremental.length}
              {...sectionProps('inc', incLeafIds)}
            >
              <div style={{ paddingLeft: 16, fontSize: 12, color: GREY }}>
                Enrolled in Incremental Everything, due today, and offered only once. Its new Location is written along
                with it. Untick one to leave it out: it won't be offered again as long as its Location update, under Will
                update source, stays ticked.
                {plan.toMakeIncremental.some((e) => e.reason === 'paper') &&
                  ' A Zotero paper has no Location, so one you untick is offered again next time.'}
              </div>
              {plan.toMakeIncremental.map((e) => (
                <div key={e.id} style={{ ...rowStyle, paddingLeft: 16 }}>
                  <Check checked={selected.has(e.id)} disabled={busy || applied} onChange={() => toggle(e.id)} />
                  <span>
                    {e.name}
                    <span style={{ color: GREY }}> · {INC_REASON[e.reason]}</span>
                    {mark(e.id)}
                  </span>
                </div>
              ))}
            </Section>

            <Section
              title="Will merge supplement documents into their source"
              count={plan.toMergeSupplementDocs.length}
              {...sectionProps('merge', mergeLeafIds)}
            >
              {plan.toMergeSupplementDocs.map((m) => (
                <div key={m.id} style={{ ...rowStyle, paddingLeft: 16 }}>
                  <Check checked={selected.has(m.id)} disabled={busy || applied} onChange={() => toggle(m.id)} />
                  <span>
                    {m.supplementName} <span style={{ color: GREY }}>→ {m.targetName}</span>
                    <span style={{ color: GREY }}>
                      {' '}· its bullets move under “Supplements”
                      {m.ledgerCount
                        ? ` (${m.ledgerCount} highlight${m.ledgerCount === 1 ? '' : 's'} recorded)`
                        : ''}
                      , then the document is deleted once empty
                    </span>
                    {mark(m.id)}
                  </span>
                </div>
              ))}
            </Section>

            <Section
              title="Will fold duplicate Author / Category / Location / Date rems"
              count={plan.toFoldLookupDuplicates.length}
              {...sectionProps('dup', dupLeafIds)}
            >
              {plan.toFoldLookupDuplicates.map((d) => (
                <div key={d.id} style={{ ...rowStyle, paddingLeft: 16 }}>
                  <Check checked={selected.has(d.id)} disabled={busy || applied} onChange={() => toggle(d.id)} />
                  <span>
                    <b>{d.name}</b> <span style={{ color: GREY }}>in {d.docName}</span>
                    <span style={{ color: GREY }}>
                      {' '}· a duplicate copy is merged into the other one
                      {d.childCount ? `, moving ${d.childCount} child rem${d.childCount === 1 ? '' : 's'}` : ''}
                      {d.referenceCount
                        ? ` and re-pointing ${d.referenceCount} reference${d.referenceCount === 1 ? '' : 's'}`
                        : ''}
                      , then the duplicate is deleted
                    </span>
                    {mark(d.id)}
                  </span>
                </div>
              ))}
            </Section>

            <Section
              title="Not ticked: you deleted or moved their documents"
              count={hadDocument.length}
              {...sectionProps('hadDocument', hadDocument.map((e) => e.id))}
            >
              {hadDocument.map((e) => createRow(e, 16))}
            </Section>

            <Section
              title="Already in sync"
              count={plan.alreadyInSync.length}
              isOpen={!collapsed.has('already')}
              onToggle={() => toggleCollapse('already')}
            >
              {plan.alreadyInSync.map((e) => (
                <div key={e.id} style={{ ...rowStyle, color: GREY }}>
                  <span style={{ width: 22 }} />
                  <span>{e.name}</span>
                </div>
              ))}
            </Section>
          </>
        )}

        {/* The Log box is also hidden while applying: its text is re-joined from every line on each
            render, which would otherwise happen once per applied item. */}
        {hasLog && !applying && (
          <div style={sectionStyle}>
            <div style={headerStyle} onClick={() => toggleCollapse('log')}>
              <span style={{ width: 14 }}>{collapsed.has('log') ? '▸' : '▾'}</span>
              <span>Log</span>
              <div style={{ flex: 1 }} />
              <button
                onClick={async (ev) => {
                  ev.stopPropagation();
                  const ok = await copyToClipboard(logRef.current?.toText() ?? '');
                  say(plugin, ok ? 'Log copied to clipboard.' : 'Could not copy the log.');
                }}
                style={{ padding: '2px 8px', borderRadius: 6, border: '1px solid #d1d5db', cursor: 'pointer' }}
              >
                Copy
              </button>
            </div>
            {!collapsed.has('log') && (
              <pre
                style={{
                  margin: 0,
                  padding: '8px 12px',
                  maxHeight: 240,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  fontSize: 12,
                  background: 'var(--rn-clr-background-secondary, #f9fafb)',
                }}
              >
                {logRef.current?.toText() ?? ''}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

renderWidget(ReadwiseSync);
