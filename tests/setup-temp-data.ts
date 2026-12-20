// Loaded before every test file (see the "test" script). Points picam's preset store at a throwaway
// directory, so running the suite on the Pi can never overwrite the real data/presets.json.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "picam-test-"));
process.env["PICAM_PRESETS_FILE"] ??= path.join(dir, "presets.json");
process.env["PICAM_THUMBNAILS_DIR"] ??= path.join(dir, "thumbnails");
process.env["PICAM_HEALTH_LOG_FILE"] ??= path.join(dir, "health-log.jsonl");
