#!/usr/bin/env bun
/**
 * `rungate feature-map` — one self-contained page for a feature manifest:
 * an overview of sources, features and consumers, where each node opens a
 * drill-down card, and a refusal to render a card whose derived count
 * disagrees with the rows it lists (SC-2815, ADR-028 decision 3, #2892).
 *
 * The page is HTML and CSS only. A node is a link to `#<id>`, and the card it
 * names is shown by `:target`, so it opens with no script and no network, and
 * a test can read every card as text. The template is
 * `templates/feature-map.html`; this file fills its four placeholders.
 *
 * `cardCountViolations` compares every section's count with the rows it lists.
 * It can only disagree where the count and the rows are read from two places:
 * ADR rows (the criteria view against the ADR view), and a source's or
 * consumer's links (read off the feature cards against the manifest's own
 * lists). The other sections take both from one array, so for them the
 * comparison holds by construction and a drifting producer would not be seen.
 * A card where the two differ is not rendered, and neither is the page around
 * it, because a page with one card missing reads as a project with no such
 * feature. The refusal is `cardCountViolations`, in one place.
 *
 * Exit 0: a page on stdout. Exit 1: a refusal, naming why, and nothing on
 * stdout. Exit 2: a bad argument. Pages and routes are not read from a code
 * map here, so a manifest that names any is `unmeasured` on those, and the
 * page says so rather than treating them as checked.
 */
import { readFileSync } from "fs";
import { join, resolve } from "path";

import { featureProof, type FeatureProofReading, type FeatureProof, type Link, type ProvenanceClass } from "../lib/feature-proof";
import { treeReading, validateManifestText, type FeatureManifest } from "../lib/feature-manifest";

/** A row on a card: what it says, and where the row came from. */
export interface Row {
  text: string;
  note?: string;
  source?: { path: string; line: number; text: string };
  class?: ProvenanceClass;
  /** A card this row leads to, by id. */
  to?: string;
}

/** A card's list: `count` was derived from the reading, `rows` is what is shown. */
export interface Section {
  key: string;
  label: string;
  count: number;
  /** The reading this list comes from was not taken, so the count is not shown as a number. */
  unread?: boolean;
  rows: Row[];
}

export interface Card {
  id: string;
  kind: "feature" | "source" | "consumer";
  name: string;
  /** Intended state, for a feature: its manifest summary. */
  summary: string;
  sections: Section[];
}

export interface Model {
  generatedBy: string;
  cards: Card[];
  /** Everything that was not read, stated on the page. */
  unmeasured: string[];
}

export class FeatureMapRefusal extends Error {}

const cardId = (kind: Card["kind"], name: string) => `${kind[0]}-${name}`;

const rowOf = (link: Link, text: string, note?: string): Row => ({ text, note, source: link.source, class: link.class });

/** The sections of a feature's card. Each `count` is read from the proof's own arrays. */
function featureSections(proof: FeatureProof, f: FeatureManifest["features"][number], readings: FeatureProofReading["readings"]): Section[] {
  const measuredAdrs = readings.adrs.measured;
  const measuredTests = readings.tests.measured;
  // One rule for every section: a list counted from a reading that was not taken says "not read", never 0.
  const unreadIf = (...from: (keyof typeof readings)[]) => from.some(k => !readings[k].measured);
  const adrRows = proof.adrs.flatMap(a => a.rows.map(r => rowOf(r, `${a.adr}: ${r.criterion}`)));
  const criteria = proof.criteria.map(c => {
    const first = c.adrRows[0] ?? c.testClaims[0];
    return { ...(first ? rowOf(first, c.id) : { text: c.id }), note: `${c.adrRows.length} ADR row(s)` };
  });
  const gaps: string[] = [];
  if (!measuredTests) gaps.push("tests were not read, so no test is shown");
  else if (proof.tests.length === 0) gaps.push("no test loads any of this feature's files");
  if (measuredTests) for (const c of proof.criteria) if (c.adrRows.length > 0 && c.testClaims.length === 0) gaps.push(`${c.id} has an ADR row for this feature and no test claims it`);
  if (!measuredAdrs) gaps.push("ADR rows were not read, so no ADR link is shown");
  if (f.statusEndpoint === undefined) gaps.push("live status: not measured (the manifest names no status endpoint)");
  else gaps.push("live status: not measured (the page reads no status endpoint)");
  return [
    { key: "files", label: "Files", count: proof.files.length, rows: proof.files.map(p => ({ text: p, note: "derived from the entry files' imports" })) },
    { key: "pages", label: "Pages (as the manifest names them, not read from the code)", count: new Set(f.pages).size, rows: [...new Set(f.pages)].map(text => ({ text, note: "as the manifest names it; not read from the code map" })) },
    { key: "routes", label: "Routes (as the manifest names them, not read from the code)", count: new Set(f.routes).size, rows: [...new Set(f.routes)].map(text => ({ text, note: "as the manifest names it; not read from the code map" })) },
    {
      key: "tests",
      label: "Tests",
      count: proof.tests.length,
      unread: unreadIf("tests"),
      rows: proof.tests.map(t => ({ text: t.path, class: t.class, note: `loads ${t.via.file}${t.claims.length ? `; claims ${t.claims.join(", ")}` : ""}` })),
    },
    { key: "adrs", label: "ADR rows", count: proof.criteria.reduce((n, c) => n + c.adrRows.length, 0), unread: unreadIf("adrs"), rows: adrRows },
    { key: "criteria", label: "Criteria", count: proof.criteria.length, unread: unreadIf("adrs", "tests"), rows: criteria },
    { key: "claims", label: "SUCCESS.md claims", count: proof.claims.length, unread: unreadIf("claims"), rows: proof.claims.map(c => rowOf(c, `claim ${c.claim} via ${c.spec}`, c.criteria.join(", "))) },
    { key: "mutations", label: "Mutation records", count: proof.mutations.length, unread: unreadIf("mutations"), rows: proof.mutations.map(m => rowOf(m, m.record, `guards ${m.test}`)) },
    { key: "gaps", label: "Gaps", count: gaps.length, rows: gaps.map(text => ({ text })) },
  ];
}

