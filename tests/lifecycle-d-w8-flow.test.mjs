// W8 (cinatra#3096) item 8 — the campaign id as optional plumbing, not a hidden requirement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(path.join(root, "cinatra/oas.json"), "utf8"));
const start = oas.$referenced_components.start;

test("(8) nothing hidden is also demanded: every hidden input carries a default", () => {
  const hidden = start.metadata.cinatra.hidden ?? [];
  assert.ok(hidden.includes("campaignId"), "the campaign id stopped being plumbing");
  for (const title of hidden) {
    const field = start.inputs.find((i) => i.title === title);
    assert.notEqual(field.default, undefined, `the hidden input "${title}" has no default, so a dispatch is refused for it`);
    const flowLevel = oas.inputs.find((i) => i.title === title);
    assert.notEqual(flowLevel.default, undefined, `the flow input "${title}" has no default`);
  }
});

test("(8) the campaign id is not listed as required", () => {
  assert.ok(!(start.metadata.cinatra.required ?? []).includes("campaignId"));
});

// W8 (cinatra#3096) items 10 and 19, and the runtime loader's two mount rules.
//
// (10) The drafting review is the one pause this agent has, and it is declared:
// one input step carrying the approval flag and the host review marker, and
// the manifest claiming the gate.
//
// (19) A run that ends closes with a plain sentence - how many drafts were
// filed and reviewed, or that no email was drafted - never with the raw values
// the run hands on.
//
// The last two arms re-state the runtime loader's two mount rules over this
// flow, as cinatra-ai/email-outreach-agent holds them in its own suite: (A)
// every input a step requires has a source on every path that reaches it, and
// (B) an OutputMessageNode declares only inputs its template reads.

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;
const nodesOfType = (type) => Object.values(refs).filter((n) => n.component_type === type);
const controlEdges = (oas.control_flow_connections ?? []).map((e) => ({
  from: e.from_node.$component_ref,
  to: e.to_node.$component_ref,
}));
const hasEdge = (from, to) => controlEdges.some((e) => e.from === from && e.to === to);
const dataEdges = (oas.data_flow_connections ?? []).map((e) => [
  e.source_node.$component_ref + "." + e.source_output,
  e.destination_node.$component_ref + "." + e.destination_input,
]);
const countDataEdges = (from, to) => dataEdges.filter(([f, t]) => f === from && t === to).length;
const outsideComment = (message) => String(message ?? "").replace(/\{#[\s\S]*?#\}/g, "");

test("(10) the drafting review is declared and exists", () => {
  const pauses = nodesOfType("InputMessageNode");
  assert.deepEqual(pauses.map((n) => n.id), ["approval_gate"]);
  // The host draws the review (cinatra-ai/cinatra#3089): the flow names no screen of its own.
  assert.equal(oas.metadata.cinatra.hitlScreens, undefined);
  assert.equal(refs.approval_gate.metadata?.cinatra?.artifactReview?.targetsInput, "reviewTargets");
  assert.equal(refs.approval_gate.metadata?.cinatra?.requiresApproval, true, "the drafting review is not declared as a pause");
  assert.equal(pkg.cinatra.hasApprovalGates, true, "the manifest denies the pause its flow has");
});

test("(19) the run ends in plain language, never in the envelope", () => {
  const summary = refs.drafting_summary;
  assert.ok(summary, "the run has no closing statement");
  assert.equal(summary.component_type, "OutputMessageNode");
  assert.ok(oas.nodes.some((n) => n.$component_ref === "drafting_summary"), "the closing statement is not a step of the flow");
  assert.ok(hasEdge("approval_gate", "drafting_summary"), "the run's last step does not pass the closing statement");
  assert.ok(hasEdge("drafting_summary", "end"), "the closing statement does not lead to the end");
  assert.ok(!hasEdge("approval_gate", "end"), "the run still jumps straight to its end");
  assert.deepEqual(
    refs.end.outputs.map((o) => o.title),
    ["draftBundle", "draftBundleTitle", "userResponse", "draftBundleRef", "recipients", "approvedBodyArtifacts", "callToAction"],
    "the end node no longer carries the values the run hands on",
  );
});

test("(19) an empty drafting run ends in plain language", () => {
  const summary = refs.drafting_summary;
  assert.ok(summary, "the run has no closing statement");
  const message = String(summary.message ?? "");
  assert.equal(
    message,
    "{# pyagentspec-input-hint (do not remove): {{ draftBundle }} #}" +
      "{% if not draftBundle or not draftBundle.draftedEmails %}No emails were drafted in this run: " +
      "there were no recipients to write to, or no draft could be written for them." +
      "{% else %}{{ draftBundle.draftedEmails | length }} email drafts were filed and reviewed.{% endif %}",
    "each outcome does not reach its own sentence: nothing drafted, drafts filed and reviewed",
  );
  assert.match(message, /no emails were drafted/i, "an empty drafting run has no plain-language ending");
  assert.match(message, /filed and reviewed/i, "a run with drafts has no plain-language ending");
  assert.match(outsideComment(message), /\bdraftBundle\b/, "the sentence never reads the saved drafts");
  assert.equal(summary.metadata?.cinatra?.purpose, "plain-language-drafting-ending");
  assert.deepEqual(summary.inputs, [{ title: "draftBundle", type: "object", default: {} }]);
  assert.equal(countDataEdges("read_drafts.draftBundle", "drafting_summary.draftBundle"), 1);
});

/** The inputs a node CONSUMES: an EndNode names them under `outputs`, every
 *  other node declares `inputs`. */
function consumedInputs(node) {
  if (node.component_type === "EndNode") return node.outputs ?? [];
  return node.inputs ?? [];
}

/** Walk the flow the way the runtime loader does, returning each input it
 *  would demand from the StartStep. */
function unsourcedInputs() {
  const steps = new Map();
  for (const ref of oas.nodes ?? []) steps.set(ref.$component_ref, refs[ref.$component_ref]);
  const beginId = oas.start_node.$component_ref;
  const startTitles = new Set((steps.get(beginId)?.inputs ?? []).map((i) => i.title));
  const flowDataEdges = (oas.data_flow_connections ?? []).map((e) => ({
    from: e.source_node.$component_ref,
    key: `${e.destination_node.$component_ref}.${e.destination_input}`,
  }));
  const successors = (id) => controlEdges.filter((e) => e.from === id).map((e) => e.to);

  const violations = [];
  const visited = new Map();
  const queue = [[beginId, new Set()]];
  while (queue.length > 0) {
    const [id, incoming] = queue.pop();
    let produced = incoming;
    if (visited.has(id)) {
      const seen = visited.get(id);
      if ([...seen].every((k) => produced.has(k))) continue;
      produced = new Set([...produced].filter((k) => seen.has(k)));
    }
    visited.set(id, produced);

    const node = steps.get(id);
    if (!node) continue;
    if (id !== beginId) {
      for (const descriptor of consumedInputs(node)) {
        const key = `${id}.${descriptor.title}`;
        if (produced.has(key)) continue;
        if (Object.hasOwn(descriptor, "default")) continue;
        if (startTitles.has(descriptor.title)) continue;
        violations.push(key);
      }
    }

    const next = new Set(produced);
    for (const edge of flowDataEdges) if (edge.from === id) next.add(edge.key);
    for (const child of successors(id)) queue.push([child, new Set(next)]);
  }
  return violations;
}

test("every required step input has a source on every path that reaches it", () => {
  const found = unsourcedInputs();
  assert.deepEqual(
    found,
    [],
    "the runtime refuses to mount a flow whose step requires an input the StartStep does not carry: " + found.join(", "),
  );
});

test("an output message declares only inputs its template reads", () => {
  const offenders = [];
  for (const node of nodesOfType("OutputMessageNode")) {
    const rendered = outsideComment(node.message);
    for (const { title } of node.inputs ?? []) {
      if (!new RegExp(`\\b${title}\\b`).test(rendered)) offenders.push(`${node.id}.${title}`);
    }
  }
  assert.deepEqual(offenders, [], "the runtime rejects an input the template never reads: " + offenders.join(", "));
});

/** Whether the runtime's flow loader admits a default for a declared JSON
 *  schema type: a type may be a list of names, any of which admits the value,
 *  and null fits only where the type carries "null". */
function defaultFitsType(type, value) {
  const names = Array.isArray(type) ? type : [type];
  return names.some((name) => {
    if (name === "null") return value === null;
    if (name === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
    if (name === "array") return Array.isArray(value);
    if (name === "string") return typeof value === "string";
    if (name === "boolean") return typeof value === "boolean";
    if (name === "number" || name === "integer") return typeof value === "number";
    return false;
  });
}

test("(19) every output message input's default fits its declared type", () => {
  const endings = nodesOfType("OutputMessageNode");
  assert.ok(endings.length > 0, "the run has no closing statement");
  const offenders = [];
  for (const node of endings) {
    for (const input of node.inputs ?? []) {
      if (!Object.hasOwn(input, "default")) continue;
      if (!defaultFitsType(input.type, input.default)) offenders.push(`${node.id}.${input.title}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "the runtime refuses to load a default its input's type does not admit: " + offenders.join(", "),
  );
});

// The step's tool offer (cinatra-ai/cinatra#6431). A model step that declares no tool list is offered
// the whole toolbox at run time. Each model step declares exactly the tools it uses: an empty list
// means the step is offered no tool at all, the skill tools included, so a step that reads a skill
// names the skill kinds. The tools of this flow are tools the application registers itself, so the
// manifest consumes none of them and depends on no connector for them.
const OFFER_STEPS = ["draft"];
const OFFER_PKG = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const OFFER_SKILL_KINDS = ["shell", "container_skills"];
const OFFER_TEMPLATE = /\{\{[\s\S]*?\}\}|\{#[\s\S]*?#\}/g;
// A tool the text calls: written as a call, name(...), or as an order, "call name".
const OFFER_CALL = /\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(|\b[Cc]alls?\s+`?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)/g;
const offerStrings = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) offerStrings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) offerStrings(x, out);
  return out;
};
// Every model step (an ApiNode that calls the model bridge), found at any depth.
const offerModelSteps = (node, found = new Map()) => {
  if (Array.isArray(node)) for (const x of node) offerModelSteps(x, found);
  else if (node && typeof node === "object") {
    if (node.component_type === "ApiNode" && typeof node.url === "string" && node.url.endsWith("/api/llm-bridge")) {
      found.set(node.id, node);
    }
    for (const v of Object.values(node)) offerModelSteps(v, found);
  }
  return found;
};
// The tools a step's call names: functions its text calls (template slots left out) and the toolboxes it attaches.
const offerToolsNamed = (step) => {
  const names = new Set();
  for (const raw of offerStrings(step.data ?? {})) {
    for (const m of raw.replace(OFFER_TEMPLATE, " ").matchAll(OFFER_CALL)) names.add(m[1] ?? m[2]);
  }
  for (const id of step.data?.toolbox_ids ?? []) names.add(id);
  if (typeof step.data?.tool === "string") names.add(step.data.tool);
  return [...names];
};
const offerReadsASkill = (OFFER_PKG.cinatra.dependencies ?? []).some((d) => d.kind === "skill");

test("every model step declares the tools it may use, in the form the run reads, and the list is exactly the tools it uses (red: a model step with no list, a list that holds a tool the step does not use or misses one it uses or the skill kinds, a duplicate, a blank, a name with a space or a capital)", () => {
  const steps = offerModelSteps(oas);
  assert.deepEqual([...steps.keys()].sort(), OFFER_STEPS);
  for (const [id, step] of steps) {
    const cinatra = step.metadata?.cinatra ?? {};
    assert.ok(Object.hasOwn(cinatra, "tools"), `${id} declares metadata.cinatra.tools`);
    const list = cinatra.tools;
    assert.ok(Array.isArray(list), `${id}: the list is a list`);
    for (const name of list) {
      assert.equal(typeof name, "string", `${id}: an entry is text`);
      assert.notEqual(name.trim(), "", `${id}: an entry is not blank`);
      assert.ok(!/\s/.test(name), `${id}: ${name} holds no space`);
      assert.equal(name, name.toLowerCase(), `${id}: ${name} is lower case`);
    }
    assert.equal(new Set(list).size, list.length, `${id}: no name twice`);
    const wanted = [...offerToolsNamed(step), ...(offerReadsASkill ? OFFER_SKILL_KINDS : [])];
    assert.deepEqual([...list].sort(), [...new Set(wanted)].sort(), `${id}: the list is exactly the tools it uses`);
  }
});

test("the draft step is offered exactly the three tools it calls: no skill, no toolbox, no connector tool", () => {
  const step = offerModelSteps(oas).get("draft");
  assert.deepEqual(step.metadata.cinatra.tools, ["artifact_representation_get", "objects_get", "objects_save"]);
  assert.ok(!Object.hasOwn(step.metadata.cinatra, "toolboxes"));
  assert.ok(!Object.hasOwn(step.data, "toolbox_ids"));
  assert.equal(offerReadsASkill, false);
  assert.deepEqual(OFFER_PKG.cinatra.consumes ?? [], [], "the tools are the application's own: nothing to consume");
  assert.ok(
    !(OFFER_PKG.cinatra.dependencies ?? []).some((d) => d.kind === "connector"),
    "the package depends on no connector for them",
  );
});
