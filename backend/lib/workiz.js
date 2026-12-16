// Loads the Workiz customer snapshot if it is present.
//
// workiz-data.js holds real customer PII, so it is gitignored and absent from any deploy
// built from the GitHub repo. Without this guard a missing file crashes every function
// that imports billing.js. When the file is missing, WORKIZ is empty and the backfill
// simply finds no Workiz match; the live Workiz API (WORKIZ_API_KEY) still works.
let WORKIZ = {};
try {
  ({ WORKIZ } = await import("./workiz-data.js"));
} catch (e) {
  if (e && e.code !== "ERR_MODULE_NOT_FOUND") throw e;
}
export { WORKIZ };
