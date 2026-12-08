import { NextResponse } from "next/server";
import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync } from "fs";
import * as fsRuntime from "fs";
import { dirname, join } from "path";
import {
  buildSessionTree,
  deleteSessionFileWithArtifacts,
  MAX_SESSION_LOAD_BYTES,
  parseTitleSlotLine,
  resolveSessionLeafId,
  setSessionTitle,
  writeSessionFileAtomicSync,
} from "@/lib/omp/session-files";
import {
  resolveParentSessionId,
  resolveSessionIdByPath,
  resolveSessionPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
  buildSessionContext,
  listSupersededCopies,
  loadSessionFileCached,
  loadSessionForHistoryPage,
  memoizeForHistoryPage,
  HISTORY_PAGE_PARTS_BASE_BYTES,
  HISTORY_PAGE_PARTS_MESSAGE_BYTES,
  readSessionHeader,
} from "@/lib/session-reader";
import { apiErrorResponse, historyCursorGone, engineInfo, resolveEngineSessionOr404, resolveSessionPathOr404, type SessionEngineInfo } from "@/lib/api-utils";
import { sessionPathKey } from "@/lib/session-path";
import { getRpcSession, removeDeletedSessionScratch } from "@/lib/rpc-manager";
import { forgetSession } from "@/lib/auth/session-owners";
import { forgetWirelessSession } from "@/lib/devices/wireless-service";
import { engineForSession } from "@/lib/harness/session-engine";
import { removeEngineSession, upsertEngineSession, type EngineSessionRow } from "@/lib/harness/engine-sessions";
import { forgetSessionLocalRouting } from "@/lib/local-model-routing";
import { forgetSessionPreset } from "@/lib/model-presets/overlay";
import { forgetSessionToolsets } from "@/lib/omp/on-demand-chats";
import { removeSessionItems } from "@/lib/scheduled/store";
import { readEngineMessages, withCrashRows } from "@/lib/engine-transcript";
import { getThreadOf, removeThread, renameThread, threadSessionIds } from "@/lib/threads/store";
import { withThreadRows } from "@/lib/threads/transcript";
import { applyPlanOverlay } from "@/lib/plan-keeper/fold";
import { readPlanOverlay } from "@/lib/plan-keeper/overlay";
import { aggregateModelUsage, usageTokenTotal } from "@/lib/session-usage";
import { computeHistoryStats, HISTORY_FIRST_MESSAGE_PREVIEW_CHARS, pageSessionContext, parseHistoryPage, slimTreeForPage, type HistoryPageFields, type HistoryPageRequest } from "@/lib/session-history-page";
import type { SessionContext } from "@/lib/types";

// BranchNavigator still traverses recursively, so keep the response tree shallow.
const MAX_PROJECTED_TREE_DEPTH = 200;

/**
 * Project the session tree into the shallow navigation tree sent to the client.
 * Keeps roots, branch points, and leaves while contracting single-child chains
 * without recursive traversal. Contracted entry IDs are attached to the next
 * visible node so the UI can still recognize an active leaf inside the chain.
 */
