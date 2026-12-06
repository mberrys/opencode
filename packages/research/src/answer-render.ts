export * as AnswerRender from "./answer-render.js"

/**
 * The answer as plain data, and its Markdown and HTML renderings. This file reads no record and imports nothing at run
 * time, so a web view (the desktop app's answer view, #89) can render a view it was sent with the same code the CLI
 * and the research plugin use. `Answer.read` builds a view from the record.
 */

const DENIED_HEADING = "Not done: nobody was present to approve these"

export type Tier = "unsupported" | "quoted" | "computed" | "adopted"

export interface View {
  /** The answer artifact's id. */
  readonly answer: string
  readonly run: string
  readonly question?: string
  /** The record position the tiers were derived at: the record's head when the view was built. */
  readonly asOfSeq: number
  readonly sentences: readonly Sentence[]
  /** Each claim the answer cites, once, numbered C1, C2, ... in the order the answer first cites it. */
  readonly claims: readonly Claim[]
  readonly references: readonly Reference[]
  /** Each recorded gap, newest per sub-question, with the sub-question's text. */
  readonly gaps: readonly { readonly subquestion: string; readonly missing: string; readonly close: string }[]
  readonly open: readonly { readonly detail: string; readonly close: string }[]
  readonly unfinished: readonly { readonly detail: string }[]
  /**
   * What an unattended run asked for and was denied, because nobody was present to approve it; absent from a view built
   * before denials were kept.
   */
  readonly denied?: readonly { readonly detail: string }[]
  /** The integrity check the answer passed before it was written (#63); absent for an answer written before it. */
  readonly integrity?: Integrity
}

/** The deterministic integrity checks, as the answer's verdict recorded them, with any finding the researcher accepted. */
export interface Integrity {
  /** The verdict artifact's id. */
  readonly verdict: string
  readonly checks: readonly {
    readonly check: string
    readonly status: "pass" | "accepted" | "fail"
    readonly findings: readonly {
      readonly sentence?: number
      readonly detail: string
      /** The researcher's reason, when they accepted the finding. */
      readonly accepted?: string
    }[]
  }[]
  /** What the answer discloses rather than refuses: thin evidence a gap names, or a spent budget; a corrected source. */
  readonly disclosed: readonly { readonly detail: string }[]
  /** The critic's judgments that a sub-question's evidence is enough. */
  readonly judged?: readonly { readonly detail: string }[]
  /** How many cited sources were never looked up for retractions when the answer was checked (#59). */
  readonly unchecked?: number
}

/**
 * A notice on a source a claim cites (#59): a retraction, an expression of concern, a notice that needs review, or a
 * correction. It is shown beside the claim and never changes its tier.
 */
export interface Notice {
  /** The reference number of the source. */
  readonly source: number
  /** `retracted`, `retracted-unconfirmed`, `concern`, `needs-review` or `corrected`. */
  readonly status: string
  readonly detail: string
  /** True when the record learned of it after the answer's integrity check, which did not see it. */
  readonly since?: boolean
}

const STANDING_LABELS: Record<string, string> = {
  retracted: "Retracted",
  "retracted-unconfirmed": "Flagged as retracted (OpenAlex only)",
  concern: "Expression of concern",
  "needs-review": "Notice needs review",
  corrected: "Corrected",
}

export const standingLabel = (status: string) => STANDING_LABELS[status] ?? status

function noticeText(notice: Notice) {
  return `Source [${notice.source}] is ${notice.detail}.${notice.since ? " The record learned of this after the answer was checked." : ""}`
}

const CHECK_NAMES: Record<string, string> = {
  "invented-number": "Every number is in a quote or a computation result",
  method: "The method is described as the record shows it",
  "thin-evidence": "The critic judged each sub-question's evidence enough",
  "source-standing": "No claim rests on a retracted source or one under an expression of concern",
  "unsupported-claim": "No sentence cites a claim its quotes do not support",
}

const checkName = (check: string) => CHECK_NAMES[check] ?? check

