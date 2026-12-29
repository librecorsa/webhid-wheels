// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The docs follow the code */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const load = (path: string) => import(new URL(path, import.meta.url).href);

await test("docs/WHEELS.md is up to date (npm run docs:wheels)", async () => {
  const { wheelsDoc } = await load("../scripts/wheels-doc.mjs");
  assert.equal(read("../docs/WHEELS.md").replaceAll("\r\n", "\n"), wheelsDoc());
});

await test("docs/API.md names every export of the main entry", async () => {
  const doc = read("../docs/API.md");
  const missing = Object.keys(await load("../dist/index.js")).filter((name) => !doc.includes(name));
  assert.deepEqual(missing, []);
});
