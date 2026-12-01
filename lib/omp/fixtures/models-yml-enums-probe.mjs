// Bun script: print the model enums ONE installed omp's models.yml schema is built
// from (pi-catalog's own exports), so a test can tell what that engine accepts that
// Cody does not list. The schema probe next to it answers the opposite question
// (does the engine accept what Cody offers).
//
//   bun models-yml-enums-probe.mjs <omp package root>
//
// Prints {runnerApis: string[], tokenizers: string[] | null} as JSON on stdout.
// `tokenizers` is null where the engine keeps its tokenizer list inline in the
// schema instead of exporting it (omp before 19.4.0).
const [root] = process.argv.slice(2);
const catalog = await import(`${root}/node_modules/@oh-my-pi/pi-catalog/src/index.ts`);
process.stdout.write(JSON.stringify({
  // `web-search` is built in: no models.yml entry can name it (see model-kinds.ts).
  runnerApis: Object.keys(catalog.RUNNER_API_KINDS).filter((api) => api !== "web-search"),
  tokenizers: catalog.MODEL_TOKENIZERS ?? null,
}));