function projectTreeForResponse<T extends { entry: { id: string }; children: T[]; compressedEntryIds?: string[] }>(
  nodes: T[]
): T[] {
  const keep = new Set<T>();
  const roots = new Set(nodes);
  const seen = new Set<T>();
  const stack = [...nodes];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);

    if (
      roots.has(node) ||
      node.children.length !== 1
    ) {
      keep.add(node);
    }

    for (const child of node.children) {
      stack.push(child);
    }
  }

  const cloneNode = (node: T, compressedEntryIds?: string[]): T => {
    // A compaction entry's `preserveData` is engine-only state: omp 18.10+ keeps
    // its snapcompact archive there (base64 PNG frames, up to 12 MB a copy). The
    // page never reads it, and a compaction entry that ends or forks the chat
    // would ship it again on every reload.
    let entry = node.entry;
    if ("preserveData" in entry) {
      entry = { ...entry };
      delete (entry as { preserveData?: unknown }).preserveData;
    }
    return {
      ...node,
      entry,
      children: [],
      ...(compressedEntryIds?.length ? { compressedEntryIds } : {}),
    };
  };
  const projectedRoots = nodes.map((node) => cloneNode(node));
  const tasks = nodes.map((source, index) => ({
    source,
    projected: projectedRoots[index],
    depth: 1,
  }));

  const appendFlattenedKeptDescendants = (source: T, projectedParent: T) => {
    const pending = [{ node: source, compressedEntryIds: [] as string[] }];
    const flattenedSeen = new Set<T>();

    while (pending.length > 0) {
      const { node, compressedEntryIds } = pending.pop()!;
      if (flattenedSeen.has(node)) continue;
      flattenedSeen.add(node);

      if (keep.has(node)) {
        projectedParent.children.push(cloneNode(node, compressedEntryIds));
      }

      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push({
          node: node.children[i],
          compressedEntryIds: keep.has(node)
            ? []
            : [...compressedEntryIds, node.entry.id],
        });
      }
    }
  };

  while (tasks.length > 0) {
    const { source, projected, depth } = tasks.pop()!;

    for (const sourceChild of source.children) {
      let child = sourceChild;

      if (depth >= MAX_PROJECTED_TREE_DEPTH) {
        appendFlattenedKeptDescendants(child, projected);
        continue;
      }

      const compressedEntryIds: string[] = [];
      while (!keep.has(child) && child.children.length === 1) {
        compressedEntryIds.push(child.entry.id);
        child = child.children[0];
      }

      if (!keep.has(child)) {
        continue;
      }

      const projectedChild = cloneNode(child, compressedEntryIds);
      projected.children.push(projectedChild);
      tasks.push({ source: child, projected: projectedChild, depth: depth + 1 });
    }
  }

  return projectedRoots;
}

/**
 * The transcript payload for a session owned by a non-omp engine.
 *
 * Shape-identical to the omp response below — the client reads `info`,
 * `leafId`, `tree` and `context` unconditionally — but sourced from what a
 * turn-based engine can actually offer: the live session's in-memory turn log
 * while it is running, and nothing once it has been disposed (reading a claude
 * or codex native transcript off disk is explicitly out of scope for v1).
 */
