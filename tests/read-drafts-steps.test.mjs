// The flow's drafts read (cinatra-ai/cinatra#5107; before, the declared module
// saved-drafts.mjs, cinatra-ai/cinatra#3089). Generic steps read the run's saved
// draft bundle and its approved recipient list through the host's objects_read,
// jq extract steps check them and bind each draft to exactly one approved
// recipient, and every refusal fails the run through the host's run_refuse with
// its sentence before anything is filed. The drafts are handed to the drafts
// review under draftBundle.draftedEmails, and the recipients handed on are the
// approved ones.
//
// Each case RUNS the flow's steps (the runner below): the templates,
// the jq programs with the jq command line tool, the branches and the host calls.
// The cases are the module's cases, kept: the same inputs, the same outputs, the
// same sentences.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Runs the flow's drafts read (cinatra-ai/cinatra#5107) as the runtime wires it,
// from the draft step's answer to the filing step: it follows the control and
// data edges, renders the template steps, runs the extract steps' jq programs
// with the jq command line tool, takes the branch the mapping names, and answers
// each host call from a stand-in:
//
//   objects_read  the objects port's own read (src/lib/extension-scoped-tools.ts,
//                 runObjectsRead): it answers { objectId, type, data } of the
//                 object the port returns, as JSON, so the flow sees what the
//                 passthrough's JSON answer carries;
//   run_refuse    the step's sentence, thrown as the refusal the run fails with.
//
// The runtime's extract step (wayflowcore 26.1.2 ExtractValueFromJsonStep) splits
// its text at code fences and takes the first value of each jq program; an output
// whose program answers null or fails keeps its declared default. An input whose
// source did not run takes its default, as the runtime's flow executor does.
//
// `readDrafts({ input, ports })` has the shape of the removed module's call: the
// input names the bundle and list references, `ports.objects.read` answers the
// objects. It answers { draftBundle, recipients } or throws RunRefused with the
// sentence the run fails with; a failure of the port's read reaches the caller
// unchanged, as it fails the read step and the run.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const refs = oas.$referenced_components;

/** The steps of the drafts read, in their order on the road. */
const READ_STEPS = Object.freeze([
  "read_drafts_refs_wrap", "read_drafts_refs", "read_drafts_refs_branch", "read_drafts_refs_refuse", "read_drafts_refs_refused",
  "read_bundle", "check_bundle_wrap", "check_bundle", "check_bundle_branch", "check_bundle_refuse", "check_bundle_refused",
  "read_list", "read_drafts_wrap", "read_drafts", "read_drafts_branch", "read_drafts_refuse", "read_drafts_refused",
]);

class RunRefused extends Error {
  constructor(sentence) {
    super(sentence);
    this.name = "RunRefused";
  }
}

const refOf = (r) => r?.$component_ref;
const TEMPLATE_SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;

