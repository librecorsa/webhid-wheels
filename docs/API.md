# API

```js
import { connectWheel } from "@librecorsa/webhid-wheels";

button.onclick = async () => {
  const wheel = await connectWheel({ maxForce: 0.3 });
  function frame() {
    wheel.setForce(forceFromMyGame()); // -1..1, + turns the rim right
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
};
```

Call `setForce` every frame. A force that is not renewed for 250 ms is zeroed. See [SAFETY.md](SAFETY.md).

WebHID needs Chrome or Edge on a computer, and a page on `https` or `localhost`. The browser only shows its device picker from a click.

## Getting a wheel

| Export | What it does |
|---|---|
| `isWebHidSupported()` | Whether this browser and page have WebHID |
| `connectWheel(options?)` | Opens the picker and resolves to a ready `Wheel`. Rejects with a `WheelError` otherwise. Call it straight from a click |
| `reconnectWheel(options?)` | The wheel the user allowed earlier, without a picker. `null` when there is none. Rejects with a `WheelError` when a wheel is there and cannot be set up |
| `createWheel(options?)` | A `Wheel` that is not connected yet, for an app that shows its status from the start |

```js
const wheel = createWheel({ onStatus: (s) => label.textContent = s.message ?? s.state });
void wheel.reconnect();                       // page load
button.onclick = () => void wheel.connect();  // first time
```

## `WheelOptions`

| Option | Default | |
|---|---|---|
| `maxForce` | `0.3` | Cap on the force, 0..1. Let the player raise it |
| `invert` | `false` | For a wheel that turns the wrong way |
| `rotationDeg` | the wheel's own | Rotation lock to lock, where the wheel takes it from a page |
| `preferDevice` | none | `{ vendorId, productId }` of the wheel that steers, when several devices are allowed |
| `onStatus` | none | Called on every status change |
| `hid` | `navigator.hid` | A `HidApiLike`: a fake wheel, or a test |
| `deps` | the real clock | `FfbDeps`: `now`, `setTimer`, `clearTimer`, `sleep`, for tests |
| `page` | `window` and `document` | `PageEvents`, or `null` to listen to neither (that turns off the tab and page guards) |

## `Wheel`

| Member | |
|---|---|
| `setForce(force)` | −1..1, + turns the rim right. Cheap to call every frame |
| `stop()` | Zero force and the wheel's own effects, rev lights off, now |
| `close()` | Zero force, then release the wheel. The object is done with afterwards |
| `connect()`, `reconnect()` | Resolve to `true` when a wheel is ready |
| `status` | `{ state, code, device, message }` |
| `onStatus(listener)` | Returns a function that unsubscribes |
| `name` | The wheel's name, or `null` |
| `protocol` | `"hid-pid"`, `"logitech-classic"`, `"logitech-hidpp"`, `"thrustmaster"` or `null` |
| `info` | A `WheelInfo` for the connected wheel, or `null` |
| `vendorId` | The USB vendor id of the wheel in use or last tried, or `null` |
| `maxForce` | Read or set the cap. A lower cap applies at once |
| `invert` | Read or set. A change zeroes the force |
| `hasRotation`, `setRotation(deg)` | Logitech and Thrustmaster command sets |
| `hasRevLights`, `setRevLights(mask)` | Logitech G27, G29, G923 for PlayStation. Bit 0 is the first light |
| `hasDamper`, `setDamper(0..1)` | The wheel's own damper (HID PID) |
| `hasFriction`, `setFriction(0..1)` | The wheel's own friction (HID PID). The first value above 0 sets the wheel up again |
| `hasInertia`, `setInertia(0..1)` | The same, for inertia |
| `preferDevice(ids)` | Which device steers |
| `setSuspended(on, keepRotation?)` | Let go while another program drives the wheel, then take it back |
| `diagnose()` | A plain-text report for a bug report. It lists the allowed HID devices |

The damper, friction and inertia are zeroed by `stop()`. Renew them every frame, like the force.

## Status

`WheelState` is `"unsupported"`, `"idle"`, `"connecting"`, `"ready"` or `"error"`. `message` is plain English. `WheelStatusCode` is stable, so you can show your own words:

