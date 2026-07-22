// Ensure a real waitlists.jsonc exists before the Worker is bundled.
//
// The real config file is gitignored (it holds each deployer's identity +
// sealed secrets), but src/config/index.ts imports it as a Text module, so the
// bundler needs SOME file present. On a fresh clone we seed it from the checked-
// in example. Never clobbers an existing file (idempotent, safe on every build).
import { copyFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "src", "config");
const real = join(dir, "waitlists.jsonc");
const example = join(dir, "waitlists.example.jsonc");

if (!existsSync(real)) {
  copyFileSync(example, real);
  console.log("[ensure-config] seeded src/config/waitlists.jsonc from the example");
}
