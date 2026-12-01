/**
 * One `ask` case, asked of a running omp (a lab from ../model-controls/rpc-lab.mjs): a scripted model calls `ask` with
 * the case's form, the form arrives as one `form` extension_ui_request, the case's answer goes back as the
 * `extension_ui_response`, and what the engine made of it is returned. A form the engine cannot ask (omp 19.4 refuses
 * a broken `<booldeck>`, every omp refuses a form without named controls) is answered by the engine itself: the tool
 * ends without ever asking, and `formRequested` is false.
 *
 * `spec` is `{ id, form, data }` or `{ id, form, cancel: true }`, `forms` maps a form name to its HTML. The result is
 * the case as the fixtures hold it (`record`) and the two frames the frames fixture holds.
 */
export async function askCase(lab, toolCallId, forms, spec) {
  const html = forms[spec.form];
  if (typeof html !== "string") throw new Error(`case ${spec.id}: no form named ${spec.form}`);
  lab.mock.setReply((request) => {
    const last = request.messages?.at(-1);
    const answered = Array.isArray(last?.content) && last.content.some((block) => block?.type === "tool_result");
    return answered ? [{ type: "text", text: "OK" }] : [{ type: "tool_use", id: toolCallId, name: "ask", input: { html } }];
  });
  const from = lab.frames.length;
  await lab.send({ type: "prompt", message: `ask case ${spec.id}` });
  const first = await lab.until(
    (frame) => (frame.type === "extension_ui_request" && frame.method === "form") || (frame.type === "tool_execution_end" && frame.toolName === "ask"),
    { from, timeoutMs: 30_000 },
  );
  const formFrame = first.type === "extension_ui_request" ? first : null;
  if (formFrame) lab.write(spec.cancel ? { type: "extension_ui_response", id: formFrame.id, cancelled: true } : { type: "extension_ui_response", id: formFrame.id, data: spec.data });
  const end = await lab.until((frame) => frame.type === "tool_execution_end" && frame.toolName === "ask", { from, timeoutMs: 30_000 });
  await lab.settled({ from });
  const toolStart = lab.frames.slice(from).find((frame) => frame.type === "tool_execution_start" && frame.toolName === "ask") ?? null;
  const result = end.result ?? {};
  return {
    record: {
      id: spec.id,
      form: spec.form,
      cancel: Boolean(spec.cancel),
      ...(spec.cancel ? {} : { data: spec.data }),
      formRequested: formFrame !== null,
      isError: Boolean(end.isError),
      text: (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n"),
      details: result.details ?? {},
    },
    formFrame,
    toolStart,
  };
}