export function buildModel(manifest: FeatureManifest, reading: FeatureProofReading, unmeasured: string[]): Model {
  const proofOf = new Map(reading.features.map(p => [p.feature, p]));
  const cards: Card[] = [];
  for (const f of manifest.features) {
    const proof = proofOf.get(f.name);
    if (!proof) throw new FeatureMapRefusal(`feature '${f.name}' has no proof reading`);
    const sources: Section = {
      key: "sources",
      label: "Sources",
      count: new Set(f.sources).size,
      rows: [...new Set(f.sources)].map(s => ({ text: s, to: cardId("source", s) })),
    };
    const users = manifest.consumers.filter(c => c.uses.includes(f.name));
    const consumers: Section = { key: "consumers", label: "Consumers", count: users.length, rows: users.map(c => ({ text: c.name, to: cardId("consumer", c.name) })) };
    cards.push({ id: cardId("feature", f.name), kind: "feature", name: f.name, summary: f.summary, sections: [sources, consumers, ...featureSections(proof, f, reading.readings)] });
  }
  // A source's or consumer's count is read from the FEATURE cards just built, and its rows from the manifest's own
  // lists, so the two come from different places and a feature card that drops a link is caught here.
  const listing = (section: string, id: string) =>
    cards.filter(c => c.kind === "feature" && c.sections.find(x => x.key === section)!.rows.some(r => r.to === id)).length;
  for (const s of manifest.sources) {
    const using = manifest.features.filter(f => f.sources.includes(s.name));
    cards.push({
      id: cardId("source", s.name),
      kind: "source",
      name: s.name,
      summary: `A ${s.kind} the features read from.`,
      sections: [{ key: "features", label: "Features reading it", count: listing("sources", cardId("source", s.name)), rows: using.map(f => ({ text: f.name, to: cardId("feature", f.name) })) }],
    });
  }
  for (const c of manifest.consumers) {
    cards.push({
      id: cardId("consumer", c.name),
      kind: "consumer",
      name: c.name,
      summary: "Reads the output of the features it uses.",
      sections: [{ key: "features", label: "Features it uses", count: listing("consumers", cardId("consumer", c.name)), rows: [...new Set(c.uses)].map(u => ({ text: u, to: cardId("feature", u) })) }],
    });
  }
  const notes = [...unmeasured, ...reading.unmeasured];
  for (const [what, r] of Object.entries(reading.readings)) if (!r.measured) notes.push(`${what} not read: ${r.why}`);
  return { generatedBy: manifest.generatedBy, cards, unmeasured: [...new Set(notes)] };
}