function renderTemplate(step, inputs) {
  if (/\{\{|\{%|\{#/.test(step.template.replace(TEMPLATE_SLOT, ""))) {
    throw new Error(`${step.id}: a template form this trace does not render`);
  }
  return step.template.replace(TEMPLATE_SLOT, (_, name) => {
    if (!Object.hasOwn(inputs, name)) throw new Error(`${step.id}: the slot ${name} has no input`);
    return JSON.stringify(inputs[name] ?? null).replace(/`/g, "\\u0060");
  });
}

function jq(program, text) {
  try {
    return JSON.parse(execFileSync("jq", ["-c", program], {
      input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024,
    }));
  } catch {
    return null;
  }
}

function extract(step, text) {
  assert.equal(text.includes("```"), false, `${step.id} is given no code fence`);
  JSON.parse(text);
  const outputs = {};
  for (const output of step.outputs) {
    const answer = jq(step.output_values[output.title], text);
    outputs[output.title] = answer === null ? output.default : answer;
  }
  return outputs;
}

function fill(value, inputs) {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name) => {
      if (!Object.hasOwn(inputs, name)) throw new Error(`the slot ${name} has no input`);
      return String(inputs[name]);
    });
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, inputs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, inputs)]));
  return value;
}

/**
 * Runs the steps from `from` until one of `stops` (not run) or a run_refuse.
 * `given` holds the values of steps outside the traced stretch ("step.output").
 */
async function trace(host, from, stops, given = {}) {
  const produced = new Map(Object.entries(given));
  const visited = [];
  const inputsOf = (id) => {
    const node = refs[id];
    const inputs = {};
    for (const input of node.inputs ?? []) {
      const edges = oas.data_flow_connections.filter(
        (e) => refOf(e.destination_node) === id && e.destination_input === input.title,
      );
      assert.ok(edges.length <= 1, `${id}.${input.title} has one source`);
      const key = edges[0] && `${refOf(edges[0].source_node)}.${edges[0].source_output}`;
      if (key && produced.has(key)) inputs[input.title] = produced.get(key);
      else if (Object.hasOwn(input, "default")) inputs[input.title] = input.default;
      else throw new Error(`${id}.${input.title} has no value`);
    }
    return inputs;
  };
  const next = (id, branch) => {
    const edges = oas.control_flow_connections.filter(
      (e) => refOf(e.from_node) === id && (branch === undefined ? e.from_branch == null : e.from_branch === branch),
    );
    assert.equal(edges.length, 1, `${id} has one edge for ${branch ?? "next"}`);
    return refOf(edges[0].to_node);
  };
  let id = from;
  for (let steps = 0; steps < 40; steps += 1) {
    if (stops.includes(id)) return { stop: id, produced, visited };
    visited.push(id);
    const node = refs[id];
    if (node.component_type === "OutputMessageNode") throw new Error(`${id}: a closing message was reached`);
    const inputs = inputsOf(id);
    const set = (outputs) => {
      for (const [k, v] of Object.entries(outputs)) produced.set(`${id}.${k}`, v);
    };
    if (node.component_type === "PluginTemplateNode") {
      set({ output: renderTemplate(node, inputs) });
      id = next(id);
    } else if (node.component_type === "PluginExtractNode") {
      set(extract(node, inputs.text));
      id = next(id);
    } else if (node.component_type === "BranchingNode") {
      const branch = Object.hasOwn(node.mapping, inputs.verdict) ? node.mapping[inputs.verdict] : "default";
      id = next(id, branch);
    } else if (node.component_type === "ApiNode") {
      const body = fill(node.data, inputs);
      let answer;
      try {
        answer = await host(body.tool, body.input);
      } catch (e) {
        if (e instanceof RunRefused) {
          assert.equal(next(id), `${id}d`, `${id} is followed by its closing message`);
          assert.equal(next(`${id}d`), "end");
          throw e;
        }
        throw e;
      }
      const outputs = {};
      for (const o of node.outputs) {
        if (answer?.[o.title] !== undefined) outputs[o.title] = answer[o.title];
        else if (Object.hasOwn(o, "default")) outputs[o.title] = o.default;
        else throw new Error(`${id}: the answer has no ${o.title} and the output no default`);
      }
      set(outputs);
      id = next(id);
    } else {
      throw new Error(`${id}: a step this trace does not run (${node.component_type})`);
    }
  }
  throw new Error("the trace did not stop");
}

/** The host stand-in: objects_read over `ports.objects.read`, run_refuse as the refusal. */
function hostOf(ports, calls = []) {
  return async (tool, input) => {
    calls.push({ tool, input });
    if (tool === "run_refuse") throw new RunRefused(input.sentence);
    if (tool === "objects_read") {
      const row = await ports.objects.read({ objectId: input.objectId });
      return JSON.parse(JSON.stringify({ objectId: input.objectId, type: row?.type, data: row?.data }) ?? "{}");
    }
    throw new Error(`tool ${tool} is not used by the drafts read`);
  };
}

/** The drafts read, called as the removed module was called. */
async function readDrafts({ input, ports }) {
  const given = {};
  if (input?.draftBundleRef !== undefined) given["draft.draftBundleRef"] = input.draftBundleRef;
  if (input?.confirmedRecipientsRef !== undefined) given["start.confirmedRecipientsRef"] = input.confirmedRecipientsRef;
  given["start.agent_run_id"] = "run-under-test";
  const r = await trace(hostOf(ports), "read_drafts_refs_wrap", ["file_drafts"], given);
  return { draftBundle: r.produced.get("read_drafts.draftBundle"), recipients: r.produced.get("read_drafts.recipients") };
}

test("jq is on the PATH (the extract programs run through it)", () => {
  assert.doesNotThrow(() => execFileSync("jq", ["--version"]), "install jq to run this suite");
});

const BUNDLE = "@cinatra-ai/campaigns:email-draft-bundle";

const LIST = "@cinatra-ai/campaigns:recipients";

/** The approved address of a contact whose draft writes none. */
const addressOf = (draft) => `contact-${draft.recipientId.trim().replace(/\W/g, "-")}@example.com`;

// The approved list a test names no list for: one row per draft that names a recipientId, with the draft's own
// recipient fields, so that the draft is approved as saved. It is built only when the list is read.
function listFromDrafts(saved) {
  const data = saved?.data;
  const drafts = Array.isArray(data?.draftedEmails) ? data.draftedEmails : Array.isArray(data?.drafts) ? data.drafts : [];
  const text = (value) => (typeof value === "string" ? value : undefined);
  const rows = drafts
    .filter((draft) => draft && typeof draft === "object" && typeof draft.recipientId === "string" && draft.recipientId.trim() !== "")
    .map((draft) => ({
      contactId: draft.recipientId.trim(),
      name: text(draft.recipientName) ?? "",
      email: text(draft.recipientEmail) ?? addressOf(draft),
      accountName: text(draft.recipientCompany) ?? "",
    }));
  return { objectId: "list-1", type: LIST, data: { confirmedRecipients: rows } };
}

function makePorts({ saved, approved, readError }) {
  const calls = { reads: [] };
  const ports = {
    objects: {
      async read(arg) {
        calls.reads.push(arg);
        if (readError) throw readError;
        if (arg?.objectId === "list-1") return approved === undefined ? listFromDrafts(saved) : approved;
        return saved;
      },
    },
  };
  return { ports, calls };
}

const INPUT = { draftBundleRef: "bundle-1", confirmedRecipientsRef: "list-1" };
const listOf = (rows, type = LIST) => ({ objectId: "list-1", type, data: { confirmedRecipients: rows } });

const bundleOf = (data, type = BUNDLE) => ({ objectId: "bundle-1", type, data });

function assertRefusal(error) {
  assert.ok(error instanceof RunRefused, `not a refusal of the run: ${error?.message}`);
  assert.equal(typeof error.message, "string");
  assert.ok(error.message.length > 0 && error.message.length <= 400);
  assert.ok(!/[\r\n]/.test(error.message));
  return true;
}

// Each draft handed on carries its approved contact as contactId beside its recipientId (the filing stores it on the
// body), and the approved address.
const withContact = (draft) => ({ recipientEmail: addressOf(draft), ...draft, contactId: draft.recipientId.trim() });

const DRAFTS = [
  { recipientId: "c-1", recipientEmail: "ada@example.com", subject: "Idea one", body: "Hello Ada", status: "draft" },
  { id: "d-2", recipientId: "c-2", recipientName: "Ben", recipientEmail: "ben@example.com", subject: "Idea two", body: "Hello Ben", status: "draft" },
];

test("D1 the saved drafts are handed under draftBundle.draftedEmails, in saved order, read once by the trimmed reference", async () => {
  const { ports, calls } = makePorts({ saved: bundleOf({ cinatra_agent_run_id: "run-1", drafts: DRAFTS }) });
  const answer = await readDrafts({ input: { draftBundleRef: " bundle-1 ", confirmedRecipientsRef: " list-1 " }, ports });
  assert.deepEqual(calls.reads, [{ objectId: "bundle-1" }, { objectId: "list-1" }]);
  assert.deepEqual(answer, {
    draftBundle: { draftedEmails: DRAFTS.map(withContact) },
    recipients: [
      { name: "", email: "ada@example.com", company: "" },
      { name: "Ben", email: "ben@example.com", company: "" },
    ],
  });
});

// The parent's publish card names who each draft goes to (cinatra-ai/cinatra#3089): one recipient per draft, in draft
// order, with the name, email and company of the APPROVED recipient the draft is for, never the fields the draft step
// wrote. A field the approved recipient does not hold is "".
test("D31 the recipients are the approved recipients, one per draft and in draft order, with their company", async () => {
  const text = { subject: "Idea thirteen", status: "draft" };
  const drafts = [
    { recipientId: "c-3", recipientCompany: 7, recipientEmail: "cy@example.com", body: "Hello Cy", ...text },
    { recipientId: "c-1", recipientName: "Ada", recipientEmail: "ada@example.com", recipientCompany: "Acme", body: "Hello Ada", ...text },
    { recipientId: "c-2", recipientName: "Ben", recipientEmail: "ben@example.com", body: "Hello Ben", ...text },
  ];
  // The approved list is in another order than the drafts, and names more than the drafts do.
  const approved = listOf([
    { contactId: "c-1", name: "Ada", title: "CEO", email: "ada@example.com", accountId: "a-1", accountName: "Acme Corp" },
    { contactId: "c-2", name: "Ben", email: "ben@example.com", accountName: "" },
    { contactId: "c-3", name: "Cy", email: "cy@example.com", accountName: "Cyco" },
  ]);
  const answer = await readOf({ drafts }, approved);
  assert.deepEqual(answer.recipients, [
    { name: "Cy", email: "cy@example.com", company: "Cyco" },
    { name: "Ada", email: "ada@example.com", company: "Acme Corp" },
    { name: "Ben", email: "ben@example.com", company: "" },
  ]);
  // The drafts handed on carry the approved recipient fields too.
  assert.deepEqual(
    answer.draftBundle.draftedEmails.map(({ recipientId, recipientName, recipientEmail, recipientCompany }) => ({ recipientId, recipientName, recipientEmail, recipientCompany })),
    [
      { recipientId: "c-3", recipientName: "Cy", recipientEmail: "cy@example.com", recipientCompany: "Cyco" },
      { recipientId: "c-1", recipientName: "Ada", recipientEmail: "ada@example.com", recipientCompany: "Acme Corp" },
      { recipientId: "c-2", recipientName: "Ben", recipientEmail: "ben@example.com", recipientCompany: undefined },
    ],
  );
  assert.equal(Object.hasOwn(answer.draftBundle.draftedEmails[2], "recipientCompany"), false);
});

test("D2 a bundle that saved its drafts under draftedEmails is read from there first", async () => {
  const { ports } = makePorts({ saved: bundleOf({ draftedEmails: [DRAFTS[1]], drafts: [DRAFTS[0]] }) });
  const answer = await readDrafts({ input: INPUT, ports });
  assert.deepEqual(answer.draftBundle.draftedEmails, [withContact(DRAFTS[1])]);
});

test("D3 each draft keeps only the fields the screen reads and the write-back matches on", async () => {
  const row = {
    recipientId: "c-3",
    recipientEmail: "cy@example.com",
    subject: "Idea three",
    body: "Hello Cy",
    status: "draft",
    followUpDay: 3,
    recipientName: null,
    cinatra_agent_run_id: "run-1",
    internal: { score: 0.4 },
    id: null,
  };
  const { ports } = makePorts({ saved: bundleOf({ drafts: [row] }) });
  const answer = await readDrafts({ input: INPUT, ports });
  assert.deepEqual(answer.draftBundle.draftedEmails, [
    { recipientId: "c-3", contactId: "c-3", recipientEmail: "cy@example.com", subject: "Idea three", body: "Hello Cy", status: "draft", followUpDay: 3 },
  ]);
});

test("D4 a run that names no bundle is refused before any read", async () => {
  for (const input of [{}, { draftBundleRef: "" }, { draftBundleRef: "   " }, { draftBundleRef: 5 }, undefined]) {
    const { ports, calls } = makePorts({ saved: bundleOf({ drafts: DRAFTS }) });
    await assert.rejects(readDrafts({ input, ports }), assertRefusal);
    assert.deepEqual(calls.reads, []);
  }
});

test("D5 a refusal of the port reaches the caller unchanged", async () => {
  const refusal = new Error("extension_tool: objects.read: bundle-1 is not an object of this run or of a run it descends from");
  refusal.name = "ExtensionToolRefusal";
  const { ports } = makePorts({ readError: refusal });
  await assert.rejects(readDrafts({ input: INPUT, ports }), (e) => e === refusal);
});

test("D6 an object that is no draft bundle, or a bundle without drafts, is refused", async () => {
  const cases = [
    null,
    bundleOf({ drafts: DRAFTS }, "@cinatra-ai/campaigns:recipients"),
    bundleOf({ drafts: DRAFTS }, "@cinatra-ai/campaigns:email-followup-bundle"),
    bundleOf([DRAFTS]),
    bundleOf("drafts"),
    bundleOf({ cinatra_agent_run_id: "run-1" }),
    bundleOf({ drafts: [] }),
    bundleOf({ draftedEmails: [] }),
    bundleOf({ drafts: "none" }),
  ];
  for (const saved of cases) {
    const { ports } = makePorts({ saved });
    await assert.rejects(readDrafts({ input: INPUT, ports }), assertRefusal);
  }
});

test("D7 a draft that is not a draft, or names no recipient, is refused with its position", async () => {
  const cases = [
    [[DRAFTS[0], "text"], /Draft 2 /],
    [[DRAFTS[0], null], /Draft 2 /],
    [[["a"]], /Draft 1 /],
    [[{ subject: "No one", body: "Hello" }], /Draft 1 /],
    [[DRAFTS[0], { recipientEmail: "  ", subject: "Blank", body: "Hello" }], /Draft 2 /],
  ];
  for (const [drafts, position] of cases) {
    const { ports } = makePorts({ saved: bundleOf({ drafts }) });
    await assert.rejects(readDrafts({ input: INPUT, ports }), (e) => assertRefusal(e) && position.test(e.message));
  }
});

test("D8 a followUpDay that is not a finite number is not handed on", async () => {
  const rowOf = (i) => ({ recipientId: `c-${i}`, recipientEmail: `dee${i}@example.com`, subject: "Idea four", body: `Hello Dee ${i}` });
  const days = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "3", null, true];
  const { ports } = makePorts({ saved: bundleOf({ drafts: days.map((followUpDay, i) => ({ ...rowOf(i), followUpDay })) }) });
  const answer = await readDrafts({ input: INPUT, ports });
  assert.deepEqual(answer.draftBundle.draftedEmails, days.map((_, i) => withContact(rowOf(i))));
});

