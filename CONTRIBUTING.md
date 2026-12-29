# Contributing

The most useful thing you can send is a report from a real wheel, good or bad.

## Tell me about your wheel

Run the demo (`npm run demo`), connect your wheel and press **Test direction**. Then open an issue with:

1. The wheel, its mode (PC, compatibility, console) and your operating system and browser.
2. Whether it pulled right first, then left.
3. What **Copy diagnostics** gives you.

If you've never tried force feedback from a page before, keep the strength limit low and your hands loose.

## Changing code

```bash
npm install
npm test
```

The tests run against pretend devices and compare every byte that goes to the wheel. If you change what is sent, say why, and on which wheel you tried it.

The wheel list lives in `src/devices.ts`. After a change there, `npm run docs:wheels` writes `docs/WHEELS.md` again.

Two things I'm strict about:

- **Safety.** Nothing may keep a force on the wheel longer than now. [docs/SAFETY.md](docs/SAFETY.md) is the list to keep.
- **Where code comes from.** Don't copy code from GPL drivers or from a maker's software. Reading them for facts (ids, report layouts) is fine. Say where a fact comes from.

## Licence

What you send comes under the same licence as the rest: [MIT with a credit condition](LICENSE).
