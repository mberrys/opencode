# @opencode/research-library

The research harness's library: it acquires works into the research record and reads them back by address. The
`library_*` tools in [`@opencode/research`](../research/README.md) call it. User guide:
[docs/research.md](../../docs/research.md).

## Adding a work (`Add`)

`library_add` takes a DOI, a URL or a file. `library_add_many` takes several DOIs or URLs and fetches them 6 at a time;
works on one site still wait their turn, and one failing does not stop the rest. Each add commits, with its receipt, a
source, a copy of the bytes, and the text extracted from them, as far as each could be had. Identical bytes resolve to
the source that already holds them.

| Result          | Meaning                                                                         |
| --------------- | ------------------------------------------------------------------------------- |
| `added`         | Full-text copy and its text.                                                    |
| `abstract-only` | Only the abstract could be had.                                                 |
| `metadata-only` | No copy could be had; the citation is kept.                                     |
| `no-text`       | The copy is stored but has no text layer (a scanned PDF; OCR is not built yet). |
| `existing`      | These bytes were already in the library.                                        |

A work held only as an abstract or without text is fetched again on a later add, since a fuller copy may now exist.

### Citation metadata (`Metadata`)

DOIs resolve through Crossref, and DataCite for the DOIs it registers (arXiv's among them). A web page's own citation
tags (Highwire `citation_*`, Open Graph, `<title>`) are read too. Fields are stored as CSL-JSON with where each came from.

### Checking a given DOI (`Match`)

A DOI given with a file or a URL is looked up (Crossref, then DataCite) and its citation is matched, field by field and
without a model, against the copy it came with (#55). A real DOI for another work passes a link check; it does not
pass this. The copy's own citation tags are compared first; failing those, the opening of its text (a PDF's first two
pages, otherwise its first 8,000 characters, stopping at a reference list, which names other works).

| Field  | Against the copy's tags                                     | Against its text                                      |
| ------ | ----------------------------------------------------------- | ----------------------------------------------------- |
| title  | the same words (75% each way; a page `<title>` 50% its way) | the title as a phrase, in order (three or more words) |
| author | half the shorter list share a family name                   | a family name found; none found proves nothing        |
| year   | within one year                                             | the year found; not found proves nothing              |
| venue  | the same, or one abbreviates the other                      | its words found; not found proves nothing             |
| DOI    | the copy's own `citation_doi`                               | the DOI printed in the text                           |

Names are compared without accents, case or hyphens, particles aside ("van der Berg" is "Berg"), and a name written in
the other order matches only when both of its words do.

| Verdict     | When                                                        | The DOI is the source's | Its citation is cited |
| ----------- | ----------------------------------------------------------- | ----------------------- | --------------------- |
| `match`     | The title or the DOI was found and nothing disagrees        | `doi`                   | yes                   |
| `differs`   | Only the year or venue disagrees (a preprint, perhaps)      | `doi`                   | yes                   |
| `mismatch`  | The title or authors name another work, or another DOI      | `doi-unverified`        | no                    |
| `unknown`   | Neither registry knows the DOI                              | `doi-unverified`        | no                    |
| `unchecked` | Nothing could be compared, or a registry could not be asked | `doi-unverified`        | yes                   |

Every verdict is a program artifact (`library.doi-match@1`, output `library-doi-match@1`) over the source, its copy and
its text, holding the DOI's citation fields, each field's result and the thresholds used, so it can be checked again
from the record alone. `library_add` returns it as `doi`, and anything but `match` says the source needs review, as do
`library_outline` and `library_read` for a source with a `doi-unverified` identifier. Adding the same bytes again with
a DOI checks it again: a DOI confirmed then becomes the source's `doi`, in a new revision of the source that drops the
unconfirmed ones, and a source holding a `doi` is never given an unconfirmed one by a later call. For a DOI alone, the
DOI stays the source's: an open-access PDF whose opening names another title is turned away and the next one tried, and
a scan that cannot be checked is kept with an `unchecked` verdict.

Known limits: a translated title, a title in a script without spaces, and an erratum or "Correction to" record (which
repeats the title) are not told apart. A claim citing a flagged source does not carry a tier flag yet; that needs a
contract revision.

### Finding the full text (`resolve.ts`)

A URL may be a paper's landing page. The PDF is found from, in order: the page's citation tags (OJS, Highwire, Atypon,
Silverchair, most DSpace and EPrints repositories), its links, and the platform's own URL pattern or API. arXiv,
bioRxiv and medRxiv PDFs and DOIs are known from the URL alone. archive.org items use the metadata API, preferring the
OCRed "Text PDF" of a scan. For a DOI, OpenAlex's open-access locations are tried. At most 4 candidates are tried per
work.

A page that shows its content only after JavaScript runs is rendered in a headless Chromium (`render.ts`, via
playwright-core, using Playwright's Chromium or the system Chrome or Edge). Every request the page makes is checked
first. With no browser available, the page is stored as served.

### Being polite (`polite.ts`, `fetch.ts`)

The fetcher identifies itself as `opencode-research`, reads each site's robots.txt (trusted for an hour), and waits
between requests to one host: 1 second, or the site's `Crawl-delay` up to 60 seconds. A site asking for longer is not
fetched. A `Retry-After` on 429 or 503 is honoured once, up to 30 seconds. Redirects are followed one hop at a time (at
most 5), and bodies are capped at 50 MiB.

## Extracting text (`Extract`, `Pdf`, `Tree`)

- HTML is read by its tags: headings with their level, then paragraphs, list items, quotes and table cells.
- PDFs are read from their text layer with pdf.js. Each run of text keeps the page and box it was printed in, so a quote
  can show where it sits on the page. Running headers, footers and bare page numbers are dropped, and hyphenated line
  breaks are rejoined. A PDF without a text layer yields no text: OCR is not done.
- The extractor's version names pdf.js too, since another pdf.js can lay the same bytes out differently.
- The structure tree (`research-tree@1`) is built once per copy and extractor version and stored, so nothing later
  depends on re-running extraction.

Known limits: reading order follows the PDF's content stream, which is wrong for some two-column layouts and tables;
sentence splitting leaves abbreviations for later; and quote boxes are whole lines.

PDF extraction is measured against the C3 corpus in studio-berry/research-assistant
(`planning/checks/c3-pdf-extraction`). The pass limit is 2% damaged sentences; run 3 measured 0.45% on held-out files.

## Reading (`Find`, `Workspace`)

Every work gets a short address: the shortest prefix (at least four characters) of its id that no earlier work took,
so adding a work never changes an address already written down. A sentence's address looks like `ab12:1/p1/s2`.

| Call           | Tool              | What it does                                                                                      |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------------- |
| `Find.outline` | `library_outline` | A work's sections, with paragraph and sentence counts.                                            |
| `Find.read`    | `library_read`    | Read from an address onwards, every sentence with its address.                                    |
| `Find.grep`    | `library_grep`    | Sentences matching a regular expression across every text.                                        |
| `Find.search`  | `library_search`  | Paragraphs ranked by a lexical TF-IDF match, with no index, so a search replays by running again. |
| `Find.cites`   | `library_cites`   | A work's reference list as printed.                                                               |

`Find.warm` decodes every text in the background when a record opens, so the first search is as fast as later ones.
`bench/scale.ts` checks search and grep over 1,000 works and 10 million words.

## Computing (`Compute`)

Arithmetic over named numbers, each read from a quoted fragment: no clock, randomness, files or network, so a stored
script gives the same result on replay and running someone else's record is safe.
