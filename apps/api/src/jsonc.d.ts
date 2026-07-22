// `.jsonc` files are bundled as raw text (wrangler `[[rules]] type = "Text"`),
// so importing one yields the file contents as a string. We parse it with
// jsonc-parser at load. (Distinct from `.json`, which TS resolves via
// resolveJsonModule into a typed object.)
declare module "*.jsonc" {
  const content: string;
  export default content;
}
