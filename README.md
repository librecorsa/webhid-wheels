<div align="center">

<a href="https://librecorsa.org"><img src="media/banner.jpg" alt="WebHID Wheels by LibreCorsa" width="100%" /></a>

<p>
  <a href="#quick-start"><b>Quick start</b></a>
  &nbsp;·&nbsp;
  <a href="docs/API.md">API</a>
  &nbsp;·&nbsp;
  <a href="docs/WHEELS.md">Wheels</a>
  &nbsp;·&nbsp;
  <a href="docs/SAFETY.md">Safety</a>
  &nbsp;·&nbsp;
  <a href="docs/TROUBLESHOOTING.md">Troubleshooting</a>
  &nbsp;·&nbsp;
  <a href="#credit-librecorsa">Credit rule</a>
  &nbsp;·&nbsp;
  <a href="https://librecorsa.org">Play LibreCorsa</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/hCZCvsksgH">Discord</a>
</p>

<p>
  <img alt="Chrome and Edge" src="https://img.shields.io/badge/runs%20in-Chrome%20·%20Edge-F5F7FA?labelColor=08090D&logo=googlechrome&logoColor=white" />
  <img alt="TypeScript types included" src="https://img.shields.io/badge/types-included-00E5FF?labelColor=08090D&logo=typescript&logoColor=white" />
  <img alt="No dependencies" src="https://img.shields.io/badge/dependencies-0-FF2A3C?labelColor=08090D" />
  <a href="LICENSE"><img alt="MIT licence with a credit condition" src="https://img.shields.io/badge/licence-MIT%20%2B%20credit-CCFF00?labelColor=08090D" /></a>
  <a href="https://buymeacoffee.com/alpyalayg"><img alt="Buy me a coffee" src="https://img.shields.io/badge/buy%20me%20a%20coffee-alpyalayg-FFDD00?labelColor=08090D&logo=buymeacoffee&logoColor=white" /></a>
</p>

</div>

A web page can turn a racing wheel. Chrome and Edge let it talk to USB devices directly, so your player clicks a button, picks their wheel and feels the road. There's nothing to install.

I wrote this for [LibreCorsa](https://librecorsa.org), my racing sim that runs in the browser, and it drives the wheels there. Here it is on its own, so your game can have it too.

## Quick start

```bash
npm install @librecorsa/webhid-wheels
```

```js
import { connectWheel } from "@librecorsa/webhid-wheels";

button.onclick = async () => {
  const wheel = await connectWheel({ maxForce: 0.3 }); // 30 % of the wheel's strength

  function frame() {
    wheel.setForce(steeringForce()); // -1 is full left, 1 is full right
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
};
```

The browser shows its own list of devices, and only after a click. Next time, `reconnectWheel()` finds the same wheel without asking.

Steering and pedals come from the browser's [Gamepad API](https://developer.mozilla.org/docs/Web/API/Gamepad_API), as with any other controller. This package adds the force, and on some wheels the rev lights, the rotation, the damper and the friction.

Works with plain JavaScript, React, Three.js, Babylon.js or whatever you use. [API.md](docs/API.md) has everything it can do.

## Try it without writing code

```bash
git clone https://github.com/librecorsa/webhid-wheels
cd webhid-wheels
npm install
npm run demo
```

<img src="media/demo.png" alt="The demo page: connect a wheel, set a strength limit, test the direction, and a big stop button" width="100%" />

Add `?fake=1` to the address and it runs with a pretend wheel, which is handy for building your settings page.

## Which wheels work

| | |
| :-- | :-- |
| **Tried and working** | MOZA R9 V2, PXN V99 |
| **Should work** | Other MOZA bases, Simucube 2, VRS, OpenFFBoard and other wheels that follow the USB force feedback standard. Logitech G25, G27, G29, G920, G923 and Driving Force GT |
| **May work** | Simagic, Cammus, Asetek, Fanatec, and Thrustmaster T300, T-GT II, T248, TX, TS-XW, TS-PC, T150 and TMX |
| **Won't work** | Logitech G PRO, Driving Force Pro, Thrustmaster T500RS |

[WHEELS.md](docs/WHEELS.md) has the full list with USB ids. If your wheel is under "should" or "may", you'd help a lot by trying it and telling me what happened.

Firefox and Safari don't let a page talk to USB devices. For those, and for the wheels that won't work here, there's the [force feedback bridge](https://github.com/librecorsa/librecorsa-ffb-bridge), a small program that runs next to the browser.

## Safety

A direct drive wheel is strong enough to hurt your hands, so the package lets go in every case I could think of: no new force for 250 ms, a hidden tab, a closed page, an unplugged wheel, a write that fails. [SAFETY.md](docs/SAFETY.md) lists them all, and what it can't do.

The force is capped at 30 % until you raise `maxForce`. Leave that to your players, and give them a direction test and a stop button.

## Credit LibreCorsa

You can use this for anything, also in something you sell. There is one rule: **your website, game or app has to show its users where the wheel support comes from.**

<a href="https://librecorsa.org"><img src="media/wheel-support-by-librecorsa.svg" alt="Wheel support by LibreCorsa" height="48" /></a>

Put this badge or this line where you show your credits, for example on your About page:

```html
Wheel support by <a href="https://librecorsa.org">LibreCorsa</a>
```

If you have no such page, put it in the footer of your website or at the top of your documentation. One credit is enough, also if you use the bridge too. The badge comes [for dark](media/wheel-support-by-librecorsa.svg) and [light](media/wheel-support-by-librecorsa-on-light.svg) pages and [in one colour](media/wheel-support-by-librecorsa-mono.svg).

The exact words are in the [LICENSE](LICENSE): MIT with this one condition added.

## Support my work

This is free, and so is the game it comes from. If it saved you some work, you can [buy me a coffee](https://buymeacoffee.com/alpyalayg). You don't have to.

## More

- [CONTRIBUTING.md](CONTRIBUTING.md): tell me about your wheel, or fix something
- [LibreCorsa](https://librecorsa.org), [its code](https://github.com/librecorsa/librecorsa), [Discord](https://discord.gg/hCZCvsksgH) and [r/librecorsa](https://www.reddit.com/r/librecorsa/)

From [LibreCorsa](https://librecorsa.org), created by [Velosoft Studios](https://velosoft.dev).

Wheel and brand names belong to their makers, who have no part in this project.
