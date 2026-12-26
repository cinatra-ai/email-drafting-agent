// Lifecycle D W6 — this agent's declared state, asserted on the shipped
// manifest and the shipped service description.
//
// The declaration key: a dependency is a required `kind: "artifact"` entry in
// `cinatra.dependencies`; produces is `cinatra.produces` on the manifest, which
// is the only authority the host compiler reads; a binding is an end-node
// output's `cinatra.artifact` block. A produces mirror carried in the service
// description is optional, and when present must agree entry for entry with the
// manifest — the compiler refuses a mirror that disagrees.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const cinatra = pkg.cinatra ?? {};
const components = oas.$referenced_components ?? {};

const artifactDependencies = (cinatra.dependencies ?? []).filter(
  (d) => d.kind === "artifact",
);
const bindings = [];
for (const [id, comp] of Object.entries(components)) {
  if (comp?.component_type !== "EndNode") continue;
  for (const out of comp.outputs ?? []) {
    const binding = out?.cinatra?.artifact;
    if (binding) bindings.push({ node: id, output: out.title, binding });
  }
}
function approvalNodes(value, found = []) {
  if (Array.isArray(value)) {
    for (const v of value) approvalNodes(v, found);
  } else if (value && typeof value === "object") {
    if (value.metadata?.cinatra?.requiresApproval === true) found.push(value.id ?? "(anonymous)");
    for (const v of Object.values(value)) approvalNodes(v, found);
  }
  return found;
}
function startMeta() {
  for (const comp of Object.values(components)) {
    if (comp?.component_type === "StartNode") return comp;
  }
  throw new Error("no StartNode");
}

test("the produces mirror agrees with the manifest, entry for entry", () => {
  const mirror = oas.metadata?.cinatra?.produces;
  if (mirror === undefined) return;
  assert.deepEqual(mirror, cinatra.produces ?? []);
});

test("no start-node input is listed as both required and hidden", () => {
  const meta = startMeta().metadata?.cinatra ?? {};
  const hidden = new Set(meta.hidden ?? []);
  assert.deepEqual((meta.required ?? []).filter((t) => hidden.has(t)), []);
});

test("the manifest claims a gate only when the flow has one", () => {
  const claimed = cinatra.hasApprovalGates === true;
  const real = approvalNodes(oas).length > 0;
  if (claimed) assert.equal(real, true);
});

const EMAIL = "@cinatra-ai/email-artifacts";
const BODY = "@cinatra-ai/email:body";

test("6a — the typed produces entry on the email body kind is kept", () => {
  assert.deepEqual(cinatra.produces, [{ extension: EMAIL, objectTypeId: BODY }]);
});

test("6a — the produced extension is a required artifact dependency", () => {
  const edge = artifactDependencies.find((d) => d.packageName === EMAIL);
  assert.ok(edge, "no artifact dependency on " + EMAIL);
  assert.equal(edge.requirement, "required");
  assert.equal(edge.edgeType, "runtime");
  assert.equal(edge.versionConstraint.kind, "semver-range");
});

// cinatra-ai/cinatra#3089: the bodies are filed mid-run, one per draft, by the
// host's list filing; no end binding files one combined document any more.
test("6a — the list filing step resolves the declaration, and no end binding does", () => {
  assert.deepEqual(bindings.filter((b) => b.binding.extension === EMAIL), []);
  const input = components.file_drafts?.data?.input ?? {};
  assert.equal(components.file_drafts?.data?.tool, "artifact_materialize");
  assert.equal(input.extension, EMAIL);
  assert.equal(input.objectTypeId, BODY);
});

test("6d — the campaign is hidden plumbing, no longer listed as required", () => {
  const meta = startMeta().metadata.cinatra;
  assert.ok(meta.hidden.includes("campaignId"));
  assert.ok(!meta.required.includes("campaignId"));
});

test("6a — the drafts review is the pause this agent has", () => {
  assert.equal(cinatra.hasApprovalGates, true);
  assert.ok(approvalNodes(oas).length >= 1);
});

test("the flow declares only the offering context slot", () => {
  assert.deepEqual(oas.metadata.cinatra.contextSlots, [{
    slotId: "offeringContext",
    acceptedArtifactExtensions: [
      "@cinatra-ai/marketing-icp-artifact",
      "@cinatra-ai/marketing-strategy-artifact",
      "@cinatra-ai/product-portfolio-artifact",
    ],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
    readableOnly: true,
  }]);
});

test("the flow does not take contextSlotBindings as an input", () => {
  assert.ok(!oas.inputs.some((input) => input.title === "contextSlotBindings"));
});

test("the start node has no contextSlotBindings input", () => {
  const start = startMeta();
  assert.ok(!start.inputs.some((input) => input.title === "contextSlotBindings"));
  assert.ok(!start.metadata.cinatra.hidden.includes("contextSlotBindings"));
});

test("no data edge feeds draft.contextSlotBindings", () => {
  assert.ok(!oas.data_flow_connections.some((edge) =>
    edge.destination_node.$component_ref === "draft" && edge.destination_input === "contextSlotBindings"
  ));
});

test("guard: draft declares contextSlotBindings and uses it in the prompt", () => {
  assert.ok(components.draft.inputs.some((input) => input.title === "contextSlotBindings"));
  assert.match(components.draft.data.user, /\{\{\s*contextSlotBindings\s*\}\}/);
});

test("guard: the flow has no context resolution step of its own", () => {
  for (const node of Object.values(components)) {
    assert.doesNotMatch(node.metadata?.cinatra?.purpose ?? "", /context-resolution-for-/);
  }
});

test("the context selection agent is a required runtime dependency", () => {
  const packageName = "@cinatra-ai/context-selection-agent";
  assert.deepEqual(cinatra.dependencies.find((d) => d.packageName === packageName), {
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "^0.1.0" },
    requirement: "required",
    kind: "agent",
  });
});
