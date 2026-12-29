import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MarkdownBody } = await jiti.import("./MarkdownBody.tsx");
const { normalizeDisplayMath, loadMathMarkdownPlugins } = await jiti.import("../lib/markdown.ts");

function renderMarkdown(markdown) {
  return renderToStaticMarkup(
    React.createElement(MarkdownBody, {
      cwd: "/home/me/project",
      onOpenFile() {},
    }, markdown),
  );
}

test("opens non-file markdown links in a safe new tab", () => {
  const html = renderMarkdown("[docs](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>docs<\/a>/,
  );
  assert.doesNotMatch(html, /\snode=/);
});

test("keeps local file markdown links in the app", () => {
  const html = renderMarkdown("[file](components/MarkdownBody.tsx)");

  assert.match(html, /<a href="components\/MarkdownBody\.tsx">file<\/a>/);
  assert.doesNotMatch(html, /target=|rel=|\snode=/);
});

test("renders math as plain text until the lazy KaTeX pipeline loads", () => {
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.doesNotMatch(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("renders LaTeX parenthesis delimiters as inline math", async () => {
  await loadMathMarkdownPlugins();
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.match(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("renders paired LaTeX bracket delimiters as display math", async () => {
  await loadMathMarkdownPlugins();
  const html = renderMarkdown(String.raw`\[
P(\lambda)=o_b+\lambda r_b
\]`);
  const oneLineHtml = renderMarkdown(String.raw`\[P(\lambda)=o_b+\lambda r_b\]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /lambda/);
  assert.match(oneLineHtml, /class="katex-display"/);
});

test("leaves an unmatched LaTeX bracket delimiter unchanged", () => {
  const markdown = String.raw`before
\[
x + y
after`;

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside Markdown code", () => {
  const markdown = "    \\(indented\\)\n\n`code\n\\(inline\\)`\n\n```text\n\\[\nfenced\n\\]\n```";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside raw HTML code", () => {
  const markdown = "<code>\\(inline\\)</code>\n\n<pre>\n\\(block\\)\n</pre>";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize escaped delimiters or link destinations", () => {
  const escaped = String.raw`Literal: \\(x+y\\).`;
  const link = String.raw`[docs](https://example.com/\(manual\))`;

  assert.equal(normalizeDisplayMath(escaped), escaped);
  assert.equal(normalizeDisplayMath(link), link);
});

const mathIn = (html) => (html.match(/class="katex"/g) ?? []).length;

test("prices are no formula, in a paragraph or in a table", async () => {
  await loadMathMarkdownPlugins();
  const table = renderMarkdown("| App | Price |\n|---|---|\n| Kora | Free; Pro is $12.99 a year or $24.99 once |");
  assert.equal(mathIn(table), 0);
  assert.match(table, /Free; Pro is \$12\.99 a year or \$24\.99 once/);
  for (const prices of [
    "It costs $5 now and $10 later, or $20–$30 with both.",
    "Pay $12 (or $ 15 elsewhere) and keep $3.",
    "From $5/month: that is $60 a year.\nLast year it was $4.",
    "A lone $ sign, and $PATH stays.",
  ]) {
    const html = renderMarkdown(prices);
    assert.equal(mathIn(html), 0, prices);
    assert.equal((html.match(/\$/g) ?? []).length, (prices.match(/\$/g) ?? []).length, prices);
  }
  assert.match(renderMarkdown("**$12.99** a year, **$24.99** once"), /<strong>\$12\.99<\/strong> a year, <strong>\$24\.99<\/strong>/);
});

test("formulas next to prices are still formulas", async () => {
  await loadMathMarkdownPlugins();
  for (const [text, count] of [
    ["The mass $m$ and $E = mc^2$, both.", 2],
    ["It costs $5, and $x+1$ is math.", 1],
    ["Inline $$a + b$$ with two dollars, even $$ c $$2.", 2],
    [String.raw`Spaced \( x + y \) and \(n\)2 written the LaTeX way.`, 2],
    ["A formula $a +\nb$ over two lines.", 1],
  ]) assert.equal(mathIn(renderMarkdown(text)), count, text);
  assert.match(renderMarkdown("$$\nx = 1\n$$"), /katex-display/);
});

test("a table column is never narrower than its words or a short line of its text", () => {
  const html = renderMarkdown([
    "| App | On iPhone since | What it does | Path |",
    "|---|:-:|---|---|",
    "| [Kora](https://x.y) | Aug 27, 2026 | Reads the watch over **Bluetooth** without an account | `components/settings/panels/PreferencesPanel.tsx` |",
    "| A<br>B | | Yes | |",
  ].join("\n"));
  const cell = (text) => html.match(new RegExp(`<t[dh]([^>]*)>(?:<[^>]+>)*${text}`))[1];
  assert.match(cell("Kora"), /min-width:calc\(5ch \+ 20px\)/);
  assert.match(cell("Aug 27"), /text-align:center;min-width:calc\(12ch \+ 20px\)/);
  assert.match(cell("Reads"), /min-width:calc\(18ch \+ 20px\)/);
  assert.match(cell("components"), /min-width:calc\(24ch \+ 20px\)/);
  assert.match(cell("A<br/>"), /min-width:calc\(3ch \+ 20px\)/);
  assert.match(html, /<td style="text-align:center"><\/td>/);
  assert.doesNotMatch(html, /<t[dh][^>]*\snode=/);
  assert.match(html, /class="markdown-table-wrap markdown-table-names"/);
  const longNames = renderMarkdown("| File | Change |\n|---|---|\n| `components/settings/PreferencesPanel.tsx` | a switch |");
  assert.match(longNames, /class="markdown-table-wrap"/, "a wide first column would leave no room beside it");
});
