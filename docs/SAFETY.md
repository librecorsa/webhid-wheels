# Safety

A direct-drive wheel can hurt you. Start with a low `maxForce`, hold the rim for the first test, and keep its power switch in reach.

## What stops the force

| Trigger | What happens |
|---|---|
| `setForce` is not called for 250 ms | Force zeroed. Other calls (rev lights, damper) do not keep an old force on |
| No call of any kind for 250 ms | Force and the wheel's own effects zeroed, rev lights off |
| The tab is hidden | Zeroed at once. It stays zero while hidden, and does not come back by itself |
| `pagehide` (the page is closed or left) | The stop commands are handed to the browser at once, without waiting |
| The page comes back from the back/forward cache | The wheel is set up again, at zero |
| `stop()` | Force, effects and rev lights off |
| `close()` | Force zeroed, the wheel released and closed |
| The wheel is unplugged | Writing stops. A force asked earlier is never sent to the wheel that comes back |
| A write hangs for 1 s | Counted as failed |
| 3 writes fail in a row | The wheel is torn down and the status says why |
| The wheel restarts within a minute of its setup, twice in a row | It is left alone until you connect again |
| A setup fails half way | What was already set up is undone and the device closed |
| `setSuspended(true)` | The wheel is released |

## What limits the force

- `setForce` takes −1..1. Anything that is not a finite number is zero.
- `maxForce` caps it, at 0.3 unless you set another. A lower cap applies to a held force at once.
- One write is in flight at a time, at least 2 ms apart, always with the newest value.
- `createForceLimiter` adds a slew limit and a soft start. It is optional: without it, a step from 0 to full goes to the wheel as it is.

## What is given back on release

| Commands | On release |
|---|---|
| HID PID | Zero force, effects stopped and freed, Stop All, actuators disabled |
| Logitech classic | Force off, rev lights off, 900° if the rotation was changed, centring spring on |
| Logitech HID++ | Zero force, effect stopped and removed, rotation put back, centring spring back |
| Thrustmaster | Level 0, effect stopped, full rotation if it was changed, closed |

A page that is closing sends a shorter set for HID PID: zero force, condition effects at 0, Stop All.

## What it cannot do

- A page that has crashed or frozen cannot send anything. The effect on the wheel has no end time, so the wheel may hold the last force until the browser is closed or the wheel is switched off. I have not tested what each wheel does then.
- The 250 ms stop runs on a timer of the page. A page whose main thread is blocked stops late.
- A stop sent while the page is closing is not guaranteed to arrive.
- Leaving the window without hiding the tab (another program in front) does not stop the force. Call `stop()` on `blur` if your app should.
- These guards are covered by tests against fake devices. They have not each been tried on real wheels.
