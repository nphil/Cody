/**
 * A file edit an ACP agent reports as {path, oldText, newText}, written as the
 * unified patch the chat's diff card reads (`details.diff`, drawn by
 * components/DiffView.tsx through lib/patch.ts): the same card omp's own edit
 * results use, with removed and added lines coloured and numbered.
 */

const CONTEXT_LINES = 3;
/** Past this many cells the line-by-line comparison is skipped: the changed middle is shown as one removal and one addition. */
const MAX_COMPARE_CELLS = 4_000_000;

type Op = { kind: " " | "-" | "+"; text: string };

function toLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The edit script turning `a` into `b`: common head and tail trimmed, the middle by longest common subsequence. */
function editScript(a: string[], b: string[]): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const ops: Op[] = a.slice(0, head).map((text) => ({ kind: " ", text }));
  if (midA.length * midB.length > MAX_COMPARE_CELLS) {
    ops.push(...midA.map((text): Op => ({ kind: "-", text })), ...midB.map((text): Op => ({ kind: "+", text })));
  } else {
    // lcs[i][j]: the length of the longest common subsequence of midA[i..] and midB[j..].
    const width = midB.length + 1;
    const lcs = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        lcs[i * width + j] = midA[i] === midB[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: " ", text: midA[i] });
        i += 1;
        j += 1;
      } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
        ops.push({ kind: "-", text: midA[i] });
        i += 1;
      } else {
        ops.push({ kind: "+", text: midB[j] });
        j += 1;
      }
    }
    for (; i < midA.length; i += 1) ops.push({ kind: "-", text: midA[i] });
    for (; j < midB.length; j += 1) ops.push({ kind: "+", text: midB[j] });
  }
  ops.push(...a.slice(a.length - tail).map((text): Op => ({ kind: " ", text })));
  return ops;
}

/** One file's change as a unified patch with three lines of context, or "" when nothing changed. */
export function unifiedPatch(path: string, oldText: string, newText: string): string {
  const ops = editScript(toLines(oldText), toLines(newText));
  if (!ops.some((op) => op.kind !== " ")) return "";
  const out = [`--- ${oldText === "" ? "/dev/null" : path}`, `+++ ${path}`];
  let index = 0;
  let oldLine = 1;
  let newLine = 1;
  const oldAt: number[] = [];
  const newAt: number[] = [];
  for (const op of ops) {
    oldAt.push(oldLine);
    newAt.push(newLine);
    if (op.kind !== "+") oldLine += 1;
    if (op.kind !== "-") newLine += 1;
  }
  while (index < ops.length) {
    // A hunk runs from three lines before a change to three lines after the last change that is followed by a long unchanged stretch.
    while (index < ops.length && ops[index].kind === " ") index += 1;
    if (index >= ops.length) break;
    const first = Math.max(0, index - CONTEXT_LINES);
    let last = index;
    let scan = index;
    while (scan < ops.length) {
      if (ops[scan].kind !== " ") last = scan;
      else if (scan - last > CONTEXT_LINES * 2) break;
      scan += 1;
    }
    const end = Math.min(ops.length, last + CONTEXT_LINES + 1);
    const slice = ops.slice(first, end);
    const oldCount = slice.filter((op) => op.kind !== "+").length;
    const newCount = slice.filter((op) => op.kind !== "-").length;
    out.push(`@@ -${oldCount === 0 ? oldAt[first] - 1 : oldAt[first]},${oldCount} +${newCount === 0 ? newAt[first] - 1 : newAt[first]},${newCount} @@`);
    for (const op of slice) out.push(`${op.kind}${op.text}`);
    index = end;
  }
  return out.join("\n");
}
