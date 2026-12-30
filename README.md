<div align="center">

<img src="public/logo.png" alt="Remwise" width="120" height="120" />

# Remwise

**Sync your tagged Readwise highlights into Remnote — curated, one-way, add-only.**

</div>

Remwise is a [Remnote](https://www.remnote.com) plugin that imports your **Readwise** highlights into
Remnote. You tag the highlights you want in Readwise, and Remwise copies just those into a `Readwise/`
hierarchy — each book, article, tweet, or podcast becomes a source **document** carrying its metadata
as properties, with its highlights as bullets beneath it.

> [!IMPORTANT]
> **Add-only — your highlights stay yours.** Once a highlight is in Remnote, Remwise never edits or
> deletes it: you own it (make flashcards, add notes, rearrange it freely). It only ever *appends* new
> matching highlights and keeps each source's own metadata in step. Readwise-side highlight edits and
> deletes do **not** propagate, and nothing of yours in Remnote is ever removed. The only deletions are
> Remwise's own: housekeeping you can untick in the preview (an emptied supplement document once its
> highlights have moved into the book, or one of two Author / Category / Location / Date entries with the same
> name, never one that you gave a cloze, a back side, a tag or an alias, or use as a tag), and its own half-finished work when a write
> fails (a document it was still creating, or a highlight bullet it had only half written). It can delete only
> under `Readwise/`, never on a Zotero paper's page.

> [!WARNING]
> **Vibe-coded — experimental.** Remwise was built largely by prompting an AI assistant, with light
> human review. It's add-only (so it can't delete your highlights), but it's still young — **back up
> your Remnote knowledge base** before relying on it, and expect rough edges.

---

## What it does

### Highlight sync (Readwise → Remnote)
- **Each source → a document** under `Readwise/Sources` (added newest-first), tagged the **`Readwise
  Source`** powerup — one doc per book, article, tweet, or podcast. (Zotero papers are the exception, see
  below.)
- **Titled `Author - Title`**, so every author's works sit together when you sort by name, and the
  author is visible on a flashcard's source in the queue. Sources with no author keep just the title.
