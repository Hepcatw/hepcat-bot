// Read exactly the MCP request provided by the parent. HTTP never leaves this process.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const base=process.env.HEPCAT_TEST_TEMP;
assert.ok(base && fs.existsSync(path.join(base,".fixture")));
assert.equal(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,base);
os.homedir=()=>base;
globalThis.fetch = async () => { throw Error("Offline"); };
await import("../../mcp/server.mjs");
