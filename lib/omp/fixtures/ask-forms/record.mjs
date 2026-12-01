import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ompVersionOf, startLab } from "../model-controls/rpc-lab.mjs";
import { askCase } from "./ask-case.mjs";

/**
 * Records how a REAL omp binary handles the `ask` tool's HTML forms, for the fixtures the ask tests replay
 * (lib/fixtures/omp-<version>-ask-*.json). Each case goes through ask-case.mjs: nothing real is touched (see
 * rpc-lab.mjs), the child has its own HOME and agent dir, runs `--offline`, and its only provider is a fake Anthropic
 * server on 127.0.0.1.
 *
 *   node lib/omp/fixtures/ask-forms/record.mjs --bin <omp> --input <fixture.json> --out <cases.json> [--note <text>]
 *   node lib/omp/fixtures/ask-forms/record.mjs --bin <omp> --input <fixture.json> --sample <case id> --frames <file> --entries <file>
 *
 * `--input` is `{ forms: { name: html }, cases: [{ id, form, data } | { id, form, cancel: true }] }`: an earlier
 * fixture of this shape (the cases of a new engine are recorded from the cases of the last one, so the two compare
 * id by id) or a hand-written list of inputs. `--out` writes the cases as the engine answered them. `--sample` runs
 * one case alone in a fresh session and writes its raw frames and the two session entries (the `ask` call and its
 * result) the way omp-19.1.0-ask-form-frames.json / -entries.json hold them.
 */

const { values } = parseArgs({
  options: {
    bin: { type: "string" },
    input: { type: "string" },
    out: { type: "string" },
    note: { type: "string" },
    sample: { type: "string" },
    frames: { type: "string" },
    entries: { type: "string" },
  },
});
if (!values.bin || !values.input || (!values.out && !values.sample) || (values.sample && !(values.frames && values.entries))) {
  console.error("usage: record.mjs --bin <omp> --input <fixture.json> (--out <cases.json> [--note <text>]) | (--sample <case id> --frames <file> --entries <file>)");
  process.exit(2);
}

const input = JSON.parse(readFileSync(values.input, "utf8"));
const version = ompVersionOf(values.bin);

if (values.out) {
  const lab = await startLab(values.bin);
  try {
    const cases = [];
    for (const [index, spec] of input.cases.entries()) cases.push((await askCase(lab, `toolu_${index}`, input.forms, spec)).record);
    const fixture = { omp: version, note: values.note ?? input.note ?? "", forms: input.forms, cases };
    writeFileSync(values.out, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`recorded ${cases.length} cases on omp ${version} -> ${values.out}`);
  } finally {
    await lab.stop();
  }
}

if (values.sample) {
  const spec = input.cases.find((candidate) => candidate.id === values.sample);
  if (!spec) throw new Error(`no case ${values.sample} in ${values.input}`);
  const lab = await startLab(values.bin);
  try {
    const { formFrame, toolStart } = await askCase(lab, "toolu_0", input.forms, spec);
    if (!formFrame || !toolStart) throw new Error(`case ${spec.id} never asked: it has no frames to record`);
    const ready = lab.frames.find((frame) => frame.type === "ready");
    const state = await lab.state();
    const isAsk = ({ type, message }) =>
      type === "message" &&
      (message.role === "toolResult" ? message.toolName === "ask" : Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall" && block.name === "ask"));
    const entries = readFileSync(state.sessionFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter(isAsk);
    writeFileSync(values.frames, `${JSON.stringify({ engine: version.split(".").slice(0, 2).join("."), ready, uiFrames: [formFrame], toolStart: [toolStart] }, null, 1)}\n`);
    writeFileSync(values.entries, `${JSON.stringify(entries, null, 1)}\n`);
    console.log(`sampled ${spec.id} on omp ${version}: ${entries.length} entries -> ${values.frames}, ${values.entries}`);
  } finally {
    await lab.stop();
  }
}
