import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";
import { ompVersionOf, startLab } from "./fixtures/model-controls/rpc-lab.mjs";

/**
 * The real engine's question before it runs tool calls a model writes as text (omp 19.8.12+). Its yes is saved for
 * every later session, so a notification must never offer it. Cody recognises the dialog by its wording: this test
 * fails when omp rewords it, before a phone can show the button again.
 */

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const compose = await jiti.import("../notifications/compose.ts");
const { versionAtLeast } = await jiti.import("./omp-cli.ts");

const bin = ompTestPackageBin();
const skip = ompTestPackageSkip() || (!versionAtLeast(ompVersionOf(bin), [19, 8, 12]) && "omp 19.8.12 or newer is needed");

const TEXT_TOOLS_YML = `advisor:
  enabled: false
modelRoles:
  default: mock/claude-opus-5-5
tools:
  format: xml
`;

test("the engine's question to enable text tool calls gets no button, and Keep off lets the run go on without asking again", { skip, timeout: 90_000 }, async () => {
  const lab = await startLab(bin, { configYml: TEXT_TOOLS_YML });
  try {
    const first = lab.frames.length;
    await lab.send({ type: "prompt", message: "hello" });
    const question = await lab.until((frame) => frame.type === "extension_ui_request" && frame.method === "select", { from: first });
    assert.equal(compose.isLastingGrantSelect(question), true, question.title);
    assert.equal(compose.answerOfferForUiRequest(question), null);
    assert.equal(compose.autoApprovalReply(question), null);

    lab.write({ type: "extension_ui_response", id: question.id, value: question.options[0] });
    await lab.settled({ from: first });

    const second = lab.frames.length;
    await lab.send({ type: "prompt", message: "again" });
    await lab.settled({ from: second });
    assert.equal(lab.frames.slice(second).some((frame) => frame.method === "select"), false);
  } finally {
    await lab.stop();
  }
});
