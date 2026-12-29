# Wheels

<!-- Written by scripts/wheels-doc.mjs from src/devices.ts. Do not edit by hand: npm run docs:wheels -->

Force feedback over WebHID, in Chrome or Edge on a computer. Steering and pedals come from the browser's Gamepad API, which this package does not replace.

| Level | Meaning |
|---|---|
| Tested | Force feedback has been confirmed on the wheel |
| Expected | The commands are the ones the wheel takes. Not tried on it |
| Unknown | May or may not work. Not tried |
| No | A web page cannot drive its force feedback |

A wheel that is not listed works if the browser sees HID PID force-feedback reports for it. Logitech and Thrustmaster wheels are the exception: only the listed ones are driven.

| Wheel | Level | Commands | USB ids | Notes |
|---|---|---|---|---|
| MOZA R9 V2 + KS | Tested | HID PID | `346e:0002` `346e:0012` | I drive this one: force feedback works end to end in Chrome or Edge |
| Other MOZA, Simucube 2, VRS, OpenFFBoard and other HID PID bases | Expected | HID PID | `346e:0000` `346e:0010` `346e:0004` `346e:0014` `346e:0005` `346e:0015` `346e:0006` `346e:0016` `16d0:0d61` `16d0:0d60` `16d0:0d5f` `0483:a355` `0483:cb52` `1209:ffb0` | Not tried. Uses the standard HID PID force feedback |
| Simagic, Cammus, Asetek, Fanatec DD (PC mode), Thrustmaster DD | Unknown | HID PID | `0483:0522` `3670:0500` `3670:0501` `3670:0502` `3416:0301` `3416:0302` `2433:f300` `2433:f301` `2433:f303` `2433:f306` `0eb7:0020` `0eb7:0006` `0eb7:0007` `044f:b6a1` | Not tried. Works only if the browser sees HID PID force-feedback reports |
| PXN V99 | Tested | HID PID | `11ff:3245` | Force feedback in Chrome on Windows, confirmed by one player. The V10 shares the id |
| Logitech G25, G27, Driving Force GT, G29 and G923 for PlayStation (PC mode) | Expected | Logitech classic | `046d:c299` `046d:c29b` `046d:c29a` `046d:c24f` `046d:c266` | Not tried. Rev lights on the G27, G29 and G923 for PlayStation |
| Logitech G920 and G923 for Xbox | Expected | Logitech HID++ | `046d:c262` `046d:c26e` | Not tried. Logitech G HUB has to switch the wheel to PC mode |
| Logitech G PRO, Driving Force Pro | No | – | `046d:c268` `046d:c272` `046d:c298` | A web page cannot drive their force feedback |
| Thrustmaster T300RS, T-GT II, T248, TX, TS-XW and TS-PC | Unknown | Thrustmaster | `044f:b66e` `044f:b66f` `044f:b66d` `044f:b696` `044f:b669` `044f:b692` `044f:b689` | Not tried. The wheel has to be out of its start-up mode |
| Thrustmaster T150, TMX | Unknown | HID PID | `044f:b677` `044f:b67f` | Not tried. Needs a browser that sees their HID PID reports (Chrome on Windows) |
| Thrustmaster T500RS | No | – | `044f:b65e` | A web page cannot drive its force feedback |
| Fanatec CSL Elite | Unknown | HID PID | `0eb7:0005` `0eb7:0e03` | Not tried. Works only if the browser sees HID PID force-feedback reports |