/** Every card whose derived count disagrees with the rows it lists. The one site that decides a card is not rendered. */
export function cardCountViolations(cards: readonly Card[]): string[] {
  const out: string[] = [];
  for (const c of cards) for (const s of c.sections) if (s.count !== s.rows.length) out.push(`${c.kind} '${c.name}': ${s.label} counts ${s.count} and lists ${s.rows.length} row(s)`);
  return out;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const rowHtml = (r: Row): string => {
  const text = r.to ? `<a href="#${esc(r.to)}">${esc(r.text)}</a>` : esc(r.text);
  const cls = r.class ? ` <span class="class">${esc(r.class)}</span>` : "";
  const note = r.note ? ` <span class="note">${esc(r.note)}</span>` : "";
  const src = r.source ? ` <span class="src" title="${esc(r.source.text)}">${esc(r.source.path)}:${r.source.line}</span>` : "";
  return `<li>${text}${cls}${note}${src}</li>`;
};

const cardHtml = (c: Card): string =>
  `<section class="card" id="${esc(c.id)}"><h2>${esc(c.name)} <small>${c.kind}</small></h2><p>${esc(c.summary)}</p>` +
  c.sections.map(s => `<h3 data-count="${s.unread ? "not read" : s.count}">${esc(s.label)} <span class="n">${s.unread ? "not read" : s.count}</span></h3>${s.rows.length ? `<ul>${s.rows.map(rowHtml).join("")}</ul>` : ""}`).join("") +
  `<p><a href="#overview">Back to the overview</a></p></section>`;

/** The count a node shows is the card's own section count, so the overview cannot differ from the card. */
const nodeHtml = (c: Card): string => {
  const n = (key: string) => {
    const s = c.sections.find(x => x.key === key);
    return s?.unread ? "not read" : s?.count;
  };
  const facts = c.kind === "feature" ? `${n("files")} files, ${n("tests")} tests, ${n("gaps")} gaps` : `${c.sections[0].count} feature(s)`;
  return `<li><a class="node ${c.kind}" href="#${esc(c.id)}">${esc(c.name)}</a> <span class="note">${esc(facts)}</span></li>`;
};

export function renderFeatureMap(model: Model, template: string): string {
  const violations = cardCountViolations(model.cards);
  if (violations.length) throw new FeatureMapRefusal(`refusing to render: ${violations.join("; ")}`);
  const column = (kind: Card["kind"], label: string) => `<div class="col"><h2>${label}</h2><ul>${model.cards.filter(c => c.kind === kind).map(nodeHtml).join("")}</ul></div>`;
  const overview = column("source", "Sources") + column("feature", "Features") + column("consumer", "Consumers");
  const notMeasured = model.unmeasured.length ? `<aside><h2>Not measured</h2><ul>${model.unmeasured.map(u => `<li>${esc(u)}</li>`).join("")}</ul></aside>` : "";
  const fill: Record<string, string> = {
    "{{GENERATED_BY}}": esc(model.generatedBy),
    "{{OVERVIEW}}": overview,
    "{{NOT_MEASURED}}": notMeasured,
    "{{CARDS}}": model.cards.map(cardHtml).join(""),
  };
  // One pass, so a placeholder written inside a filled value is never expanded.
  return template.replace(/\{\{(GENERATED_BY|OVERVIEW|NOT_MEASURED|CARDS)\}\}/g, m => fill[m]);
}

/** Read, validate and render the manifest at `manifestPath`, relative to `root`. */
export function featureMapPage(root: string, manifestPath: string): string {
  let text: string;
  try {
    text = readFileSync(resolve(root, manifestPath), "utf8");
  } catch (e) {
    throw new FeatureMapRefusal(`cannot read the manifest '${manifestPath}': ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  const verdict = validateManifestText(text, treeReading(root));
  if (verdict.verdict === "refused") throw new FeatureMapRefusal(`the manifest is refused: ${verdict.refusals.join("; ")}`);
  const manifest = verdict.manifest;
  const reading = featureProof(root, manifest.features);
  const model = buildModel(manifest, reading, verdict.verdict === "unmeasured" ? verdict.unmeasured : []);
  return renderFeatureMap(model, readFileSync(join(import.meta.dir, "..", "templates", "feature-map.html"), "utf8"));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let manifest = "feature-manifest.json";
  let projectRoot = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = args[i + 1];
    if ((a === "--manifest" || a === "--project-root") && value !== undefined && !value.startsWith("--")) {
      if (a === "--manifest") manifest = value;
      else projectRoot = resolve(value);
      i++;
    } else {
      console.error(`feature-map: unknown or incomplete argument '${a}'\nusage: rungate feature-map [--manifest <path>] [--project-root <dir>]   (page on stdout; exit 1 on a refusal, 2 on a bad argument)`);
      process.exit(2);
    }
  }
  try {
    process.stdout.write(featureMapPage(projectRoot, manifest));
  } catch (e) {
    if (!(e instanceof FeatureMapRefusal)) throw e;
    console.error(`feature-map: ${e.message}`);
    process.exit(1);
  }
}
