// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Writes docs/WHEELS.md from the wheel list: `npm run docs:wheels` */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { WHEEL_SUPPORT } from "../dist/index.js";

const LEVELS = {
  tested: ["Tested", "Force feedback has been confirmed on the wheel"],
  expected: ["Expected", "The commands are the ones the wheel takes. Not tried on it"],
  unknown: ["Unknown", "May or may not work. Not tried"],
  no: ["No", "A web page cannot drive its force feedback"],
};
const PROTOCOLS = { "hid-pid": "HID PID", "logitech-classic": "Logitech classic", "logitech-hidpp": "Logitech HID++", thrustmaster: "Thrustmaster" };
const hex = (n) => n.toString(16).padStart(4, "0");

export function wheelsDoc() {
  const rows = WHEEL_SUPPORT.map(
    (r) =>
      `| ${r.wheel} | ${LEVELS[r.level][0]} | ${r.protocol ? PROTOCOLS[r.protocol] : "–"} | ${r.ids.map((i) => `\`${hex(i.vendorId)}:${hex(i.productId)}\``).join(" ")} | ${r.note} |`
  );
  return [
    "# Wheels",
    "",
    "<!-- Written by scripts/wheels-doc.mjs from src/devices.ts. Do not edit by hand: npm run docs:wheels -->",
    "",
    "Force feedback over WebHID, in Chrome or Edge on a computer. Steering and pedals come from the browser's Gamepad API, which this package does not replace.",
    "",
    "| Level | Meaning |",
    "|---|---|",
    ...Object.values(LEVELS).map(([name, text]) => `| ${name} | ${text} |`),
    "",
    "A wheel that is not listed works if the browser sees HID PID force-feedback reports for it. Logitech and Thrustmaster wheels are the exception: only the listed ones are driven.",
    "",
    "| Wheel | Level | Commands | USB ids | Notes |",
    "|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  writeFileSync(new URL("../docs/WHEELS.md", import.meta.url), wheelsDoc());
}
