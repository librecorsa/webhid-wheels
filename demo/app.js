// SPDX-License-Identifier: LicenseRef-MIT-Credit
import { createForceLimiter, createWheel, gamepadUsbIds, revLightMask } from "/dist/index.js";
import { createFakeWheel } from "./fake-wheel.js";

const $ = (id) => document.getElementById(id);
const fake = new URLSearchParams(location.search).get("fake") === "1" ? createFakeWheel() : null;
$("fake-note").hidden = !fake;

const wheel = createWheel({ maxForce: 0.2, ...(fake ? { hid: fake.hid } : {}), onStatus: showStatus });
const limiter = createForceLimiter();

/** The force slider counts only while it is held: Stop lets go of it */
let holding = false;
/** Start time of a running test, else null */
let testSince = null;
let lightsSince = null;
let fakeAngle = 0;

const STATUS_TEXT = {
  idle: "Not connected.",
  connecting: "Connecting…",
  ready: "Connected.",
};
const PROTOCOLS = {
  "hid-pid": "HID PID",
  "logitech-classic": "Logitech classic",
  "logitech-hidpp": "Logitech HID++",
  thrustmaster: "Thrustmaster",
};
const LEVELS = { tested: "Tested", expected: "Expected, not tested", unknown: "Not known", no: "Does not work" };

function showStatus(status) {
  const ready = status.state === "ready";
  $("status").textContent = status.message ?? STATUS_TEXT[status.state] ?? status.code;
  $("name").textContent = status.device ?? "–";
  const info = wheel.info;
  $("protocol").textContent = PROTOCOLS[wheel.protocol] ?? "–";
  $("usb").textContent = info ? [info.vendorId, info.productId].map((n) => n.toString(16).padStart(4, "0")).join(":") : "–";
  $("support").textContent = info ? LEVELS[info.forceFeedback.level] : "–";
  $("disconnect").disabled = !ready;
  $("test").disabled = !ready;
  $("lights").disabled = !wheel.hasRevLights;
  $("rotation").disabled = !wheel.hasRotation;
  $("damper").disabled = !wheel.hasDamper;
  if (!ready) stop();
}

function letGo() {
  holding = false;
  $("force").value = "0";
}

function stop() {
  letGo();
  testSince = null;
  lightsSince = null;
  $("damper").value = "0";
  $("damper-out").textContent = "0 %";
  limiter.reset();
  wheel.stop();
}

/** A gentle pull to the right, then to the left; null when it is over */
function testForce(s) {
  const smooth = (a, b, x) => {
    const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return u * u * (3 - 2 * u);
  };
  const pull = (x) => smooth(0, 0.2, x) * (1 - smooth(0.8, 1, x));
  if (s > 2.3) return null;
  return s < 1 ? 0.25 * pull(s) : s < 1.3 ? 0 : -0.25 * pull(s - 1.3);
}

/** The steering axis as −1..1, from the pretend wheel or from the gamepad with the wheel's USB id */
function steering(dt) {
  if (fake) {
    // The pretend rim drifts towards where the force pushes it
    fakeAngle += (fake.state.force - fakeAngle) * Math.min(1, dt * 6);
    return { axis: fakeAngle, rotation: fake.state.rotation };
  }
  const info = wheel.info;
  for (const pad of navigator.getGamepads?.() ?? []) {
    const ids = pad && gamepadUsbIds(pad.id);
    if (!ids) continue;
    if (info && (ids.vendorId !== info.vendorId || ids.productId !== info.productId)) continue;
    return { axis: pad.axes[0] ?? 0, rotation: Number($("rotation").value) };
  }
  return null;
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const limit = Number($("limit").value) / 100;

  let target = holding ? (Number($("force").value) / 100) * limit : 0;
  if (testSince !== null) {
    const t = testForce((now - testSince) / 1000);
    if (t === null) testSince = null;
    else target = t;
  }
  const force = wheel.status.state === "ready" ? limiter.next(target, now) : 0;
  wheel.setForce(force);
  const percent = Math.round(Math.min(limit, Math.max(-limit, force)) * 100);
  $("force-out").textContent = `${percent > 0 ? "+" : ""}${percent} %`;

  if (!$("damper").disabled) wheel.setDamper(Number($("damper").value) / 100);

  let mask = 0;
  if (lightsSince !== null) {
    const s = (now - lightsSince) / 1000;
    if (s > 3) lightsSince = null;
    else mask = revLightMask(s, [0, 2], now);
  }
  wheel.setRevLights(mask);
  [...$("leds").children].forEach((led, i) => led.classList.toggle("on", Boolean(mask & (1 << i))));

  const at = steering(dt);
  const degrees = at ? Math.round((at.axis * at.rotation) / 2) : 0;
  $("rim-turn").setAttribute("transform", `rotate(${degrees})`);
  $("angle").textContent = at ? `${degrees}°` : "–";
  $("axis-hint").hidden = at !== null;
  requestAnimationFrame(frame);
}

$("connect").addEventListener("click", () => void wheel.connect());
$("disconnect").addEventListener("click", () => {
  stop();
  // A closed Wheel is done with: a fresh page starts over, and does not reconnect by itself
  void wheel.close().then(() => {
    for (const id of ["connect", "disconnect", "test", "lights", "rotation", "damper"]) $(id).disabled = true;
    $("status").textContent = "Disconnected. Reload the page to connect again.";
  });
});
$("stop").addEventListener("click", stop);
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" && e.code !== "Space") return;
    e.preventDefault();
    stop();
  },
  true
);
// Space on a focused button also clicks it when the key comes up: not after it stopped the wheel
window.addEventListener("keyup", (e) => e.code === "Space" && e.preventDefault(), true);

const force = $("force");
for (const type of ["pointerdown", "keydown"]) force.addEventListener(type, (e) => (holding = e.key !== "Escape" && e.code !== "Space"));
for (const type of ["pointerup", "pointercancel", "keyup", "blur", "change"]) force.addEventListener(type, letGo);
window.addEventListener("blur", stop);

$("limit").addEventListener("input", () => {
  const limit = Number($("limit").value);
  $("limit-out").textContent = `${limit} %`;
  wheel.maxForce = limit / 100;
});
$("invert").addEventListener("change", () => {
  stop();
  wheel.invert = $("invert").checked;
});
$("test").addEventListener("click", () => {
  stop();
  testSince = performance.now();
});
$("lights").addEventListener("click", () => (lightsSince = performance.now()));
$("rotation").addEventListener("input", () => {
  $("rotation-out").textContent = `${$("rotation").value}°`;
  wheel.setRotation(Number($("rotation").value));
});
$("damper").addEventListener("input", () => ($("damper-out").textContent = `${$("damper").value} %`));
$("copy").addEventListener("click", async () => {
  const text = await wheel.diagnose();
  $("report").textContent = text;
  $("report").hidden = false;
  try {
    await navigator.clipboard.writeText(text);
    $("copy").textContent = "Copied";
  } catch {
    $("copy").textContent = "Select the text below to copy it";
  }
});

showStatus(wheel.status);
requestAnimationFrame(frame);
if (fake) void wheel.connect();
else void wheel.reconnect();