test("D9 a draftedEmails that is not a list leaves the drafts to be read from drafts", async () => {
  for (const draftedEmails of ["Idea one", { 0: DRAFTS[0] }, null, 2]) {
    const { ports } = makePorts({ saved: bundleOf({ draftedEmails, drafts: DRAFTS }) });
    const answer = await readDrafts({ input: INPUT, ports });
    assert.deepEqual(answer.draftBundle.draftedEmails, DRAFTS.map(withContact));
  }
});

// The screen reads `draftedEmails ?? drafts`, so an empty draftedEmails list
// draws no draft there either: the module does not fill it from drafts.
test("D10 an empty draftedEmails list is not filled from drafts: the bundle holds no drafts to review", async () => {
  const { ports } = makePorts({ saved: bundleOf({ draftedEmails: [], drafts: DRAFTS }) });
  await assert.rejects(
    readDrafts({ input: INPUT, ports }),
    (e) => assertRefusal(e) && /holds no drafts to review/.test(e.message),
  );
});

// The saved object reaches the checks as the JSON the host's objects_read answers: data that is null, or a date (a
// string in JSON), is no draft bundle; an object read from storage has no prototype, getter or setter a check could
// see, so the module's checks of those (its cases D11 to D19 on class instances, prototypes and accessors) have no
// input left to refuse.
test("D11 saved data that is null or a date is no draft bundle", async () => {
  for (const data of [null, new Date(0), "drafts", 7]) {
    const { ports } = makePorts({ saved: bundleOf(data) });
    await assert.rejects(
      readDrafts({ input: INPUT, ports }),
      (e) => assertRefusal(e) && /is not an email draft bundle/.test(e.message),
    );
  }
  // An object with a null prototype is a plain object, and it is read.
  const { ports } = makePorts({ saved: bundleOf(Object.assign(Object.create(null), { drafts: DRAFTS })) });
  const answer = await readDrafts({ input: INPUT, ports });
  assert.deepEqual(answer.draftBundle.draftedEmails, DRAFTS.map(withContact));
});

// A draft's own id is not a contact: a draft that names no contact (contactId or recipientId) is for no approved recipient.
test("D12 a draft that names its recipient only by its own id is for no approved recipient and is refused", async () => {
  const row = { id: "d-9", subject: "Idea five", body: "Hello" };
  await assert.rejects(
    readOf({ drafts: [row] }, listOf([{ contactId: "d-9", name: "Dee", email: "dee@example.com" }])),
    refused(/^Draft 1 of this run names no recipient/),
  );
});

test("D13 a draft that names its recipient only by recipientId is handed on", async () => {
  const row = { recipientId: "c-9", subject: "Idea six", body: "Hello" };
  const { ports } = makePorts({ saved: bundleOf({ drafts: [row] }) });
  const answer = await readDrafts({ input: INPUT, ports });
  assert.deepEqual(answer.draftBundle.draftedEmails, [withContact(row)]);
});

test("D14 a draft with no email and no contact names no recipient", async () => {
  const cases = [
    { id: "d-7", subject: "Idea seven", body: "Hello" },
    { id: "  ", recipientId: "", subject: "Idea seven", body: "Hello" },
    { recipientId: " ", contactId: "", subject: "Idea seven", body: "Hello" },
    { recipientId: 12, subject: "Idea seven", body: "Hello" },
  ];
  for (const row of cases) {
    const { ports } = makePorts({ saved: bundleOf({ drafts: [row] }) });
    await assert.rejects(
      readDrafts({ input: INPUT, ports }),
      (e) => assertRefusal(e) && /^Draft 1 of this run names no recipient/.test(e.message),
    );
  }
});

const refused = (pattern) => (e) => assertRefusal(e) && pattern.test(e.message);
const readOf = async (data, approved) => {
  const { ports } = makePorts({ saved: bundleOf(data), approved });
  return readDrafts({ input: INPUT, ports });
};

test("D20 a draft whose subject or body is not text is refused with its position", async () => {
  const base = { recipientEmail: "fay@example.com" };
  const cases = [
    { ...base, subject: 7, body: "Hello" },
    { ...base, subject: "Idea eight", body: { text: "hello" } },
    { ...base, subject: null, body: "Hello" },
    { ...base, body: "Hello" },
    { ...base, subject: "Idea eight" },
  ];
  for (const row of cases) {
    await assert.rejects(readOf({ drafts: [DRAFTS[0], row] }), refused(/^Draft 2 of this run has a subject or a body that is not text/));
  }
  // An empty body is text: the filing takes it as one body. An empty subject is not: it is the filed body's title.
  const emptyBody = { ...base, recipientId: "c-8", subject: "Idea eight", body: "" };
  const answer = await readOf({ drafts: [emptyBody] });
  assert.deepEqual(answer.draftBundle.draftedEmails, [withContact(emptyBody)]);
});

test("D21 two drafts that the review would show under one id, or that name one recipient email, are refused", async () => {
  const text = { subject: "Idea nine", body: "Hello" };
  // The second draft of each pair has a body of its own, so that only its key or its email can refuse the pair.
  const other = { subject: "Idea nine", body: "Hello again" };
  const cases = [
    [{ recipientId: "c-1", recipientEmail: "shared@example.com", ...text }, { recipientId: "c-2", recipientEmail: "shared@example.com", ...other, subject: "Second" }],
    [{ id: "x@example.com", recipientId: "c-1", recipientEmail: "gil@example.com", ...text }, { recipientId: "x@example.com", recipientEmail: "ivy@example.com", ...other }],
    [{ id: "d-1", recipientId: "c-1", ...text }, { id: "d-1", recipientId: "c-2", ...other }],
    [{ recipientId: "c-1", recipientEmail: "hal@example.com", ...text }, { id: "d-2", recipientId: "c-2", recipientEmail: "hal@example.com", ...other }],
  ];
  for (const drafts of cases) {
    await assert.rejects(readOf({ drafts }), refused(/^Drafts 1 and 2 of this run /));
  }
  // Distinct ids with distinct emails pass, whichever field names each one.
  const distinct = [{ id: "d-1", recipientId: "c-1", recipientEmail: "kim@example.com", ...text }, { recipientId: "d-2", ...other }, { recipientId: "c-3", recipientEmail: "lea@example.com", ...text, body: "Hello third" }];
  const answer = await readOf({ drafts: distinct });
  assert.deepEqual(answer.draftBundle.draftedEmails, distinct.map(withContact));
});

test("D22 a draft that the review would show under the id __proto__ is refused", async () => {
  for (const row of [
    { id: "__proto__", recipientId: "c-1", recipientEmail: "max@example.com", subject: "Idea ten", body: "Hello" },
    { recipientId: "__proto__", subject: "Idea ten", body: "Hello" },
  ]) {
    await assert.rejects(readOf({ drafts: [row] }), refused(/^Draft 1 of this run has the id __proto__/));
  }
});

// The write-back edits the first list among draftedEmails, sequence, followups, drafts and confirmedRecipients that the
// bundle holds; the review shows draftedEmails or drafts. A bundle where those two differ shows one list and edits another.
test("D23 a bundle whose write-back would edit another list than the one the review shows is refused", async () => {
  for (const data of [
    { sequence: [DRAFTS[0]], drafts: DRAFTS },
    { followups: [], drafts: DRAFTS },
    { draftedEmails: "none", sequence: [DRAFTS[1]], drafts: DRAFTS },
  ]) {
    await assert.rejects(readOf(data), refused(/keeps its drafts in a list the drafts review does not show/));
  }
  // A list after drafts in that order is not the write-back's: the drafts are read.
  const answer = await readOf({ drafts: DRAFTS, confirmedRecipients: [{ email: "ada@example.com" }] });
  assert.deepEqual(answer.draftBundle.draftedEmails, DRAFTS.map(withContact));
});

test("D24 an unexpected failure of the read reaches the caller unchanged", async () => {
  const failure = new TypeError("the store did not answer");
  const { ports } = makePorts({ readError: failure });
  await assert.rejects(readDrafts({ input: INPUT, ports }), (e) => e === failure);
});