function uncheckedLine(integrity: Integrity) {
  const count = integrity.unchecked ?? 0
  if (count === 0) return []
  return [
    `${count} cited ${count === 1 ? "source was" : "sources were"} never looked up for retractions or corrections (library_standing looks them up).`,
  ]
}

function integrityLines(integrity: Integrity) {
  return integrity.checks.flatMap((item) => [
    `- ${checkName(item.check)}: **${item.status === "pass" ? "passed" : item.status === "accepted" ? "accepted by the researcher" : "failed"}**`,
    ...item.findings.map(
      (finding) =>
        `  - ${finding.sentence === undefined ? "" : `Sentence ${finding.sentence}: `}${finding.detail}.${finding.accepted === undefined ? "" : ` Accepted: ${finding.accepted}`}`,
    ),
  ])
}

export interface Sentence {
  readonly text: string
  /** The number of the claim it rests on (C1 is 1), or none: the sentence is unsupported. */
  readonly claim?: number
  readonly tier: Tier
  /** The reference numbers of the sources its claim quotes. */
  readonly sources: readonly number[]
  /** Numbers the sentence states that neither its claim nor the claim's quotes or computations state. */
  readonly unbacked: readonly string[]
}

export interface Claim {
  readonly number: number
  readonly id: string
  readonly text: string
  readonly tier: Tier
  readonly flags: readonly string[]
  /** True when the claim has a newer revision than the one the answer cites; the view shows the cited one. */
  readonly superseded: boolean
  readonly critic: "disputed" | "stands" | "none"
  readonly quotes: readonly Quote[]
  readonly computations: readonly Computation[]
  /** The sentences that cite it, numbered from 1. */
  readonly citedBy: readonly number[]
  /** Notices on the sources it cites. Absent when there are none. */
  readonly notices?: readonly Notice[]
}

export interface Quote {
  readonly source: number
  readonly page?: number
  readonly quote: string
  readonly role: string
  /** A detractor the critic attached: its note says what it disputes. */
  readonly detractor: boolean
  /** The claim's own words this quote disputes, as the critic named them. */
  readonly disputes?: string
  readonly note: string
  /** False when the quote no longer matches its stored text. */
  readonly verified: boolean
}

export interface Computation {
  readonly id: string
  /** `script` = `result`, or why it cannot be read. */
  readonly expression: string
  readonly role: string
  /** False when the computation does not run again to its recorded result. */
  readonly replayed: boolean
}

export interface Reference {
  readonly number: number
  readonly citation: string
  /** The source's standing, when a notice is recorded on it: `retracted`, `concern` and the like. */
  readonly standing?: string
}

/** What follows a sentence in Markdown: its source numbers, its claim and tier, and any number its evidence lacks. */
function marker(sentence: Sentence) {
  const sources = sentence.sources.length === 0 ? "" : ` [${sentence.sources.join(", ")}]`
  const claim = sentence.claim === undefined ? "unsupported" : `C${sentence.claim}, ${sentence.tier}`
  return `${sources} _(${claim})_${unbackedNote(sentence)}`
}

function unbackedNote(sentence: Sentence) {
  if (sentence.unbacked.length === 0) return ""
  return ` _(${sentence.unbacked.length === 1 ? "number" : "numbers"} ${sentence.unbacked.join(", ")} not in its evidence)_`
}

function sentencesNote(citedBy: readonly number[]) {
  return `${citedBy.length === 1 ? "sentence" : "sentences"} ${citedBy.join(", ")}`
}