| Code | Meaning |
|---|---|
| `idle` | Nothing connected, nothing to report |
| `unsupported-browser` | No WebHID |
| `pair` | No wheel allowed on this site yet: connect from a click |
| `none-selected` | The picker was closed |
| `disconnected` | Unplugged or switched off |
| `connecting`, `retrying` | Being set up |
| `ready` | Takes force |
| `picker-failed`, `devices-failed` | The browser could not ask for, or list, devices |
| `no-force-feedback` | No force feedback a page can drive |
| `unsupported-interface` | A driven wheel, on an interface without its commands |
| `unsupported-wheel` | A Logitech or Thrustmaster model that is not driven |
| `startup-mode` | A Thrustmaster wheel that has not been switched out of its start-up id |
| `open-refused` | The system would not open it. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) |
| `write-refused` | The system would not send its commands |
| `setup-failed`, `write-failed` | It failed to set up, or stopped taking writes |
| `restart-loop` | It kept restarting, so it is left alone |
| `suspended` | Held off with `setSuspended` |

`WheelError` carries `code`, `message`, `device`, `vendorId` and `diagnostics`.

## Force limiter

An optional helper in front of `setForce`: a cap, a slew limit and a soft start.

```js
const limiter = createForceLimiter({ maxForce: 0.5, maxChangePerSecond: 20, softStartS: 0.3 });
wheel.setForce(limiter.next(force));
limiter.reset(); // after a crash, a restart or a teleport
```

`createForceLimiter(options)` returns a `ForceLimiter`: `next(force, nowMs?)` and `reset()`. `ForceLimiterOptions` are the three above. Only a growing force is slowed. Letting go is never delayed.

## Rev lights

```js
if (wheel.hasRevLights) wheel.setRevLights(revLightMask(rpm, [6000, 7400], performance.now()));
```

`revLightMask` lights one of the `REV_LIGHT_COUNT` (5) lights per fifth of the range and flashes all of them from its top.

## The wheel list

| Export | |
|---|---|
| `lookupWheel(vendorId, productId)` | `WheelInfo`: the listed device, the maker, and `forceFeedback` |
| `wheelSupport(vendorId, productId)` | `WheelSupport`: `level`, `protocol`, `note` |
| `knownDevice(vendorId, productId)` | The listed `KnownDevice`, or `null` |
| `wheelMakerOf(vendorId)` | A sim-racing maker that alone uses the vendor id, or `null` |
| `gamepadUsbIds(gamepad.id)` | The USB ids inside a Gamepad API id, or `null` |
| `KNOWN_DEVICES`, `WHEEL_MAKER_VENDORS`, `WHEEL_SUPPORT` | The data. [WHEELS.md](WHEELS.md) is made from `WHEEL_SUPPORT` |

Types: `KnownDevice`, `DeviceKind`, `DeviceMode`, `PedalLayout`, `SupportLevel`, `WheelProtocol`, `WheelSupportRow`.

To bind the force to the wheel that steers:

```js
const ids = gamepadUsbIds(navigator.getGamepads()[0]?.id ?? "");
if (ids) wheel.preferDevice(ids);
```

## Linux

```js
if (wheel.status.code === "open-refused" && hidPlatform(navigator.userAgent) === "linux") {
  show(udevCommands(wheel.vendorId)); // a WheelError has vendorId too
}
```

`hidPlatform(userAgent)` returns a `HidPlatform`: `"windows"`, `"mac"`, `"linux"` or `"other"`. `isHidOpenRefusal(message)` tells Chrome's refusal to open from other errors. `udevCommands(vendorId)` returns the two terminal lines, and `UDEV_RULE_FILE` is the file they write.

## Other exports

`IDLE_ZERO_MS` (250), `VERSION`, and the types `UsbIds`, `HidApiLike`, `HidDeviceLike`, `FfbDeps`, `PageEvents`.

## Lower level

`@librecorsa/webhid-wheels/protocol` exports the pieces underneath: the PID descriptor parser and report builders, the writer, each protocol's setup and teardown, and the `WheelDriver` class. Its forces are raw PID magnitudes: **+ pushes the rim left**. It has no strength cap and no hidden-tab stop. Use the main entry unless you need these. This part may change between versions.