// The write-back keys a saved row by `id ?? recipientId` when that is non-empty text, else by its email; the screen keys the
// handed draft by its id first. A draft whose id is present (not null) but empty or not text is keyed otherwise on the two
// sides: without an email, its edit is dropped (an empty id) or matches no row (an id that is not text), and the write-back
// answers 422. Such an id is refused also when the draft names an email that the write-back could match: one plain rule.
test("D25 a draft whose id is present but empty or not text is refused with its position", async () => {
  const text = { subject: "Idea eleven", body: "Hello" };
  const cases = [
    { id: "", recipientId: "r-1", ...text },
    { id: 7, recipientId: "r-1", ...text },
    { id: "", recipientEmail: "nia@example.com", ...text },
    { id: 7, recipientEmail: "nia@example.com", ...text },
    { id: false, recipientId: "r-1", ...text },
    { id: { value: "d-1" }, recipientId: "r-1", ...text },
    { id: ["d-1"], recipientEmail: "nia@example.com", ...text },
  ];
  for (const row of cases) {
    await assert.rejects(readOf({ drafts: [DRAFTS[0], row] }), refused(/^Draft 2 of this run has an id that is empty or not text/));
  }
  // A null id is no id on either side: the draft is handed on under its recipientId, without the id.
  const answer = await readOf({ drafts: [{ id: null, recipientId: "r-1", ...text }] });
  assert.deepEqual(answer.draftBundle.draftedEmails, [withContact({ recipientId: "r-1", ...text })]);
});

// The filing step files at most 50 bodies in one call (MAX_MATERIALIZE_LIST_MEMBERS of the platform's
// artifact-materialize-shaper.ts), one per draft. A bundle of more drafts would pass the read and be refused at the
// filing, with the platform's error and after the run's work, so the read refuses it by its count.
test("D26 a bundle of more drafts than the filing takes (50) is refused with the limit and the count", async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: `d-${i + 1}`, recipientId: `c-${i + 1}`, subject: `Idea ${i + 1}`, body: `Hello ${i + 1}` }));
  await assert.rejects(readOf({ drafts: many(51) }), refused(/^The saved draft bundle of this run holds 51 drafts, more than the 50 /));
  await assert.rejects(readOf({ draftedEmails: many(2500) }), refused(/ holds 2500 drafts, more than the 50 /));
  // Exactly 50 drafts pass, each as saved.
  const answer = await readOf({ drafts: many(50) });
  assert.equal(answer.draftBundle.draftedEmails.length, 50);
  assert.deepEqual(answer.draftBundle.draftedEmails[49], withContact({ id: "d-50", recipientId: "c-50", subject: "Idea 50", body: "Hello 50" }));
});

// The filing titles each body by its draft's subject, and the platform refuses a blank title (the check is a trim).
test("D32 a draft with a blank subject is refused with its position", async () => {
  for (const subject of ["", "   ", "\t\n", "\u00a0\ufeff"]) {
    await assert.rejects(
      readOf({ drafts: [DRAFTS[0], { recipientEmail: "fay@example.com", subject, body: "Hello Fay" }] }),
      refused(/^Draft 2 of this run has a blank subject, so the filing of its body is not possible/),
    );
  }
  // A subject with text around its spaces is a title, as the platform trims it.
  const padded = { recipientId: "c-6", recipientEmail: "fay@example.com", subject: "  Idea  ", body: "Hello Fay" };
  assert.deepEqual((await readOf({ drafts: [padded] })).draftBundle.draftedEmails, [withContact(padded)]);
});

// The platform stores each body as UTF-8 bytes and refuses two bodies with the same bytes. A person has to change one
// of the two drafts, so the refusal names both.
test("D33 two drafts with the same body are refused, naming both drafts and their recipients", async () => {
  const drafts = [
    { id: "d-1", recipientId: "c-1", recipientName: "Ada", recipientEmail: "ada@example.com", subject: "One", body: "Same text" },
    { id: "d-2", recipientId: "c-2", recipientEmail: "ben@example.com", subject: "Two", body: "Other text" },
    { id: "d-3", recipientId: "c-3", recipientName: "Cy", recipientEmail: "cy@example.com", subject: "Three", body: "Same text" },
  ];
  await assert.rejects(
    readOf({ drafts }),
    (error) => {
      assertRefusal(error);
      assert.match(error.message, /^Drafts 1 and 3 of this run have the same body, so the filing would make them one email body: /);
      // Both recipients are named by their approved labels: the name, else the approved address.
      assert.match(error.message, /: Ada and Cy\. Change the body of one of them\.$/);
      assert.ok(!error.message.includes("ben@example.com"));
      return true;
    },
  );
  // The empty body is a body: two of them are the same body.
  await assert.rejects(
    readOf({ drafts: [{ id: "a", recipientId: "c-a", subject: "A", body: "" }, { id: "b", recipientId: "c-b", subject: "B", body: "" }] }),
    refused(/^Drafts 1 and 2 of this run have the same body/),
  );
  // The same subject is no collision: the title is not the key.
  const answer = await readOf({ drafts: [{ id: "a", recipientId: "c-a", subject: "Same", body: "One" }, { id: "b", recipientId: "c-b", subject: "Same", body: "Two" }] });
  assert.equal(answer.draftBundle.draftedEmails.length, 2);
});

// The comparison is of UTF-8 bytes, as the platform's: a leading byte order mark is a byte sequence of its own, and an
// unpaired surrogate is written as U+FFFD, so it has the bytes of that character.
test("D34 bodies differing only by a leading byte order mark are two bodies", async () => {
  const drafts = [
    { id: "a", recipientId: "c-a", subject: "A", body: "Hello" },
    { id: "b", recipientId: "c-b", subject: "B", body: "\ufeffHello" },
  ];
  assert.equal((await readOf({ drafts })).draftBundle.draftedEmails.length, 2);
});

// Strings are compared as code points, which for text Postgres can store is a comparison of UTF-8 bytes. The object's
// data is a jsonb column, which refuses an unpaired surrogate, so a body holding one is never read; if one reached the
// read, the jq extract step could not parse it and the run fails before anything is filed.
test("D35 equal bodies are refused, and a body with an unpaired surrogate fails the run before the filing", async () => {
  await assert.rejects(
    readOf({ drafts: [{ id: "a", recipientId: "c-a", subject: "A", body: "a\ufffdb" }, { id: "b", recipientId: "c-b", subject: "B", body: "a\ufffdb" }] }),
    refused(/^Drafts 1 and 2 of this run have the same body/),
  );
  for (const [first, second] of [["a\ud800b", "a\udc00b"], ["a\ud800b", "a\ufffdb"], ["a\ud800b", "other"]]) {
    await assert.rejects(
      readOf({ drafts: [{ id: "a", recipientId: "c-a", subject: "A", body: first }, { id: "b", recipientId: "c-b", subject: "B", body: second }] }),
      (e) => assertRefusal(e),
    );
  }
});

// The binding to the approved recipient list - cinatra-ai/cinatra#3089. The draft step writes each draft's recipient
// fields itself; only the approved list says who the run may write to. Each draft is bound, by its contact (contactId,
// else recipientId, as the host's send reads it), to exactly one approved recipient, and every approved recipient has
// exactly one draft. The recipient fields handed on are the approved recipient's.
const APPROVED = listOf([
  { contactId: "c-1", name: "Ada Lopez", email: "ada@example.com", accountName: "Acme" },
  { contactId: "c-2", name: "Ben Ito", email: "ben@example.com", accountName: "Bento" },
]);
const BOUND = [
  { id: "d-1", recipientId: "c-1", recipientName: "Ada Lopez", recipientEmail: "ada@example.com", recipientCompany: "Acme", subject: "One", body: "Hello Ada", status: "draft" },
  { id: "d-2", recipientId: "c-2", recipientName: "Ben Ito", recipientEmail: "ben@example.com", recipientCompany: "Bento", subject: "Two", body: "Hello Ben", status: "draft" },
];