/** The answer in Markdown: the text with markers, then each claim's evidence once, references and open items. */
export function markdown(view: View) {
  const body = view.sentences.map((sentence) => `${sentence.text}${marker(sentence)}`).join(" ")
  const evidence = view.claims.flatMap((claim) => [
    `### C${claim.number}. ${claim.text}`,
    "",
    `Tier: **${claim.tier}**${claim.flags.length > 0 ? ` (${claim.flags.join(", ")})` : ""}. Cited by ${sentencesNote(claim.citedBy)}.`,
    "",
    ...(claim.superseded ? ["_The claim has been revised since; the answer cites this revision._", ""] : []),
    ...(claim.notices ?? []).flatMap((notice) => [`**${standingLabel(notice.status)}.** ${noticeText(notice)}`, ""]),
    ...claim.quotes.flatMap((quote) => [
      `> ${quote.quote}`,
      "",
      `— [${quote.source}]${quote.page === undefined ? "" : ` p. ${quote.page},`} ${quote.detractor ? `detractor (${quote.role})${quote.disputes === undefined ? "" : ` of "${quote.disputes}"`}: ${quote.note}` : quote.role}${quote.verified ? "" : ", **the quote no longer matches its stored text**"}`,
      "",
    ]),
    ...(claim.critic === "stands" ? ["_The critic's search found no published detractor._", ""] : []),
    ...claim.computations.flatMap((computation) => [
      `> ${computation.expression}`,
      "",
      `— computation ${computation.id}, ${computation.role}${computation.replayed ? "" : ", **the computation does not replay to its recorded result**"}`,
      "",
    ]),
  ])
  return [
    "# Answer",
    "",
    body,
    "",
    "## Evidence",
    "",
    ...evidence,
    "## References",
    "",
    ...view.references.map(
      (reference) =>
        `${reference.number}. ${reference.citation}${reference.standing === undefined ? "" : ` **[${standingLabel(reference.standing)}]**`}`,
    ),
    ...(view.gaps.length === 0
      ? []
      : [
          "",
          "## Gaps: what the sources could not answer",
          "",
          ...view.gaps.map((gap) => `- ${gap.subquestion}: ${gap.missing}. To close: ${gap.close}.`),
        ]),
    ...(view.open.length === 0
      ? []
      : ["", "## Open", "", ...view.open.map((item) => `- ${item.detail}. To close: ${item.close}.`)]),
    ...(view.unfinished.length === 0
      ? []
      : ["", "## Not finished: the run reached its budget", "", ...view.unfinished.map((item) => `- ${item.detail}.`)]),
    ...((view.denied ?? []).length === 0
      ? []
      : ["", `## ${DENIED_HEADING}`, "", ...(view.denied ?? []).map((item) => `- ${item.detail}.`)]),
    ...(view.integrity === undefined
      ? []
      : [
          "",
          "## Integrity checks",
          "",
          ...integrityLines(view.integrity),
          ...view.integrity.disclosed.map((item) => `- Disclosed: ${item.detail}.`),
          ...uncheckedLine(view.integrity).map((line) => `- ${line}`),
          ...(view.integrity.judged ?? []).map((item) => `- Judged: ${item.detail}`),
        ]),
    "",
  ].join("\n")
}

/** Escapes text for HTML element content and quoted attribute values. */
export function escape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

const badge = (tier: Tier) => `<span class="tier tier-${tier}">${tier}</span>`

function htmlSentence(sentence: Sentence, index: number) {
  const sources =
    sentence.sources.length === 0
      ? ""
      : ` <sup class="sources">[${sentence.sources.map((number) => `<a href="#ref-${number}">${number}</a>`).join(", ")}]</sup>`
  const claim =
    sentence.claim === undefined
      ? ` ${badge("unsupported")}`
      : ` <a class="claim-link" href="#claim-${sentence.claim}">C${sentence.claim}</a> ${badge(sentence.tier)}`
  const unbacked =
    sentence.unbacked.length === 0
      ? ""
      : ` <span class="unbacked" title="The sentence states it; its claim's evidence does not">${escape(sentence.unbacked.join(", "))} not in its evidence</span>`
  return `<span class="sentence" id="s-${index + 1}">${escape(sentence.text)}${sources}${claim}${unbacked}</span>`
}

