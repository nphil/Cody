import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { promisify } from "util";
import { requireEngine } from "@/lib/engine-guard";
import { resolveOmpBin } from "@/lib/omp/omp-cli";
import { apiErrorResponse, resolveEngineSessionOr404, resolveSessionPathOr404 } from "@/lib/api-utils";
import { readEngineMessagesNoStart } from "@/lib/engine-transcript";
import { renderEngineMarkdown } from "@/lib/engine-markdown";
import { getHarness, getHarnessById } from "@/lib/harness";
import { getEngineSession } from "@/lib/harness/engine-sessions";
import { currentSegmentId, getThreadOf } from "@/lib/threads/store";
import { readConversation } from "@/lib/threads/transcript";
import { engineForSession } from "@/lib/harness/session-engine";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function getContentDisposition(fileName: string, inline: boolean): string {
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_") || "session.html";
  const disposition = inline ? "inline" : "attachment";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeHeaderValue(fileName)}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch] as string));
}

/**
 * The exporter-missing answer, as a page rather than a JSON error: the Full
 * History panel puts this URL in an iframe and never runs the body through the
 * client's error formatter, so a JSON payload lands in front of the user as raw
 * text. It names omp as the missing *renderer* and the engine that is actually
 * running, because on a pi box "install oh-my-pi" is advice for the wrong
 * product. English only — the iframe request carries no locale.
 */
function exporterMissingPage(engineName: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Full history unavailable</title>
<style>
  :root { color-scheme: light dark }
  html, body { background: transparent; color: CanvasText }
  body { margin: 0; padding: 20px; font: 13px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif }
  h1 { margin: 0 0 10px; font-size: 14px; font-weight: 600 }
  p { margin: 0 0 8px; max-width: 60ch; opacity: .85 }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px }
</style></head><body>
<h1>Full history is unavailable</h1>
<p>Cody renders full history with omp's exporter, and omp is not installed on this instance.</p>
<p>Active engine: ${escapeHtml(engineName)}. Install omp from Settings &rarr; System &rarr; Engines, or set <code>CODY_OMP_BIN</code>, to turn this panel on.</p>
</body></html>`;
}

/**
 * Render a session to self-contained HTML by shelling out to the user's omp
 * binary: `omp --export <sessionPath> <outPath>` (the output path is the first
 * positional argument; verified against oh-my-pi main.ts/flag-tables.ts).
 */
async function exportSession(bin: string, filePath: string, outputPath: string): Promise<void> {
  await execFileAsync(bin, ["--export", filePath, outputPath], {
    cwd: tmpdir(),
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
}

/** The panel's view of the Markdown: readable in either colour scheme, with the download one click away. */
function markdownPage(markdown: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Chat history</title>
<style>
  :root { color-scheme: light dark }
  html, body { background: transparent; color: CanvasText }
  body { margin: 0; padding: 16px 20px }
  a { font: 12px system-ui, -apple-system, "Segoe UI", sans-serif }
  pre { margin: 12px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace }
</style></head><body>
<a href="export" download>Download as Markdown</a>
<pre>${escapeHtml(markdown)}</pre>
</body></html>`;
}