test("B1 a draft for an approved recipient with another email address is refused, naming the recipient and the field", async () => {
  const drafts = [BOUND[0], { ...BOUND[1], recipientEmail: "mallory@evil.example" }];
  await assert.rejects(readOf({ drafts }, APPROVED), (error) => {
    assertRefusal(error);
    assert.match(error.message, /^Draft 2 of this run, for Ben Ito, has a recipient email that is not the approved recipient's/);
    assert.ok(!error.message.includes("mallory@evil.example"), "the refusal repeats the address nobody approved");
    return true;
  });
  // An empty address for an approved recipient who has one is another address too: the send reads the draft's own.
  await assert.rejects(readOf({ drafts: [BOUND[0], { ...BOUND[1], recipientEmail: "" }] }, APPROVED), refused(/^Draft 2 .* recipient email /));
  // The same address in other letter case or with spaces around it is the approved address; the approved spelling is handed on.
  const answer = await readOf({ drafts: [{ ...BOUND[0], recipientEmail: " ADA@Example.com " }, BOUND[1]] }, APPROVED);
  assert.equal(answer.recipients[0].email, "ada@example.com");
  assert.equal(answer.draftBundle.draftedEmails[0].recipientEmail, "ada@example.com");
});

test("B2 a draft whose recipient is not on the approved list is refused, naming the recipient", async () => {
  const drafts = [BOUND[0], { ...BOUND[1], recipientId: "c-9" }];
  await assert.rejects(readOf({ drafts }, APPROVED), refused(/^Draft 2 of this run is for a contact that is not on the approved recipient list\./));
  // The contact the host's send reads is contactId before recipientId: a contactId that is not approved is refused too.
  await assert.rejects(
    readOf({ drafts: [BOUND[0], { ...BOUND[1], contactId: "c-9" }] }, APPROVED),
    refused(/^Draft 2 of this run names two different contacts/),
  );
  await assert.rejects(
    readOf({ drafts: [BOUND[0], { ...BOUND[1], recipientId: undefined, contactId: "c-9" }] }, APPROVED),
    refused(/^Draft 2 of this run is for a contact that is not on the approved recipient list\./),
  );
});

test("B3 two drafts for one approved recipient are refused, naming the recipient", async () => {
  // The two drafts have their own ids, so the review could show both; both are for contact c-1.
  const drafts = [BOUND[0], { ...BOUND[1], recipientId: " c-1", recipientName: "Ada Lopez", recipientEmail: "ada2@example.com" }];
  await assert.rejects(readOf({ drafts }, APPROVED), refused(/^Drafts 1 and 2 of this run are both for Ada Lopez/));
  const sameEmail = [BOUND[0], { ...BOUND[1], recipientId: "c-1", recipientName: "Ada Lopez", recipientEmail: "ada@example.com" }];
  await assert.rejects(readOf({ drafts: sameEmail }, APPROVED), refused(/^Drafts 1 and 2 of this run are both for Ada Lopez/));
});

test("B4 an approved recipient without a draft is refused, naming the recipient", async () => {
  await assert.rejects(readOf({ drafts: [BOUND[1]] }, APPROVED), refused(/^The approved recipient Ada Lopez has no draft in this run/));
  // A contact the list names twice is one approved recipient: one draft for it is enough.
  const twice = listOf([...APPROVED.data.confirmedRecipients, { contactId: "c-1", name: "Ada Lopez", email: "ada@example.com" }]);
  assert.equal((await readOf({ drafts: BOUND }, twice)).recipients.length, 2);
});

test("B4b an approved recipient without an email address needs no draft, and a draft for one is refused", async () => {
  const [ada, ben] = APPROVED.data.confirmedRecipients;
  for (const email of ["", "  ", null, undefined]) {
    const approved = listOf([{ ...ada, email }, ben]);
    const answer = await readOf({ drafts: [BOUND[1]] }, approved);
    assert.deepEqual(answer.recipients, [{ name: "Ben Ito", email: "ben@example.com", company: "Bento" }]);
    await assert.rejects(
      readOf({ drafts: [{ ...BOUND[0], recipientEmail: "" }, BOUND[1]] }, approved),
      refused(/^Draft 1 of this run is for Ada Lopez, who has no email address: write no draft for a recipient without one\.$/),
    );
  }
});

test("B4c a row after one without an email address keeps its own position in the refusal", async () => {
  const [ada, ben] = APPROVED.data.confirmedRecipients;
  const silent = { ...ada, email: "" };
  for (const [row, pattern] of [
    ["c-9", /^Approved recipient 3 of this run names no contact/],
    [{ name: "Cy", email: "cy@example.com" }, /^Approved recipient 3 of this run names no contact/],
    [{ contactId: "c".repeat(513), email: "cy@example.com" }, /^Approved recipient 3 of this run has a contact id/],
  ]) {
    await assert.rejects(readOf({ drafts: [BOUND[1]] }, listOf([silent, ben, row])), refused(pattern));
  }
});

test("B5 a draft whose recipient name is not the approved recipient's is refused, naming the recipient and the field", async () => {
  await assert.rejects(
    readOf({ drafts: [{ ...BOUND[0], recipientName: "Eve" }, BOUND[1]] }, APPROVED),
    refused(/^Draft 1 of this run, for Ada Lopez, has a recipient name that is not the approved recipient's/),
  );
  // White space around and inside the name is not part of it.
  const answer = await readOf({ drafts: [{ ...BOUND[0], recipientName: "  Ada   Lopez " }, BOUND[1]] }, APPROVED);
  assert.equal(answer.recipients[0].name, "Ada Lopez");
});

test("B6 the recipients and the drafts' recipient fields are the approved records, in draft order", async () => {
  // The draft step left out the name and wrote another company: the approved record fills the name and wins the company.
  const drafts = [
    { ...BOUND[1], recipientName: undefined, recipientCompany: "Ben's own company" },
    BOUND[0],
  ];
  const answer = await readOf({ drafts }, APPROVED);
  assert.deepEqual(answer.recipients, [
    { name: "Ben Ito", email: "ben@example.com", company: "Bento" },
    { name: "Ada Lopez", email: "ada@example.com", company: "Acme" },
  ]);
  assert.deepEqual(answer.draftBundle.draftedEmails, [{ ...BOUND[1], recipientName: "Ben Ito" }, BOUND[0]].map(withContact));
  // A name the list gives as first and last name is joined; a company the list gives as company is taken.
  const split = listOf([
    { contactId: "c-1", firstName: "Ada", lastName: "Lopez", email: "ada@example.com", company: "Acme" },
    { contactId: "c-2", name: "Ben Ito", recipientEmail: "ben@example.com", companyName: "Bento" },
  ]);
  assert.deepEqual((await readOf({ drafts: BOUND }, split)).recipients, [
    { name: "Ada Lopez", email: "ada@example.com", company: "Acme" },
    { name: "Ben Ito", email: "ben@example.com", company: "Bento" },
  ]);
});

test("B7 a run without an approved recipient list, or with a list that is not one, is refused before anything is handed on", async () => {
  for (const confirmedRecipientsRef of [undefined, "", "  ", 4]) {
    const { ports } = makePorts({ saved: bundleOf({ drafts: BOUND }), approved: APPROVED });
    await assert.rejects(
      readDrafts({ input: { draftBundleRef: "bundle-1", confirmedRecipientsRef }, ports }),
      refused(/^The run names no approved recipient list/),
    );
  }
  const notALists = [
    null,
    listOf(APPROVED.data.confirmedRecipients, BUNDLE),
    { objectId: "list-1", type: LIST, data: { confirmedRecipients: "c-1" } },
    { objectId: "list-1", type: LIST, data: null },
  ];
  for (const approved of notALists) {
    await assert.rejects(readOf({ drafts: BOUND }, approved), refused(/^The approved recipient list of this run is not a recipient list/));
  }
  // A row that is not a recipient, or names no contact, cannot be bound to a draft.
  for (const row of ["c-2", null, { name: "Ben Ito", email: "ben@example.com" }, { contactId: " ", name: "Ben Ito", email: "ben@example.com" }]) {
    await assert.rejects(
      readOf({ drafts: BOUND }, listOf([APPROVED.data.confirmedRecipients[0], row])),
      refused(/^Approved recipient 2 of this run /),
    );
  }
});

// A refusal never repeats a recipient field a draft wrote until it has been checked against the approved record: the
// bindings come first, and every later message names a recipient by its approved record.
test("B8 two equal bodies, one of them for an unapproved address, are refused by the binding, never repeating the address", async () => {
  const evil = "mallory@evil.example";
  const same = "Hello there";
  // The draft for an approved contact that wrote another address.
  const otherAddress = [{ ...BOUND[0], body: same }, { ...BOUND[1], recipientEmail: evil, body: same }];
  await assert.rejects(readOf({ drafts: otherAddress }, APPROVED), (error) => {
    assertRefusal(error);
    assert.match(error.message, /^Draft 2 of this run, for Ben Ito, has a recipient email that is not the approved recipient's/);
    assert.ok(!error.message.includes(evil));
    return true;
  });
  // The draft for a contact that is not on the list, with the address in its fields.
  const otherContact = [{ ...BOUND[0], body: same }, { ...BOUND[1], recipientId: "c-9", recipientEmail: evil, body: same }];
  await assert.rejects(readOf({ drafts: otherContact }, APPROVED), (error) => {
    assertRefusal(error);
    assert.match(error.message, /^Draft 2 of this run is for a contact that is not on the approved recipient list/);
    assert.ok(!error.message.includes(evil) && !error.message.includes("c-9"));
    return true;
  });
});

test("B9 two equal bodies of two approved recipients are refused naming both by their approved labels", async () => {
  const approved = listOf([
    { contactId: "c-1", name: "Ada Lopez", email: "ada@example.com" },
    { contactId: "c-2", name: "", email: "ben@example.com" },
  ]);
  const drafts = [
    { id: "d-1", recipientId: "c-1", recipientName: "  Ada   Lopez ", recipientEmail: " ADA@Example.com ", subject: "One", body: "Same" },
    { id: "d-2", recipientId: "c-2", recipientEmail: " BEN@EXAMPLE.COM", subject: "Two", body: "Same" },
  ];
  await assert.rejects(readOf({ drafts }, approved), refused(/^Drafts 1 and 2 of this run have the same body, .*: Ada Lopez and ben@example\.com\. Change the body of one of them\.$/));
});

test("B10 no refusal of the tool repeats a recipient field of a draft that the approved record did not confirm", async () => {
  const address = "zz-marker-address@evil.example";
  const name = "ZZ Marker Name";
  const company = "ZZ Marker Company";
  const markers = [address, name, company, "zz-marker-contact"];
  const written = { recipientEmail: address, recipientName: name, recipientCompany: company };
  const text = (n) => ({ subject: `Subject ${n}`, body: `Body ${n}` });
  const ada = { contactId: "c-1", name: "Ada Lopez", email: "ada@example.com", accountName: "Acme" };
  const ben = { contactId: "c-2", name: "Ben Ito", email: "ben@example.com", accountName: "Bento" };
  const adaDraft = { id: "d-1", recipientId: "c-1", recipientName: "Ada Lopez", recipientEmail: "ada@example.com", ...text(1) };
  const scenarios = {
    "not a draft": [{ drafts: [adaDraft, "text"] }, [ada, ben]],
    "id that is no text": [{ drafts: [adaDraft, { id: 7, recipientId: "c-2", ...written, ...text(2) }] }, [ada, ben]],
    "subject that is no text": [{ drafts: [adaDraft, { recipientId: "c-2", ...written, subject: 4, body: "x" }] }, [ada, ben]],
    "blank subject": [{ drafts: [adaDraft, { recipientId: "c-2", ...written, subject: " ", body: "x" }] }, [ada, ben]],
    "no contact": [{ drafts: [adaDraft, { id: "d-2", ...written, ...text(2) }] }, [ada, ben]],
    "two contacts": [{ drafts: [adaDraft, { recipientId: "c-2", contactId: "zz-marker-contact", ...written, ...text(2) }] }, [ada, ben]],
    "contact not approved": [{ drafts: [adaDraft, { recipientId: "zz-marker-contact", ...written, ...text(2) }] }, [ada, ben]],
    "contactId not approved": [{ drafts: [adaDraft, { contactId: "zz-marker-contact", ...written, ...text(2) }] }, [ada, ben]],
    "contact twice": [{ drafts: [adaDraft, { recipientId: "c-1", ...written, ...text(2) }] }, [ada, ben]],
    "address not approved": [{ drafts: [adaDraft, { recipientId: "c-2", ...written, recipientName: "Ben Ito", ...text(2) }] }, [ada, ben]],
    "name not approved": [{ drafts: [adaDraft, { recipientId: "c-2", ...written, recipientEmail: "ben@example.com", ...text(2) }] }, [ada, ben]],
    "no draft for an approved recipient": [{ drafts: [adaDraft] }, [ada, ben]],
    "equal bodies, address not approved": [{ drafts: [adaDraft, { recipientId: "c-2", ...written, subject: "S", body: adaDraft.body }] }, [ada, ben]],
    "equal bodies, contact not approved": [{ drafts: [adaDraft, { recipientId: "zz-marker-contact", ...written, subject: "S", body: adaDraft.body }] }, [ada, ben]],
    "equal bodies of approved recipients": [
      { drafts: [{ ...adaDraft, recipientCompany: company }, { id: "d-2", recipientId: "c-2", recipientName: "Ben Ito", recipientEmail: "ben@example.com", recipientCompany: company, subject: "S", body: adaDraft.body }] },
      [ada, ben],
    ],
    "one id": [{ drafts: [{ ...adaDraft, recipientCompany: company }, { id: "d-1", recipientId: "c-2", recipientName: "Ben Ito", recipientEmail: "ben@example.com", recipientCompany: company, ...text(2) }] }, [ada, ben]],
    "one email": [
      { drafts: [{ ...adaDraft, recipientCompany: company }, { id: "d-2", recipientId: "c-2", recipientName: "Ben Ito", recipientEmail: "ada@example.com", recipientCompany: company, ...text(2) }] },
      [ada, { ...ben, email: "ada@example.com" }],
    ],
    "the id __proto__": [{ drafts: [{ ...adaDraft, id: "__proto__", recipientCompany: company }, { id: "d-2", recipientId: "c-2", recipientName: "Ben Ito", recipientEmail: "ben@example.com", ...text(2) }] }, [ada, ben]],
  };
  for (const [what, [data, rows]] of Object.entries(scenarios)) {
    await assert.rejects(readOf(data, listOf(rows)), (error) => {
      assertRefusal(error);
      for (const marker of markers) assert.ok(!error.message.includes(marker), `${what}: the refusal repeats ${marker}`);
      return true;
    }, what);
  }
  // A draft that is accepted hands on none of the recipient fields it wrote that the approved record can replace.
  const accepted = await readOf(
    { drafts: [{ ...adaDraft, recipientId: " c-1 ", recipientCompany: company }, { id: "d-2", recipientId: "c-2", recipientEmail: "BEN@example.com", recipientName: "Ben  Ito", recipientCompany: company, ...text(2) }] },
    listOf([ada, ben]),
  );
  const handedOn = JSON.stringify(accepted);
  for (const marker of markers) assert.ok(!handedOn.includes(marker), `the output repeats ${marker}`);
  assert.ok(!handedOn.includes("BEN@example.com") && !handedOn.includes("Ben  Ito") && !handedOn.includes(" c-1 "));
});

// A draft's contact is its contactId, else its recipientId (trimmed), as the host's send reads it: one definition for the
// binding and for what is handed on.
test("B11 a draft that names its contact by contactId only, by recipientId only, or by both equal is accepted and bound", async () => {
  const text = (n) => ({ subject: `Subject ${n}`, body: `Body ${n}`, status: "draft" });
  const approved = listOf([
    { contactId: "c-1", name: "Ada Lopez", email: "ada@example.com", accountName: "Acme" },
    { contactId: "c-2", name: "Ben Ito", email: "ben@example.com", accountName: "Bento" },
    { contactId: "c-3", name: "Cy Oz", email: "cy@example.com", accountName: "Cyco" },
  ]);
  const drafts = [
    { contactId: " c-1 ", recipientEmail: "ada@example.com", ...text(1) },
    { recipientId: "c-2", ...text(2) },
    { contactId: "c-3", recipientId: " c-3", recipientName: "Cy Oz", ...text(3) },
  ];
  const answer = await readOf({ drafts }, approved);
  assert.deepEqual(answer.recipients, [
    { name: "Ada Lopez", email: "ada@example.com", company: "Acme" },
    { name: "Ben Ito", email: "ben@example.com", company: "Bento" },
    { name: "Cy Oz", email: "cy@example.com", company: "Cyco" },
  ]);
  // Whichever field the draft wrote, the draft handed on carries its contact as recipientId, so that the screen keys it
  // and the send finds the same person; the approved recipient fields fill in.
  assert.deepEqual(
    answer.draftBundle.draftedEmails.map((draft) => [draft.recipientId, draft.recipientName, draft.recipientEmail]),
    [["c-1", "Ada Lopez", "ada@example.com"], ["c-2", "Ben Ito", "ben@example.com"], ["c-3", "Cy Oz", "cy@example.com"]],
  );
});

// One comparable form of a name serves both sides, whatever fields the approved name was built from.
test("B13 an approved name with repeated inner white space, from one field or from two, matches the draft's normally spaced name", async () => {
  const text = (n) => ({ subject: `Subject ${n}`, body: `Body ${n}`, status: "draft" });
  const approved = listOf([
    { contactId: "c-1", firstName: "Ada   Maria", lastName: " Lopez ", email: "ada@example.com", accountName: "Acme" },
    { contactId: "c-2", name: "Ben \t  Ito", email: "ben@example.com", accountName: "Bento" },
    { contactId: "c-3", firstName: "Cy", lastName: "", email: "cy@example.com", accountName: "Cyco" },
  ]);
  const drafts = [
    { recipientId: "c-1", recipientName: "Ada Maria Lopez", ...text(1) },
    { recipientId: "c-2", recipientName: " Ben   Ito", ...text(2) },
    { recipientId: "c-3", recipientName: "Cy", ...text(3) },
  ];
  const answer = await readOf({ drafts }, approved);
  // The name handed on is the approved name as one clean line.
  assert.deepEqual(answer.recipients.map((recipient) => recipient.name), ["Ada Maria Lopez", "Ben Ito", "Cy"]);
  assert.deepEqual(answer.draftBundle.draftedEmails.map((draft) => draft.recipientName), ["Ada Maria Lopez", "Ben Ito", "Cy"]);
  // A truly different name is still refused.
  for (const other of ["Ada Lopez", "Ada Maria  Lopes", "Ada Marialopez"]) {
    await assert.rejects(
      readOf({ drafts: [{ recipientId: "c-1", recipientName: other, ...text(1) }, drafts[1], drafts[2]] }, approved),
      refused(/^Draft 1 of this run, for Ada Maria Lopez, has a recipient name that is not the approved recipient's\.$/),
    );
  }
});

test("B14 a draft that wrote a padded contact is bound and handed on under exactly the approved contact", async () => {
  const text = (n) => ({ subject: `Subject ${n}`, body: `Body ${n}`, status: "draft" });
  const approved = listOf([
    { contactId: " c-1 ", name: "Ada Lopez", email: "ada@example.com", accountName: "Acme" },
    { contactId: "c-2", name: "Ben Ito", email: "ben@example.com", accountName: "Bento" },
    { contactId: "c-3", name: "Cy Oz", email: "cy@example.com", accountName: "Cyco" },
  ]);
  const drafts = [
    { recipientId: " c-1", ...text(1) },
    { recipientId: "c-2 ", contactId: "c-2", ...text(2) },
    { recipientId: " c-3 ", contactId: "\tc-3", ...text(3) },
  ];
  const answer = await readOf({ drafts }, approved);
  assert.deepEqual(answer.draftBundle.draftedEmails.map((draft) => draft.recipientId), ["c-1", "c-2", "c-3"]);
  // The output carries the approved contact, exactly, as contactId too: no padded contactId of the draft survives.
  assert.deepEqual(answer.draftBundle.draftedEmails.map((draft) => draft.contactId), ["c-1", "c-2", "c-3"]);
});

test("B15 the recipient fields of a bound draft are exactly the approved record's, whatever the draft wrote", async () => {
  const approved = listOf([
    { contactId: "c-1", firstName: "Ada", lastName: "Lopez", email: " Ada@Example.com ", accountName: " Acme " },
    { contactId: "c-2", name: "Ben Ito", email: "ben@example.com", company: "Bento" },
  ]);
  const drafts = [
    {
      id: "d-1", recipientId: " c-1 ", recipientName: "  Ada   Lopez ", recipientEmail: " ADA@EXAMPLE.COM ", recipientCompany: "Other Co",
      subject: " Kept subject ", body: "Kept  body\n", status: "draft", followUpDay: 3,
    },
    { id: "d-2", recipientId: "c-2", recipientName: "Ben\tIto", recipientEmail: "BEN@example.com", recipientCompany: "BENTO", subject: "Two", body: "Two body", status: "reviewed" },
  ];
  const answer = await readOf({ drafts }, approved);
  assert.deepEqual(answer.draftBundle.draftedEmails, [
    {
      id: "d-1", recipientId: "c-1", contactId: "c-1", recipientName: "Ada Lopez", recipientEmail: "Ada@Example.com", recipientCompany: "Acme",
      subject: " Kept subject ", body: "Kept  body\n", status: "draft", followUpDay: 3,
    },
    { id: "d-2", recipientId: "c-2", contactId: "c-2", recipientName: "Ben Ito", recipientEmail: "ben@example.com", recipientCompany: "Bento", subject: "Two", body: "Two body", status: "reviewed" },
  ]);
  assert.deepEqual(answer.recipients, [
    { name: "Ada Lopez", email: "Ada@Example.com", company: "Acme" },
    { name: "Ben Ito", email: "ben@example.com", company: "Bento" },
  ]);
});

test("B12 a draft that names two different contacts, or none, is refused with its position", async () => {
  const text = { subject: "Subject", body: "Body", status: "draft" };
  await assert.rejects(
    readOf({ drafts: [BOUND[0], { ...BOUND[1], contactId: "c-1" }] }, APPROVED),
    refused(/^Draft 2 of this run names two different contacts/),
  );
  for (const row of [{ ...text }, { id: "d-2", recipientEmail: "ben@example.com", ...text }, { contactId: " ", recipientId: "", ...text }]) {
    await assert.rejects(readOf({ drafts: [BOUND[0], row] }, APPROVED), refused(/^Draft 2 of this run names no recipient/));
  }
});

test("D15 the read calls the host only through objects_read and run_refuse", async () => {
  const calls = [];
  const { ports } = makePorts({ saved: bundleOf({ drafts: DRAFTS }) });
  await trace(hostOf(ports, calls), "read_drafts_refs_wrap", ["file_drafts"], {
    "draft.draftBundleRef": "bundle-1", "start.confirmedRecipientsRef": "list-1", "start.agent_run_id": "run-1",
  });
  assert.deepEqual(calls.map((c) => c.tool), ["objects_read", "objects_read"]);
  const refs = oas.$referenced_components;
  const tools = READ_STEPS.filter((id) => refs[id].component_type === "ApiNode").map((id) => refs[id].data.tool);
  assert.deepEqual([...new Set(tools)].sort(), ["objects_read", "run_refuse"]);
});

test("D16 no step of the read names a run, a campaign or an external key in what it reads or hands on", () => {
  const refs = oas.$referenced_components;
  const text = JSON.stringify(READ_STEPS.map((id) => {
    const { metadata, ...step } = refs[id];
    return step;
  }));
  for (const word of ["cinatra_agent_run_id", "cinatra_run_id", "cinatraAgentRunId", "campaignId", "externalId", "external_id"]) {
    assert.ok(!text.includes(word), word);
  }
});

// The road of the read (cinatra-ai/cinatra#5107): three checks, each followed by a branch whose ok road goes on and whose
// every other road fails the run through run_refuse with that check's sentence, a closing message behind it.
test("R1 every check's branch goes on only on ok, and otherwise fails the run with that check's sentence", () => {
  const refs = oas.$referenced_components;
  const edge = (from, branch) =>
    oas.control_flow_connections
      .filter((e) => e.from_node.$component_ref === from && (e.from_branch ?? null) === branch)
      .map((e) => e.to_node.$component_ref);
  const feeds = (from, to) =>
    oas.data_flow_connections.some(
      (e) => `${e.source_node.$component_ref}.${e.source_output}` === from && `${e.destination_node.$component_ref}.${e.destination_input}` === to,
    );
  for (const [check, onOk] of [["read_drafts_refs", "read_bundle"], ["check_bundle", "read_list"], ["read_drafts", "file_drafts"]]) {
    assert.equal(refs[check].component_type, "PluginExtractNode");
    assert.deepEqual(refs[`${check}_branch`].mapping, { ok: "ok" });
    assert.deepEqual(edge(`${check}_branch`, "ok"), [onOk]);
    assert.deepEqual(edge(`${check}_branch`, "default"), [`${check}_refuse`]);
    assert.equal(refs[`${check}_refuse`].data.tool, "run_refuse");
    assert.equal(refs[`${check}_refuse`].data.input.sentence, "{{ sentence }}");
    assert.ok(feeds(`${check}.sentence`, `${check}_refuse.sentence`));
    assert.ok(feeds(`${check}.sentence`, `${check}_refused.sentence`));
    assert.ok(feeds(`${check}.verdict`, `${check}_branch.verdict`));
    assert.deepEqual(edge(`${check}_refuse`, null), [`${check}_refused`]);
    assert.deepEqual(edge(`${check}_refused`, null), ["end"]);
  }
  for (const id of READ_STEPS) assert.ok(oas.nodes.some((n) => n.$component_ref === id), `${id} is not listed`);
});

test("R2 a bundle that fails its check is refused before the approved list is read", async () => {
  const { ports, calls } = makePorts({ saved: bundleOf({ drafts: [] }), approved: APPROVED });
  await assert.rejects(readDrafts({ input: INPUT, ports }), refused(/holds no drafts to review/));
  assert.deepEqual(calls.reads, [{ objectId: "bundle-1" }]);
});

// The stated limit of the email comparison: jq has no Unicode lower case, so the step ignores the letter case of A-Z and
// the white space around the address, as the module did, but an address that differs from the approved one only in
// the case of another letter is refused, where the module accepted it. The approved address is handed on in both.
test("R3 an email that differs only in the case of a letter outside A-Z is refused; A-Z case is ignored", async () => {
  const approved = listOf([{ contactId: "c-1", name: "Ada", email: "Ädä@example.com" }]);
  await assert.rejects(
    readOf({ drafts: [{ recipientId: "c-1", recipientEmail: "ädä@example.com", subject: "S", body: "B" }] }, approved),
    refused(/^Draft 1 of this run, for Ada, has a recipient email that is not the approved recipient's\.$/),
  );
  const answer = await readOf({ drafts: [{ recipientId: "c-1", recipientEmail: " ÄDä@EXAMPLE.COM ", subject: "S", body: "B" }] }, approved);
  assert.equal(answer.recipients[0].email, "Ädä@example.com");
});

const oneDraftOf = (recipientId) => [{ recipientId, subject: "S", body: "B" }];

test("R4 a contact id is measured in UTF-16 code units, as the host measures it, and a control or format character is refused", async () => {
  const face = "\u{1F600}";
  const ok = await readOf({ drafts: oneDraftOf(face.repeat(256)) }, listOf([{ contactId: face.repeat(256), name: "Ada", email: "ada@example.com" }]));
  assert.equal(ok.draftBundle.draftedEmails[0].contactId, face.repeat(256));
  await assert.rejects(
    readOf({ drafts: oneDraftOf(face.repeat(257)) }, listOf([{ contactId: face.repeat(257), name: "Ada", email: "ada@example.com" }])),
    refused(/^Approved recipient 1 of this run has a contact id that cannot be stored on its email body/),
  );
  for (const contactId of ["c-1\u0085", "c-1­x", "c-1 x"]) {
    await assert.rejects(
      readOf({ drafts: oneDraftOf("c-1") }, listOf([{ contactId, name: "Ada", email: "ada@example.com" }])),
      refused(/^Approved recipient 1 of this run has a contact id/),
    );
  }
});

test("R5 a recipient's label is its approved name in one line, cut after 57 UTF-16 code units when longer than 60", async () => {
  const long = "Ada " + "x".repeat(70);
  await assert.rejects(
    readOf({ drafts: oneDraftOf("c-2") }, listOf([{ contactId: "c-1", name: long, email: "ada@example.com" }, { contactId: "c-2", name: "Ben", email: "ben@example.com" }])),
    (e) => {
      assertRefusal(e);
      assert.equal(e.message, `The approved recipient ${long.slice(0, 57)}... has no draft in this run: write one draft per approved recipient with an email address.`);
      return true;
    },
  );
  const exact = "y".repeat(60);
  await assert.rejects(
    readOf({ drafts: oneDraftOf("c-2") }, listOf([{ contactId: "c-1", name: exact, email: "ada@example.com" }, { contactId: "c-2", name: "Ben", email: "ben@example.com" }])),
    refused(new RegExp(`^The approved recipient ${exact} has no draft`)),
  );
});

test("R6 the package declares no tool module and its flow calls no declared tool", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.cinatra.tools, undefined);
  const text = JSON.stringify(oas);
  assert.ok(!text.includes('"extension_tool"'));
  assert.ok(!text.includes("saved_drafts"));
});

// The members the filing receives from the read (cases moved here from bodies-filed-and-reviewed.test.mjs, which runs no flow).
const fileInput = oas.$referenced_components.file_drafts.data.input;

/** Jinja's `tojson` (htmlsafe_json_dumps): JSON with <, >, & and ' as \u escapes. */
const jinjaToJson = (value) =>
  JSON.stringify(value).replace(/[<>&']/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** The host shaper's list rule (artifact-materialize-shaper.ts, shapeListMembers), on the fields this call names. */
function shapeMembers(content) {
  const parsed = JSON.parse(content);
  assert.ok(Array.isArray(parsed) && parsed.length > 0 && parsed.length <= 50);
  const seen = new Set();
  return parsed.map((member) => {
    const body = member[fileInput.memberContentField];
    const title = member[fileInput.memberTitleField];
    assert.equal(typeof body, "string");
    assert.ok(typeof title === "string" && title.trim().length > 0);
    const bytes = Buffer.from(body, "utf8").toString("hex");
    assert.ok(!seen.has(bytes), "two members with the same bytes");
    seen.add(bytes);
    return { title: title.trim(), content: body };
  });
}

test("the filed bytes are exactly each saved draft's body, in draft order, titled by its subject", async () => {
  const drafts = [
    { recipientId: "c-1", recipientName: "Ada", recipientEmail: "ada@example.com", subject: "Hello <Ada> & 'co'", body: "Hi Ada,\n\nLine with \"quotes\", {{ braces }} and </script>.\n", status: "draft" },
    { recipientId: "c-2", recipientName: "Ben", recipientEmail: "ben@example.com", subject: "Grüße", body: "Hallo Ben — \u{1F600}\r\nTabs\there", status: "draft" },
  ];
  const ports = {
    objects: {
      read: async ({ objectId }) =>
        objectId === "l-1"
          ? {
              objectId: "l-1",
              type: "@cinatra-ai/campaigns:recipients",
              data: {
                confirmedRecipients: [
                  { contactId: "c-1", name: "Ada", email: "ada@example.com" },
                  { contactId: "c-2", name: "Ben", email: "ben@example.com" },
                ],
              },
            }
          : { objectId: "b-1", type: "@cinatra-ai/campaigns:email-draft-bundle", data: { drafts } },
    },
  };
  const answer = await readDrafts({ input: { draftBundleRef: "b-1", confirmedRecipientsRef: "l-1" }, ports });
  const members = shapeMembers(jinjaToJson(answer.draftBundle.draftedEmails));
  assert.deepEqual(members, drafts.map((d) => ({ title: d.subject, content: d.body })));
  for (const [index, member] of members.entries()) {
    assert.ok(Buffer.from(member.content, "utf8").equals(Buffer.from(drafts[index].body, "utf8")));
  }
});

async function readWith(drafts, rows) {
  const ports = {
    objects: {
      read: async ({ objectId }) =>
        objectId === "l-1"
          ? { objectId: "l-1", type: "@cinatra-ai/campaigns:recipients", data: { confirmedRecipients: rows } }
          : { objectId: "b-1", type: "@cinatra-ai/campaigns:email-draft-bundle", data: { drafts } },
    },
  };
  return readDrafts({ input: { draftBundleRef: "b-1", confirmedRecipientsRef: "l-1" }, ports });
}

const approvedRows = [
  { contactId: "c-1", name: "Ada", email: "ada@example.com" },
  { contactId: "c-2", name: "Ben", email: "ben@example.com" },
  { contactId: "c-3", name: "Cy", email: "cy@example.com" },
];

test("every member reaching the filing carries its approved contact as a non-blank contactId", async () => {
  const drafts = [
    { recipientId: "c-1", subject: "One", body: "Hi Ada" },
    // The model wrote its contact with spaces, and for another draft only as contactId.
    { recipientId: " c-2 ", subject: "Two", body: "Hi Ben" },
    { contactId: "c-3", subject: "Three", body: "Hi Cy" },
  ];
  const { draftBundle } = await readWith(drafts, approvedRows);
  assert.deepEqual(
    draftBundle.draftedEmails.map((m) => m.contactId),
    ["c-1", "c-2", "c-3"],
  );
  for (const member of draftBundle.draftedEmails) {
    assert.ok(member.contactId.trim().length > 0 && member.contactId.length <= 512);
  }
});

test("a member never carries a campaign or a run id, whatever its draft wrote", async () => {
  // A draft that names a campaign or a run cannot set them: the read step hands on neither.
  const drafts = [
    { recipientId: "c-1", subject: "One", body: "Hi Ada", campaignId: "other-campaign", runId: "other-run" },
    { recipientId: "c-2", subject: "Two", body: "Hi Ben" },
    { recipientId: "c-3", subject: "Three", body: "Hi Cy" },
  ];
  const { draftBundle } = await readWith(drafts, approvedRows);
  for (const member of draftBundle.draftedEmails) {
    for (const name of ["campaignId", "runId"]) assert.equal(Object.hasOwn(member, name), false);
  }
});

// The contact id the read step writes on each draft is checked before anything is filed: non-blank after
// trim, at most 512 characters after trim, no line break or invisible character.
const idOf = (length) => "c".repeat(length);
const refusedWith = (pattern, secret) => (error) => {
  assert.match(error.message, pattern);
  assert.ok(!error.message.includes(secret), "the refusal never names the value");
  return true;
};
const oneApproved = (contactId) => [{ contactId, name: "Ada", email: "ada@example.com" }];
const oneDraft = (recipientId) => [{ recipientId, subject: "One", body: "Hi Ada" }];

test("a contact id of 512 characters is accepted and one of 513 is refused by position, never by value", async () => {
  const ok = await readWith(oneDraft(idOf(512)), oneApproved(idOf(512)));
  assert.equal(ok.draftBundle.draftedEmails[0].contactId, idOf(512));
  const bad = [...oneApproved("c-1"), ...oneApproved(idOf(513))];
  await assert.rejects(
    readWith([...oneDraft("c-1"), { recipientId: idOf(513), subject: "Two", body: "Hi again" }], bad),
    refusedWith(/^Approved recipient 2 of this run has a contact id that cannot be stored on its email body/, idOf(20)),
  );
});

test("a contact id that is only U+FEFF is blank for the host's trim and names no contact", async () => {
  await assert.rejects(
    readWith(oneDraft("\ufeff"), oneApproved("\ufeff")),
    (error) => /^Approved recipient 1 of this run names no contact/.test(error.message),
  );
});

test("a padded contact id is trimmed, then measured", async () => {
  const padded = `  ${idOf(512)}\t`;
  const ok = await readWith(oneDraft(padded), oneApproved(padded));
  assert.equal(ok.draftBundle.draftedEmails[0].contactId, idOf(512));
  const tooLong = `  ${idOf(513)} `;
  await assert.rejects(
    readWith(oneDraft(tooLong), oneApproved(tooLong)),
    refusedWith(/^Approved recipient 1 of this run has a contact id that cannot be stored/, idOf(20)),
  );
});

test("a contact id with a line break or an invisible character is refused by position", async () => {
  for (const contactId of ["c-1\nx", "c-1\rx", "c-1\r\nx", "c-1\u2028x", "c-1\u200bx", "c-1\ufeffx", "\u200b", "c-1\u0000"]) {
    await assert.rejects(
      readWith(oneDraft("c-1"), oneApproved(contactId)),
      refusedWith(/^Approved recipient 1 of this run has a contact id that cannot be stored/, "c-1"),
    );
  }
});

test("a draft whose contactId and recipientId differ still ends the run", async () => {
  await assert.rejects(
    readWith([{ recipientId: "c-1", contactId: "c-2", subject: "One", body: "Hi" }], approvedRows),
    /two different contacts/,
  );
});