async function engineSessionResponse(
  id: string,
  row: EngineSessionRow,
  includeState: boolean,
  page: HistoryPageRequest | null,
  engine: SessionEngineInfo,
): Promise<NextResponse> {
  const { messages, alive, historyPending } = await readEngineMessages(id, { coldStart: true });

  let agent: { running: boolean; state?: unknown } | undefined;
  if (includeState) {
    if (alive) {
      try {
        agent = { running: true, state: await alive.send({ type: "get_state" }) };
      } catch {
        // Same contract as the omp path: a missing `agent` means "ask again".
      }
    } else {
      agent = { running: false };
    }
  }

  const fullContext: SessionContext = await withThreadRows(id, {
    messages,
    // Entry ids are omp session-file entry ids; a turn-based engine has none,
    // and the client already tolerates a short/empty array (it only feeds
    // omp-only affordances like forking and deferred thinking).
    entryIds: [],
    thinkingLevel: "off",
    model: null,
    todoPhases: [],
  }, { withIds: false });
  // A paged window of an engine transcript is cursored by message index
  // (`m:<n>`): the turn log is append-only, so an index never moves.
  let context: SessionContext & Partial<HistoryPageFields> = fullContext;
  if (page) {
    const paged = pageSessionContext(fullContext, page, { engine: true });
    if ("error" in paged) return historyCursorGone();
    context = paged.context;
  }

  return NextResponse.json({
    sessionId: id,
    filePath: "",
    info: {
      path: "",
      id,
      cwd: row.cwd,
      name: row.title || undefined,
      created: row.createdAt,
      modified: row.updatedAt || row.createdAt,
      messageCount: messages.length,
      firstMessage: row.title || "(no messages)",
      parentSessionId: undefined,
    },
    leafId: null,
    tree: [],
    context,
    ...(page ? { historyStats: computeHistoryStats(fullContext.messages) } : {}),
    ...(agent ? { agent } : {}),
    // The engine had not replayed its history yet: what is shown is Cody's saved copy, or nothing.
    ...(historyPending ? { historyPending } : {}),
    engine,
  });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const searchParams = new URL(req.url).searchParams;
    // ?page=1 returns a window of the branch plus cursors (lib/session-history-page.ts);
    // without it the response is the whole branch, as before.
    const parsedPage = parseHistoryPage(searchParams);
    if ("error" in parsedPage) {
      return NextResponse.json({ error: parsedPage.error.message, code: parsedPage.error.code }, { status: 400 });
    }
    const page = parsedPage.page;

    const sessionEngine = engineForSession(id);
    if (sessionEngine.createSession) {
      const engine = resolveEngineSessionOr404(id, req);
      if ("response" in engine) return engine.response;
      return await engineSessionResponse(id, engine.row, searchParams.has("includeState"), page, engineInfo(sessionEngine));
    }

    const resolved = await resolveSessionPathOr404(id, req);
    if ("response" in resolved) return resolved.response;
    const filePath = resolved.filePath;

    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const includeState = searchParams.has("includeState");

    // A page the client asks for with deferMedia reads the history-page parse:
    // the same entries minus the engine-only fields no page carries, which keeps
    // a 150 MB chat inside the parse cache (lib/session-reader.ts).
    const loadedSession = page && deferToolResultImages
      ? loadSessionForHistoryPage(filePath)
      : loadSessionFileCached(filePath, {
        resolveBlobs: true,
        skipToolResultImages: deferToolResultImages,
      });
    const { header, entries, error: loadError } = loadedSession;
    if (loadError === "too_large") {
      return NextResponse.json(
        { error: "Session file is too large to open in Cody", code: "session_file_too_large" },
        { status: 413 },
      );
    }
    if (!header) {
      return NextResponse.json({ error: "Session file is missing or malformed", code: "session_file_malformed" }, { status: 404 });
    }
    // Everything below that walks the whole chat (80-180 ms on a long one, on
    // the one thread). A paged read keeps the result with the parse it came
    // from, so the next read of an unchanged file only slices the page; an
    // append replaces the parse and with it this result (memoizeForHistoryPage).
    const buildParts = () => {
      const leafId = resolveSessionLeafId(entries);
      const projectedTree = projectTreeForResponse(buildSessionTree(entries));
      const tree = page ? slimTreeForPage(projectedTree, leafId) : projectedTree;
      const context = buildSessionContext(entries, leafId, {
        deferThinking,
        deferToolResultImages,
        // Only a paged response may stub oversized blocks: the page client
        // fetches them on demand (/detail?entryId=...); a legacy
        // consumer would render the stub as the whole text.
        ...(page ? { deferOversizedBlocks: true } : {}),
        toolResultImageUrl: (entryId, index) =>
          `/api/sessions/${encodeURIComponent(id)}/media?entryId=${encodeURIComponent(entryId)}&index=${index}`,
      });
      // omp's billed calls that are not transcript messages (late responses,
      // discarded turns, cache refreshes, helper calls) sit on no branch of the
      // chat, so the client cannot sum them from `context.messages`.
      return { leafId, tree, context, modelUsage: aggregateModelUsage(entries) };
    };
    const { leafId, tree, context, modelUsage } = page && deferToolResultImages
      ? memoizeForHistoryPage(
        filePath,
        loadedSession,
        `page:${id}:${deferThinking ? 1 : 0}`,
        buildParts,
        (parts) => HISTORY_PAGE_PARTS_BASE_BYTES + HISTORY_PAGE_PARTS_MESSAGE_BYTES * parts.context.messages.length,
      )
      : buildParts();

    let modified = header.timestamp ?? new Date().toISOString();
    try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
    const parentSessionId = header.parentSession
      ? await resolveParentSessionId(header.parentSession)
      : undefined;
    const info = {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: getThreadOf(id)?.title || header.title,
      created: header.timestamp,
      modified,
      messageCount: context.messages.length,
      // A paged response sends only a preview: the first prompt can be megabytes
      // and sits outside the window, and no client reads more than a line of it.
      firstMessage: (() => {
        const first = context.messages.find((m) => m.role === "user");
        if (!first) return "(no messages)";
        const c = (first as { content: unknown }).content;
        const text = typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
        return page ? text.slice(0, HISTORY_FIRST_MESSAGE_PREVIEW_CHARS) : text;
      })(),
      parentSessionId,
    };

    // ?includeState=1 inlines the wrapper's live agent state (same shape as
    // GET /api/agent/[id]) so the client's post-turn refresh is one request
    // instead of two. On a get_state failure the field is omitted entirely —
    // callers treat a missing `agent` as "fetch it separately".
    let agent: { running: boolean; state?: unknown } | undefined;
    if (includeState) {
      const rpc = getRpcSession(id);
      if (rpc?.isAlive()) {
        try {
          agent = { running: true, state: await rpc.send({ type: "get_state" }) };
        } catch {
          // Leave agent unset; the session payload is still valid without it.
        }
      } else {
        agent = { running: false };
      }
    }

    // The session file never holds a task the plan keeper checked off (the
    // engine keeps that in memory), so the keeper's own record supplies it —
    // otherwise every reload would show those tasks unfinished again.
    const planOverlay = readPlanOverlay(header.id);
    // Earlier segments of a chat that moved between engines come first (lib/threads), then the crash lines among them.
    const fullContext = withCrashRows(id, await withThreadRows(id, { ...context, todoPhases: applyPlanOverlay(context.todoPhases, planOverlay) }, { withIds: true }));
    let responseContext: typeof fullContext & Partial<HistoryPageFields> = fullContext;
    if (page) {
      const paged = pageSessionContext(fullContext, page);
      if ("error" in paged) return historyCursorGone();
      responseContext = paged.context;
    }
    return NextResponse.json({
      sessionId: id,
      filePath,
      info,
      leafId,
      tree,
      context: responseContext,
      // The whole branch's totals, because `context.messages` is only a window.
      ...(page ? { historyStats: computeHistoryStats(fullContext.messages) } : {}),
      ...(planOverlay ? { planOverlay } : {}),
      // Left out when there is no unattributed usage, so an ordinary chat's
      // payload does not change.
      ...(usageTokenTotal(modelUsage) > 0 || modelUsage.cost > 0 ? { modelUsage } : {}),
      ...(agent ? { agent } : {}),
      engine: engineInfo(sessionEngine),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "name is required", code: "session_name_required" }, { status: 400 });
    }
    // Non-omp engines own their transcript but not their label: the title lives
    // in Cody's index, so a rename is a sidecar write (set_session_name is an
    // omp-protocol command those engines answer "unsupported").
    if (engineForSession(id).createSession) {
      const engine = resolveEngineSessionOr404(id, req);
      if ("response" in engine) return engine.response;
      upsertEngineSession(id, { engine: engine.row.engine, title: name.trim() });
      renameThread(id, name.trim());
      return NextResponse.json({ ok: true });
    }
    // A running omp process owns its session file; route the rename through it
    // so the in-memory title cannot clobber ours on the next flush. This runs
    // before the path check because omp does not create the session file until
    // the history holds an assistant message.
    let renamed = false;
    const rpc = getRpcSession(id);
    if (rpc?.isAlive?.() && typeof rpc.send === "function") {
      try {
        await rpc.send({ type: "set_session_name", name: name.trim() });
        renamed = true;
      } catch {
        // Fall back to the on-disk title slot below.
      }
    }
    if (!renamed) {
      const resolved = await resolveSessionPathOr404(id, req);
      if ("response" in resolved) return resolved.response;
      const filePath = resolved.filePath;
      setSessionTitle(filePath, name.trim(), "user");
    }
    // A chat that moved between engines keeps one name across its sessions.
    renameThread(id, name.trim());
    invalidateSessionListCache();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    // The sessions of a chat that moved between engines in place (lib/threads),
    // read before anything is removed.
    const chatSessions = threadSessionIds(id);
    const deleted = await deleteSession(id, req);
    if ("response" in deleted) return deleted.response;
    const skippedChildren = deleted.skippedChildren;
    // The chat is one row, so Delete takes every session it ran on. One that is
    // already gone is not an error: the chat is being removed either way.
    for (const other of chatSessions) {
      if (other === id) continue;
      const more = await deleteSession(other, req);
      if (!("response" in more)) skippedChildren.push(...more.skippedChildren);
    }
    removeThread(id);
    return NextResponse.json({
      ok: true,
      ...(skippedChildren.length > 0 ? { skippedChildren } : {}),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Delete one session: its engine, its file or index row, and everything Cody filed under its id. */
async function deleteSession(
  id: string,
  req: Request,
): Promise<{ skippedChildren: Array<{ id: string; reason: string }> } | { response: NextResponse }> {
  // Non-omp engine: Cody deletes its own bookkeeping (index row, ownership)
  // and stops the live session. The engine's native transcript is its own
  // format and is deliberately left untouched.
  if (engineForSession(id).createSession) {
    const engine = resolveEngineSessionOr404(id, req);
    if ("response" in engine) return engine;
    await getRpcSession(id)?.destroyAndWait?.("the chat was deleted");
    await forgetWirelessSession(id);
    removeEngineSession(id);
    forgetSession(id);
    forgetSessionLocalRouting(id);
    forgetSessionPreset(id);
    forgetSessionToolsets(id);
    removeSessionItems(id);
    await removeDeletedSessionScratch(id);
    return { skippedChildren: [] };
  }

  const resolved = await resolveSessionPathOr404(id, req);
  if ("response" in resolved) return resolved;

  // A chat omp moved to a new file (18.13.2+) is one row that stands in for
  // every earlier copy still on disk. They go with it, or the list would show
  // the chat again the moment the newer copy is gone. Newest first, so each
  // delete hands the forks it inherited one step further up the chain.
  const earlierCopies = await listSupersededCopies(id);
  const skippedChildren = await deleteSessionAndRelink(id, resolved.filePath);
  for (const copy of earlierCopies) skippedChildren.push(...(await deleteSessionAndRelink(copy.id, copy.path)));
  return { skippedChildren };
}

/**
 * Delete one session file with its artifacts and everything Cody filed under
 * its id, after re-attaching its direct children to its own parent (cascade
 * re-parent). Returns the children that could not be re-attached.
 */
async function deleteSessionAndRelink(id: string, filePath: string): Promise<Array<{ id: string; reason: string }>> {
  // Read only the bounded header before deleting.
  const deletedHeader = readSessionHeader(filePath);
  const deletedSessionId = deletedHeader?.id ?? id;
  const parentSession = deletedHeader?.parentSession;

  // Children reference their parent either by file path or by bare session id
  // (see resolveParentSessionId), so the grandparent has to be written back in
  // whichever form each child used. Resolve both forms up front.
  let grandparentPath: string | undefined;
  let grandparentId: string | undefined;
  if (parentSession) {
    const idForPath = await resolveSessionIdByPath(parentSession);
    if (idForPath) {
      grandparentPath = parentSession;
      grandparentId = idForPath;
    } else {
      const pathForId = await resolveSessionPath(parentSession);
      if (pathForId) {
        grandparentPath = pathForId;
        grandparentId = parentSession;
      }
    }
  }

  // Re-attach all direct children to this session's parent (cascade re-parent)
  // Scan sibling files in the same directory
  const targetPathKey = sessionPathKey(filePath);
  const dir = dirname(filePath);
  const skippedChildren: Array<{ id: string; reason: string }> = [];
  try {
    const readDirectorySync = Reflect.get(fsRuntime, "readdirSync") as typeof readdirSync;
    const files = readDirectorySync(dir).filter(
      (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey,
    );
    for (const file of files) {
      const childPath = join(dir, file);

      // Re-parenting rewrites the whole child file; a child at/above the
      // load ceiling would cause a huge allocation (RangeError) during the
      // read and a full-file rewrite. Skip it like a live session.
      try {
        if (statSync(childPath).size > MAX_SESSION_LOAD_BYTES) {
          // Report the real session id when the header is readable without
          // loading the whole file (bounded 64KB prefix read).
          let oversizedId = file;
          try {
            const fd = openSync(childPath, "r");
            try {
              const head = Buffer.alloc(64 * 1024);
              const bytes = readSync(fd, head, 0, head.length, 0);
              const lines = head.toString("utf8", 0, bytes).split("\n");
              const headerIndex = parseTitleSlotLine(lines[0] ?? "") ? 1 : 0;
              const parsed = JSON.parse(lines[headerIndex] ?? "{}") as { id?: unknown };
              if (typeof parsed.id === "string") oversizedId = parsed.id;
            } finally {
              closeSync(fd);
            }
          } catch {
            // Header unreadable — fall back to the basename.
          }
          skippedChildren.push({ id: oversizedId, reason: "session_child_too_large" });
          continue;
        }
      } catch {
        continue; // vanished between readdir and stat — not a child we can fix
      }
      // Parse phase: an unreadable or non-matching sibling is simply not a
      // child of the deleted session, so it must not be reported as skipped.
      let lines: string[];
      let headerIndex: number;
      let header: { type?: string; id?: string; parentSession?: string };
      let linkedByPath: boolean;
      try {
        lines = readFileSync(childPath, "utf8").split("\n");
        // v3 files carry a fixed-width title slot on line 1; the session
        // header is then line 2. The slot line is left byte-identical.
        headerIndex = parseTitleSlotLine(lines[0] ?? "") ? 1 : 0;
        header = JSON.parse(lines[headerIndex]) as typeof header;
        if (header.type !== "session" || !header.parentSession) continue;
        linkedByPath = sessionPathKey(header.parentSession) === targetPathKey;
        if (!linkedByPath && header.parentSession !== deletedSessionId) continue;
      } catch {
        continue;
      }

      // A live omp process owns its session file and flushes its whole
      // in-memory state on write — our rewrite would be clobbered by (or
      // interleaved with) its next flush.
      const childId = typeof header.id === "string" ? header.id : undefined;
      if (childId && getRpcSession(childId)?.isAlive?.()) {
        skippedChildren.push({ id: childId, reason: "session_child_live" });
        continue;
      }

      // Write the replacement in the same form the child used.
      header.parentSession = linkedByPath
        ? (grandparentPath ?? parentSession)
        : (grandparentId ?? parentSession);
      lines[headerIndex] = JSON.stringify(header);
      try {
        // Atomic: writeFileSync truncates first, so a crash or ENOSPC here
        // would permanently truncate a session the user did NOT delete.
        writeSessionFileAtomicSync(childPath, lines.join("\n"), "reparent");
      } catch {
        skippedChildren.push({ id: childId ?? file, reason: "session_child_rewrite_failed" });
      }
    }
  } catch { /* skip if dir unreadable */ }

  // Await the child's exit before unlinking: omp flushes session state on
  // shutdown and would recreate the file if it were still running.
  await getRpcSession(id)?.destroyAndWait?.("the chat was deleted");
  const aliases = new Set([id, deletedSessionId]);
  for (const alias of aliases) await forgetWirelessSession(alias);
  deleteSessionFileWithArtifacts(filePath);
  invalidateSessionPathCache(id);
  invalidateSessionListCache();
  forgetSession(deletedSessionId);
  forgetSessionLocalRouting(deletedSessionId);
  forgetSessionPreset(deletedSessionId);
  forgetSessionToolsets(deletedSessionId);
  removeSessionItems(deletedSessionId);
  // Last, once the engine that was writing there is gone.
  for (const alias of aliases) await removeDeletedSessionScratch(alias);
  return skippedChildren;
}