function htmlClaim(claim: Claim) {
  const backlinks = claim.citedBy.map((number) => `<a href="#s-${number}">${number}</a>`).join(", ")
  const quotes = claim.quotes.map(
    (quote) =>
      `<figure class="quote${quote.detractor ? " detractor" : ""}"><blockquote>${escape(quote.quote)}</blockquote><figcaption><a href="#ref-${quote.source}">[${quote.source}]</a>${quote.page === undefined ? "" : ` p. ${quote.page},`} ${quote.detractor ? `detractor (${escape(quote.role)})${quote.disputes === undefined ? "" : ` of &ldquo;${escape(quote.disputes)}&rdquo;`}: ${escape(quote.note)}` : escape(quote.role)}${quote.verified ? "" : ` <strong class="warning">the quote no longer matches its stored text</strong>`}</figcaption></figure>`,
  )
  const computations = claim.computations.map(
    (computation) =>
      `<figure class="computation"><pre><code>${escape(computation.expression)}</code></pre><figcaption>computation ${escape(computation.id)}, ${escape(computation.role)}${computation.replayed ? "" : ` <strong class="warning">the computation does not replay to its recorded result</strong>`}</figcaption></figure>`,
  )
  return [
    `<section class="claim" id="claim-${claim.number}">`,
    `<h3><span class="claim-number">C${claim.number}</span> ${escape(claim.text)}</h3>`,
    `<p class="claim-meta">${badge(claim.tier)}${claim.flags.map((flag) => ` <span class="flag">${escape(flag)}</span>`).join("")} Cited by ${claim.citedBy.length === 1 ? "sentence" : "sentences"} ${backlinks}. <span class="claim-id">${escape(claim.id)}</span></p>`,
    ...(claim.superseded
      ? [`<p class="note">The claim has been revised since; the answer cites this revision.</p>`]
      : []),
    ...(claim.notices ?? []).map(
      (notice) =>
        `<p class="notice notice-${escape(notice.status)}"><strong>${escape(standingLabel(notice.status))}.</strong> ${escape(noticeText(notice)).replace(`[${notice.source}]`, `<a href="#ref-${notice.source}">[${notice.source}]</a>`)}</p>`,
    ),
    ...quotes,
    ...(claim.critic === "stands" ? [`<p class="note">The critic's search found no published detractor.</p>`] : []),
    ...computations,
    `</section>`,
  ].join("\n")
}

function list(className: string, heading: string, items: readonly string[]) {
  if (items.length === 0) return []
  return [
    `<section class="${className}">`,
    `<h2>${heading}</h2>`,
    `<ul>`,
    ...items.map((item) => `<li>${item}</li>`),
    `</ul>`,
    `</section>`,
  ]
}

/**
 * The answer as an HTML fragment with no document shell, styles or scripts: for a host that supplies its own, such as
 * the desktop app's answer view. Every text from the record is escaped.
 */
export function fragment(view: View) {
  return [
    `<article class="research-answer" data-answer="${escape(view.answer)}" data-run="${escape(view.run)}" data-as-of-seq="${view.asOfSeq}">`,
    ...(view.question === undefined ? [] : [`<p class="question">${escape(view.question)}</p>`]),
    `<section class="answer"><h2>Answer</h2>`,
    `<p>${view.sentences.map(htmlSentence).join(" ")}</p>`,
    `</section>`,
    `<section class="evidence"><h2>Evidence</h2>`,
    ...view.claims.map(htmlClaim),
    `</section>`,
    `<section class="references"><h2>References</h2>`,
    `<ol>`,
    ...view.references.map(
      (reference) =>
        `<li id="ref-${reference.number}" value="${reference.number}">${escape(reference.citation)}${reference.standing === undefined ? "" : ` <strong class="standing standing-${escape(reference.standing)}">[${escape(standingLabel(reference.standing))}]</strong>`}</li>`,
    ),
    `</ol>`,
    `</section>`,
    ...list(
      "gaps",
      "Gaps: what the sources could not answer",
      view.gaps.map((gap) => `${escape(gap.subquestion)}: ${escape(gap.missing)}. To close: ${escape(gap.close)}.`),
    ),
    ...list(
      "open",
      "Open",
      view.open.map((item) => `${escape(item.detail)}. To close: ${escape(item.close)}.`),
    ),
    ...list(
      "unfinished",
      "Not finished: the run reached its budget",
      view.unfinished.map((item) => `${escape(item.detail)}.`),
    ),
    ...list(
      "denied",
      DENIED_HEADING,
      (view.denied ?? []).map((item) => `${escape(item.detail)}.`),
    ),
    ...(view.integrity === undefined
      ? []
      : list("integrity", "Integrity checks", [
          ...view.integrity.checks.map(
            (item) =>
              `${escape(checkName(item.check))}: <strong class="check-${item.status}">${item.status === "pass" ? "passed" : item.status === "accepted" ? "accepted by the researcher" : "failed"}</strong>${
                item.findings.length === 0
                  ? ""
                  : `<ul>${item.findings
                      .map(
                        (finding) =>
                          `<li>${finding.sentence === undefined ? "" : `<a href="#s-${finding.sentence}">Sentence ${finding.sentence}</a>: `}${escape(finding.detail)}.${finding.accepted === undefined ? "" : ` Accepted: ${escape(finding.accepted)}`}</li>`,
                      )
                      .join("")}</ul>`
              }`,
          ),
          ...view.integrity.disclosed.map((item) => `Disclosed: ${escape(item.detail)}.`),
          ...uncheckedLine(view.integrity).map(escape),
          ...(view.integrity.judged ?? []).map((item) => `Judged: ${escape(item.detail)}`),
        ])),
    `</article>`,
  ].join("\n")
}