/** Hardened headers for a response that carries no script: the Markdown file, and the page that shows it. */
const STATIC_HEADERS = {
  "Cache-Control": "no-cache",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** The Markdown as the panel's page, or as the download. `nothingTo` explains an empty transcript. */
function markdownResponse(options: { markdown: string | null; nothingTo: string; fileName: string; inline: boolean }): Response {
  const { markdown, nothingTo, fileName, inline } = options;
  if (markdown === null) {
    return new Response(markdownPage(nothingTo), { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", ...STATIC_HEADERS } });
  }
  if (inline) return new Response(markdownPage(markdown), { headers: { "Content-Type": "text/html; charset=utf-8", ...STATIC_HEADERS } });
  return new Response(markdown, {
    headers: { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": getContentDisposition(fileName, false), ...STATIC_HEADERS },
  });
}

/**
 * A chat that moved between engines in place (lib/threads) is exported whole:
 * the stitched transcript, a heading where each engine takes over. `omp
 * --export` renders one session file, so it cannot show the other segments.
 */
async function exportThreadChat(id: string, req: Request, inline: boolean): Promise<Response> {
  const current = currentSegmentId(id);
  const row = getEngineSession(current);
  if (row) {
    const gate = resolveEngineSessionOr404(current, req);
    if ("response" in gate) return gate.response;
  } else {
    const resolved = await resolveSessionPathOr404(current, req);
    if ("response" in resolved) return resolved.response;
  }
  const thread = getThreadOf(current);
  const first = thread?.segments[0];
  const { messages } = await readConversation(current);
  return markdownResponse({
    markdown: messages.length === 0 ? null : renderEngineMarkdown({
      title: thread?.title ?? "",
      engineName: (first && getHarnessById(first.engine)?.displayName) ?? first?.engine ?? "Assistant",
      cwd: row?.cwd ?? "",
      messages,
      exportedAt: new Date(),
    }),
    nothingTo: "Nothing to export yet.",
    fileName: `chat-${current.replace(/[^\w.-]/g, "_").slice(0, 80)}.md`,
    inline,
  });
}

async function exportEngineChat(id: string, req: Request, inline: boolean): Promise<Response> {
  const engine = resolveEngineSessionOr404(id, req);
  if ("response" in engine) return engine.response;
  const adapter = engineForSession(id);
  const messages = await readEngineMessagesNoStart(id);
  if (messages.length === 0) {
    return new Response(
      markdownPage(`Nothing to export yet. Cody keeps a chat's history while it is open and, for ${adapter.displayName}, a saved copy afterwards; open the chat and try again.`),
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", ...STATIC_HEADERS } },
    );
  }
  const markdown = renderEngineMarkdown({ title: engine.row.title, engineName: adapter.displayName, cwd: engine.row.cwd, messages, exportedAt: new Date() });
  if (inline) return new Response(markdownPage(markdown), { headers: { "Content-Type": "text/html; charset=utf-8", ...STATIC_HEADERS } });
  const fileName = `${adapter.id}-chat-${id.replace(/[^\w.-]/g, "_").slice(0, 80)}.md`;
  return new Response(markdown, {
    headers: { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": getContentDisposition(fileName, false), ...STATIC_HEADERS },
  });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const inline = new URL(req.url).searchParams.get("inline") === "1";

  try {
    // A chat on a turn-based engine (Antigravity, Claude Code, Codex) has no
    // omp session file, so `omp --export` cannot render it: it is written as
    // Markdown from Cody's own copy of the transcript instead.
    if (getThreadOf(id)) return await exportThreadChat(id, req, inline);
    if (engineForSession(id).createSession) return await exportEngineChat(id, req, inline);

    // The renderer is `omp --export`, and nothing else implements it — but pi
    // writes the SAME session .jsonl (see lib/harness/pi.ts), so omp renders a
    // pi transcript correctly and this worked on any box with omp installed.
    // Refusing for pi outright would take that away; the honest gate is the
    // transport, not the engine id.
    //
    // A pi-only box still lands on the resolveOmpBin() null check below, which
    // names the missing renderer rather than pretending pi has one.
    const harness = getHarness();
    if (!harness.rpcUi) {
      const gate = requireEngine("omp", "Session HTML export");
      if ("response" in gate) return gate.response;
    }
    // A chat that is not there is a 404 whatever is installed; only a real
    // session reaches the renderer check.
    const resolved = await resolveSessionPathOr404(id, req);
    if ("response" in resolved) return resolved.response;
    const filePath = resolved.filePath;

    const bin = resolveOmpBin();
    if (!bin) {
      return new Response(exporterMissingPage(harness.displayName), {
        status: 500,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const tempDir = join(tmpdir(), "cody-export");
    mkdirSync(tempDir, { recursive: true });

    const sessionBase = basename(filePath, ".jsonl");
    const fileName = `${harness.id}-session-${sessionBase}.html`;
    const outputPath = join(tempDir, `${randomUUID()}.html`);

    try {
      await exportSession(bin, filePath, outputPath);

      const html = readFileSync(outputPath, "utf8");
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": getContentDisposition(fileName, inline),
          "Cache-Control": "no-cache",
          // Same rendering allowances the document had under the global
          // policy, plus frame-ancestors 'self' so the top-bar history panel
          // can frame it (per spec this also supersedes X-Frame-Options).
          // Mirrors the docx preview in /api/files.
          // The exporter renders the transcript client-side with SRI-pinned
          // scripts, so script-src names their hosts; blocking them silently
          // yields an empty transcript ("Loading session viewer…" forever).
          // omp 18.8.x pulled marked and highlight.js from cdnjs; omp 18.14+
          // writes a 6 KB page that loads marked, highlight.js and its viewer
          // bundle from stencil.so and build.stencil.so. Both are allowed so
          // either engine version works. The rendered transcript therefore
          // depends on the viewer's browser reaching those hosts.
          "Content-Security-Policy": "default-src 'none'; img-src 'self' data: blob: https:; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://stencil.so https://build.stencil.so; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } finally {
      rmSync(outputPath, { force: true });
    }
  } catch (error) {
    return apiErrorResponse(error);
  }
}
