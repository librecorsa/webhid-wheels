# Troubleshooting

`wheel.diagnose()` (the demo's **Copy diagnostics** button) gives a text report. Attach it to a bug report.

## There is no device picker

WebHID is in Chrome and Edge on a computer, on `https` or `localhost`. The picker only opens from a click.

## Linux: "Failed to open the device"

Only root may open a HID device out of the box. This udev rule gives the logged-in user the wheel (replace `346e` with your wheel's vendor id, which `lsusb` shows):

```sh
echo 'KERNEL=="hidraw*", ATTRS{idVendor}=="346e", MODE="0660", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/70-webhid-wheels.rules
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Then unplug the wheel and plug it in again. A browser installed as a Flatpak or Snap may need its own permission too.

## The wheel is not in the list, or has no force feedback

- A wheel in a console mode may not be a HID device at all. Logitech G920 and G923 for Xbox start in Xbox mode: switch them to PC mode in Logitech G HUB. A G923 for PlayStation has to be in PC mode.
- Fanatec and some other bases have a PC mode and a console mode. Use PC mode.
- A wheel that shows no HID PID force feedback to the browser, and is not a listed Logitech or Thrustmaster wheel, cannot be driven from a page.

## Thrustmaster: "still in its start-up mode"

A Thrustmaster base first shows itself as `044f:b65d` (or `b664`, `b69c`, `b691`, `b688`) without force feedback. A driver switches it to its own id: Thrustmaster's on Windows, `hid-tminit` on Linux. A web page cannot. macOS has no Thrustmaster driver.

## Connected, but no force

- Close the maker's app, or any other game or browser tab that may hold the wheel's force feedback.
- Turn the wheel's own centring spring off in its software.
- Check the strength in the wheel's software and `maxForce` in the app.
- Make sure your app calls `setForce` every frame, and that the tab is visible.

## The wheel pulls the wrong way

Set `invert`. The Logitech and Thrustmaster directions come from the Linux drivers and are not confirmed on a wheel.

## It worked, then stopped

`status` says why. A wheel that keeps restarting after its setup is left alone (`restart-loop`): check its firmware and USB cable, then connect again.