- **Supplemental highlights** (Readwise's curated popular highlights for a book) are *not* a separate
  document: they live under a **Supplements** heading inside the book's own document, matched by title
  and author (an author written another way round still counts, and so does the audiobook). New ones are added
  at the bottom of that section. If the book itself isn't in Remnote yet, they're kept in a `… - Supplement`
  document instead of being dropped, and folded into the book once it arrives. The **Tags** you gave that
  document go along, and references to it lead to the book. With another tag, an alias, a source or a back
  side of yours on it, or used as a tag, it stays, and its row shows ❌.
- **Tag-filtered import.** Set a comma-separated tag filter and Remwise copies only highlights carrying
  one of those tags — **or**, if a whole *source* carries the tag in Readwise, all of its highlights.
  Leave the filter empty to copy everything.
- **Highlights as bullets.** Each highlight is a plain bullet: the text (with its **Readwise color**
  applied as a Remnote highlight, if you turn that setting on), a trailing **📌 pin** linking back to
  the highlight on Readwise, and a **note child bullet** when the highlight has a note. A source's
  summary (as Reader has it, if the source is there) and document note are written into the body once,
  on creation.
- **Text that reads as it does in Readwise.** Bold, italics, code, equations, links and pictures come along, and
  signs that Remnote would turn into a flashcard or a reference to another Rem (`::`, `→`, `[[…]]`) stay plain
  signs.
- **What you delete stays deleted, and what you move stays yours.** A highlight that stands anywhere in its
  document, by its 📌, isn't copied again. If you delete a source's whole document, the preview lists that
  source, but unticked: tick it to start over. (Remwise remembers its documents since version 0.8.1. A source whose
  document you deleted before your first sync with that is still offered as new: let it be made once more, and
  delete it again.) If you move its highlights into another document first (two editions of a book, say), nothing is
  listed.
- **Rich source metadata** as properties — **Author**, **Category**, **Date**, **Location**, **Link**,
  **Readwise**, **Cover**. Author / Category / Date / Location are **references** into deduped lookup docs
  (`Readwise/Authors`, `/Categories`, `/Dates`, `/Locations`) so you can click through and see everything filed
  under each. Plus an empty **Tags** multi-select that's yours to fill.
- **Reader inbox/archive location** via the Readwise Reader API — each source shows where it lives in
  Reader (Inbox / Later / Shortlist / Archive / Feed), kept up to date even when a source only *moves*
  without gaining highlights.
- **Per-source metadata kept in sync.** If an author / category / location / link or the title changes
  in Readwise, the preview offers an opt-out *Will update source* row. It also offers to repair a
  property that broke inside Remnote (for example one showing "Loading"). It goes by Readwise: after you rename a
  document or an author in Remnote, every preview offers the name from Readwise again. Untick it to keep yours.
- **Smart, collision-proof titles.** Sources that share an author and title are disambiguated
  symmetrically (`Author - Title` → `Author - Title — Category` → `… — Category — [id]`), so they never
  clash.

### Highlights of Zotero papers (with Remzot)
Highlights you make in Readwise Reader on a paper from your Zotero library go to that paper's **own page**,
the one [Remzot](https://github.com/msf999/remzot) makes under `Zotero/Items`, and not to a document under
`Readwise/`. A document counts as a paper when its link contains `#citekey=` and the paper's citekey
(percent-encoded), e.g. `https://doi.org/10.1103/PhysRevLett.111.045502#citekey=richter2013`.
- **Under a heading of their own.** Remwise adds a **Readwise Highlights** heading at the end of the page
  (or uses the one that is there). Under it go the paper's summary and your note on the whole document, once
  each, and then the highlights, with your note on each as a child bullet. Each ends in a 📌 link to
  Readwise. The summary is the one the paper has in Reader, whoever wrote it, and it may come later than the
  highlights. A paper without highlights gets nothing, and nothing else on the page is changed.
- **The text comes as it is in Reader.** Equations written as `$…$` or `$$…$$` become Remnote LaTeX, with an
  equation's number beside it, and links stay links. Stars, underscores and brackets stay what they are.
- **The page must be there already**, named exactly like the citekey and directly under `Zotero/Items`.
  Until it is, the preview lists the paper as waiting, and every sync looks again. Remwise never makes the
  page itself. It goes by the citekey alone: should a paper's citekey change before its first highlights are
  copied, and another paper have the old one by then, they would go to that paper's page. So the preview shows
  the paper's title beside the name of the page; untick a row where they don't match.
- **It remembers what it copied**, on the heading: after the citekey changes, after a second upload of the
  same paper, and when you rename or move the heading. (On another paper's page it still keeps to its own paper,
  and that page's paper gets a heading of its own.) A bullet you delete stays deleted. If you delete the
  heading as well, the next sync offers those highlights again, except the ones whose 📌 link is still on the
  page.
- **It writes only where the preview said.** If the heading has been moved or deleted since, or, for a paper
  that has none yet, the page has been moved, renamed or deleted, that paper's row fails and nothing is written:
  press **Refresh**.
- **An interrupted sync leaves nothing half-written on the page.** If you close Remnote in the middle, the
  unfinished part stays under `Readwise/`, in a bullet named **Unfinished copy (safe to delete)**, and the
  next sync offers it again from the start.
- **Incremental Everything**, if you use it: once you have archived the paper in Reader, its **Readwise
  Highlights** heading is made Incremental, not the page; see the next section.
- Papers get no properties of Remwise's and no Author, Category, Location or Date entry. They do follow the tag
  filter and the *Include Articles* setting; when the filter leaves a paper out, the preview says so.
- A document that version 0.7.1 or older made for a paper stays in `Readwise/Sources`, without new highlights.

### Incremental Everything (optional)
When enabled, source documents are enrolled in the
[Incremental Everything](https://github.com/bjsi/incremental-everything) plugin, due today (they join its
queue when it next starts, or at once with its **Refresh IncRem Cache** command) — by default **once per
document**, when Remwise sees you have finished it:
- **Sources from Readwise Reader** are enrolled when you have **archived** them in Reader: at their
  first sync if they are archived already, otherwise at the first sync after you archive them. The
  preview lists those under *Will make Incremental*, ticked; untick one to leave it out, and it is not
  offered again as long as its Location update (under *Will update source*) stays ticked.
- **Every other source** — books from Kindle and other e-readers, tweets and podcasts saved outside
  Reader, manual imports — is enrolled at its first sync. Only Reader documents tell Readwise when they
  are done, so these have nothing to wait for.
- Each document is enrolled **once**: a document you take out of Incremental Everything is not put back
  (unless a sync sees it out of Reader's Archive and a later one sees it archived again), and a document
  synced while the option was off is enrolled only if a later sync sees it move into Reader's Archive.
  A document you **dismissed** in Incremental Everything is never enrolled again, and a *- Supplement*
  holding document is never enrolled at all.
- **A Zotero paper** has no document of its own: the **Readwise Highlights** heading on its page is enrolled, once,
  when the paper is archived in Reader (every copy of it that has highlights, if you uploaded it more than once),
  whatever the *…only once archived* setting says. It starts with the priority of the page, if the page is
  Incremental itself. The preview says so on the paper's row, or lists the heading under *Will make Incremental*
  when it is there already; one you untick there is offered again at the next sync. A heading you take out of
  Incremental Everything is not put back.

Remwise remembers where each document was through its **Location** property, which it updates only once
an enrolment has worked — so a failed one is retried on the next sync. The preview marks every create
row that will enrol its document (*· will be made Incremental*). Turn **…Reader sources only once
archived** off for the original rule: every source is enrolled when it is created, and again whenever it
gains a new highlight. Requires that plugin installed and running; otherwise nothing is enrolled, the
sync still works, and the preview warns you before you apply.

### Preview-then-apply
The **Sync Readwise** popup never changes anything until you say so. **Get from Readwise** fetches your
library and shows the plan grouped into collapsible, selectable categories — *Will create (sources)*
(grouped by category), *Will update source*, *Will add highlights*, *Will add supplements*, *Will make
Incremental*, *Will add to Zotero papers*, *Will merge supplement documents into their source*, *Will fold
duplicate Author / Category / Location / Date rems*, *Not ticked: you deleted or moved their documents*, and the
read-only *Zotero papers waiting for their page* and *Already in sync* — each shown only when it has something in it, with per-row and select-all checkboxes, a live fetch progress bar, then per-item
✅/❌ and a completion toast. A collapsible **Log** box (with a copy button) shows the full diagnostic
log.

---

## How your library looks in Remnote

Remwise creates one top-level **`Readwise`** document and files everything beneath it, except the highlights
of Zotero papers:

```
Readwise/
├─ Sources/               — one document per source (added newest-first)
│  ├─ James Clear - Atomic Habits      ← tagged the "Readwise Source" powerup
│  │  ├─ … the book's own highlights …
│  │  └─ Supplements                    ← heading: Readwise's curated popular highlights
│  ├─ Jane Doe - Some Article — Books   ← disambiguated when a title+author pair collides
│  └─ …
├─ Categories/            — lookup docs the Category property references
│  ├─ Books
│  ├─ Articles
│  ├─ Tweets
│  ├─ Podcasts
│  └─ Supplementals       ← only for a `… - Supplement` document waiting for its book
├─ Authors/               — one rem per author
│  ├─ James Clear
│  └─ …
├─ Locations/             — the Reader location each source lives in
│  ├─ Inbox
│  ├─ Later
│  ├─ Shortlist
│  ├─ Archive
│  ├─ Feed
│  └─ Not in Reader       ← sources that aren't Reader documents
└─ Dates/                 — the day of each source's first highlight, as a tree
   └─ 2024
      └─ 05
         └─ 17
```

**Each source document** is tagged the **`Readwise Source`** powerup and carries its metadata as
properties at the top of the document:

| Property | Holds |
| --- | --- |
| **Author** | → reference into `Readwise/Authors` |
| **Category** | → reference into `Readwise/Categories` (Books / Articles / Tweets / Podcasts / Supplementals) |
| **Date** | the day of the source's FIRST highlight, as a path of three references into `Readwise/Dates` (‹2024›-‹05›-‹17›): click the year, month or day to see every source from it. For highlights without a time, such as Readwise's popular ones, it is the day Readwise got them. Set once |
| **Location** | → reference into `Readwise/Locations` — the Reader location (Inbox / Later / Shortlist / Archive / Feed), or _Not in Reader_. (Left blank if the Reader sweep couldn't finish that run — the popup warns you, and the next sync that reaches the document fills it in — and, with Incremental Everything enrolment on, until a new document's enrolment has worked.) |
| **Link** | the source's URL, as a clickable link |
| **Readwise** | a link to the source on Readwise, and for a Reader document one to Reader |
| **Cover** | the source's cover image |
| **Tags** | _yours to edit_ — an empty multi-select. Remwise only touches it to carry the tags of a `… - Supplement` document over to its book |

Beneath the properties sit the source's summary / document note (written once, on creation), then its
**highlights** (each a plain bullet: the highlighted text + a 📌 link back to Readwise + an optional
note child), and finally a **Supplements** heading holding Readwise's curated popular highlights for
that source, if it has any. Each source also carries hidden bookkeeping slots — Readwise Book ID, Base Title, Reader Doc
ID, the raw Link URL, the synced-highlight ledger, and Last Synced — that track sync identity; they
aren't shown.

Because **Author / Category / Location are references** into the shared lookup docs, those docs double
as automatic indexes — open *Authors → "James Clear"* and Remnote's references panel lists every source
by that author.

> [!TIP]
> The **Tags** property is yours to fill — it works best as a **Multi Select**. If it shows as plain
> text, click the property → **Property Type** → **Multi Select**. (Fresh installs already register it
> that way.)

---

## Setup — connecting your Readwise account

0. **Install** it from [remnote.com/plugins/remwise-mo](https://www.remnote.com/plugins/remwise-mo): it isn't listed
   in Remnote's plugin marketplace, so a search there doesn't find it.
1. Open **[readwise.io/access_token](https://readwise.io/access_token)** (signed in to Readwise) and
   copy your **access token**. A read-only token is fine — Remwise only ever *reads* from Readwise.
2. In Remnote, open the plugin's settings (**Settings → Plugin Settings**, the **Remwise** section) and
   paste it into **Readwise access token**. Optionally set **Tags to copy** — a comma-separated list of
   the tags you want imported.
3. **Type `/` anywhere** and run **Remwise: Sync Readwise** (or use the quick code `rw`) to open the
   popup → **Get from Readwise** to preview, then **Apply changes** for the rows you tick.

> Remwise **checks your token as soon as the popup opens**, telling you if it's missing or invalid.

> After an **update**, switch Remwise off and on in **Settings → Plugins** and reload Remnote: until then it can go on
> with the old version. The first lines of the **Log** in the popup say which one ran.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| **Readwise access token** | — | Your token from [readwise.io/access_token](https://readwise.io/access_token). A read-only token is fine. **Required.** |
| **Tags to copy (comma-separated)** | _(empty)_ | Copy highlights carrying one of these tags (case-insensitive); if a SOURCE itself carries the tag, ALL of its highlights are copied. Empty = copy every highlight. Tip: start with a single tag (e.g. `science`) to see how it looks. Zotero papers follow the filter too: add the tag they carry in Readwise. |
| **Apply highlight colors** | Off | On = each NEW highlight's Readwise color (yellow / blue / pink / orange / green / purple) is applied as a Remnote highlight color. Pink becomes red, because plugins can't set pink. Highlights already in Remnote are never edited, so they stay as they are. Off = no colors. |
| **Show each highlight's location** | Off | On = each NEW highlight ends with where it sits in its source: "p. 42" for a page, "loc. 1234" for a Kindle location, "12:34" for a podcast or video (sources that give no such place get nothing). Highlights already in Remnote are never edited, so they stay as they are. |
| **Include Books / Articles / Tweets / Podcasts / Supplementals** | On (each) | Five toggles — include each Readwise category when syncing. Turn all five off and nothing syncs (the popup tells you so). *Supplementals* adds curated popular highlights to the **Supplements** section of the matching source, not a document of its own. |
| **Make source docs Incremental** | Off | Enrol source documents into [Incremental Everything](https://github.com/bjsi/incremental-everything) (due today) — by default once per document, when it is first synced or (a Reader source you are still reading) when you archive it; see the next setting. A document you dismissed there is never enrolled again, and a *- Supplement* document never is. For a Zotero paper it is the **Readwise Highlights** heading on its page, once the paper is archived in Reader. Requires that plugin running (otherwise nothing is enrolled, and the preview warns you). Enrolled docs join its queue when Incremental Everything next starts — or at once when you run its **Refresh IncRem Cache** command (recent versions; with an older one, reload it). |
| **…Reader sources only once archived (done)** | On | On = each source is enrolled once: a Readwise Reader source when you have archived it there (at its first sync if it already is, else at the first sync after you archive it — listed under *Will make Incremental* in the preview); every other source, which has no "done" signal, at its first sync. A document taken out of Incremental Everything is not put back unless a sync sees it out of the Archive and you then archive it again, and a document synced while the option was off is enrolled only if a later sync sees it move into the Archive. Off = the original rule: every source when it is created, and again whenever it gains a new highlight. Zotero papers wait for the Archive either way. |

> [!NOTE]
> Every sync re-checks your **whole** Readwise library (the full export, plus a sweep of your Reader
> documents for their locations, throttled to Readwise's rate limit — a few minutes for a big Reader
> library). Already-synced items stay _Already in sync_, so you can apply a few rows at a time. A preview that
> has been open for a while is fine too: a row whose document has been deleted, or made elsewhere, since then
> fails, and **Refresh** puts it right. Apply in one Remnote window at a time, though: two at the same moment could
> make a document twice. Keep the folders' names and places (`Readwise` at the top level, `Sources` in it): when
> Remwise can't find them, it stops instead of importing everything again.
