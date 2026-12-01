import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";
import { askCase } from "./fixtures/ask-forms/ask-case.mjs";
import { ompVersionOf, startLab } from "./fixtures/model-controls/rpc-lab.mjs";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";

/**
 * A REAL omp (CODY_OMP_BIN) is asked every case of lib/fixtures/omp-19.4.0-ask-form-cases.json over a fake Anthropic
 * server, and Cody's reading of each form (the flags the engine's version selects: `askFormHasDecks`,
 * `askFormEnforcesRules`) has to give the verdict, the text and the answers the engine itself gave. The recorded
 * fixtures prove the rules once; this proves them on the engine in use, so the same file means something on omp 19.2
 * and on omp 19.4. What the cases are and how they were recorded: docs/agents/approvals.md (omp 19.4.0 `ask`).
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { parseHtmlForm, parseFormSubmission, formAnswers } = await jiti.import("../ask-form.ts");
const { askFormEnforcesRules, askFormHasDecks } = await jiti.import("../ask-walk.ts");
const { versionAtLeast } = await jiti.import("./omp-cli.ts");

const recorded = JSON.parse(readFileSync(new URL("../fixtures/omp-19.4.0-ask-form-cases.json", import.meta.url), "utf8"));
const bin = ompTestPackageBin();
const version = ompTestPackageSkip() ? null : ompVersionOf(bin);
const skip = ompTestPackageSkip() || (version && !versionAtLeast(version, [19, 2, 0]) ? "these proofs cover omp 19.2 and later" : false);

test("a real engine: Cody's reading of every recorded ask case gives the engine's own verdict, text and answers", { skip, timeout: 240_000 }, async () => {
  const decks = askFormHasDecks(version);
  const enforceRules = askFormEnforcesRules(version);
  const lab = await startLab(bin);
  try {
    const live = new Map();
    for (const [index, spec] of recorded.cases.entries()) {
      const { record } = await askCase(lab, `toolu_${index}`, recorded.forms, spec);
      live.set(spec.id, record);
    }
    // The gate: a form made only of cards reaches the view exactly on an engine that reads decks.
    assert.equal(live.get("deck-all-yes").formRequested, decks, `askFormHasDecks(${version}) is ${decks}`);
    let reachedTheView = 0;
    for (const spec of recorded.cases) {
      const engine = live.get(spec.id);
      // On omp 19.4 the engine's own answers are the recorded ones: this catches a drift of the engine, not of Cody.
      if (decks) assert.deepEqual([engine.formRequested, engine.isError, engine.text, engine.details], [spec.formRequested, spec.isError, spec.text, spec.details], spec.id);
      // A form the engine answers itself (no named controls, a deck it cannot ask) never reaches the view.
      if (!engine.formRequested) continue;
      reachedTheView += 1;
      if (spec.cancel) continue;
      const form = parseHtmlForm(recorded.forms[spec.form], decks);
      const parsed = parseFormSubmission(form, spec.data, enforceRules);
      if (engine.isError) {
        assert.ok("error" in parsed, `${spec.id}: the engine refused it, Cody took it`);
        assert.equal(parsed.error, engine.text, spec.id);
        continue;
      }
      assert.ok("data" in parsed, `${spec.id}: the engine took it, Cody refused it: ${parsed.error}`);
      assert.equal(`User answers:\n${JSON.stringify(parsed.data, null, 2)}`, engine.text, spec.id);
      assert.deepEqual(formAnswers(form, parsed.data), engine.details.answers, spec.id);
    }
    assert.ok(reachedTheView >= 70, `only ${reachedTheView} cases reached the form`);
  } finally {
    await lab.stop();
  }
});
