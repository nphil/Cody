// A stand-in for omp's mnemopi/config.ts: the same bank rules for the scoping modes, nothing else.
export function computeMnemopiBankScope(configured, cwd, scoping) {
  const shared = configured || "default";
  const project = `${String(cwd).split("/").filter(Boolean).pop() ?? "root"}-${configured ?? "x"}`;
  if (scoping === "global") return { baseBank: shared, bank: shared, globalBank: shared, retainBank: shared, recallBanks: [shared] };
  return { baseBank: shared, bank: project, globalBank: shared, retainBank: project, recallBanks: [project] };
}