const STYLE = `
:root { color-scheme: light dark; --muted: #6b7280; --rule: #d1d5db; }
body { font: 16px/1.6 Georgia, "Times New Roman", serif; max-width: 46rem; margin: 2.5rem auto; padding: 0 1.25rem; }
h1, h2, h3 { font-family: system-ui, sans-serif; line-height: 1.3; }
h2 { border-bottom: 1px solid var(--rule); padding-bottom: .25rem; margin-top: 2.5rem; }
.question { font-style: italic; color: var(--muted); }
.tier { font: 600 .7rem/1 system-ui, sans-serif; text-transform: uppercase; letter-spacing: .04em; padding: .15rem .4rem; border-radius: .25rem; vertical-align: .1rem; white-space: nowrap; }
.tier-quoted { background: #dbeafe; color: #1e3a8a; }
.tier-computed { background: #ede9fe; color: #4c1d95; }
.tier-adopted { background: #dcfce7; color: #14532d; }
.tier-unsupported { background: #fee2e2; color: #7f1d1d; }
.claim-link, .sources a { font: .8rem system-ui, sans-serif; }
.unbacked { font: .75rem system-ui, sans-serif; color: #92400e; background: #fef3c7; padding: .1rem .3rem; border-radius: .25rem; }
:target { outline: 2px solid #f59e0b; outline-offset: 2px; }
.claim { margin: 1.5rem 0; }
.claim h3 { font-size: 1rem; margin-bottom: .25rem; }
.claim-number { color: var(--muted); }
.claim-meta, figcaption, .note { font: .85rem system-ui, sans-serif; color: var(--muted); }
.claim-id { font-family: ui-monospace, monospace; font-size: .75rem; }
.flag { border: 1px solid var(--rule); border-radius: .25rem; padding: 0 .3rem; font-size: .75rem; }
figure { margin: .75rem 0 .75rem 1rem; }
blockquote { margin: 0; padding-left: .75rem; border-left: 3px solid var(--rule); }
.detractor blockquote { border-left-color: #f59e0b; }
.warning, .check-fail { color: #b91c1c; }
.check-accepted { color: #92400e; }
.notice, .standing { font: .85rem system-ui, sans-serif; color: #b91c1c; }
.notice-corrected, .standing-corrected { color: #92400e; }
pre { white-space: pre-wrap; margin: 0; }
`.trim()

/** The answer as a standalone HTML document: inline styles, no scripts, nothing fetched. */
export function html(view: View) {
  return [
    "<!DOCTYPE html>",
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escape(view.question ?? "Research answer")}</title>`,
    `<style>`,
    STYLE,
    `</style>`,
    `</head>`,
    `<body>`,
    `<h1>Research answer</h1>`,
    fragment(view),
    `</body>`,
    `</html>`,
    "",
  ].join("\n")
}
