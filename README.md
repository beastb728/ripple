# Ripple

> **Work in progress.** Everything runs in simulation, but gestures from a real hand don't work yet. See the status table below.

Touchless gestures for any laptop, using only sound. Wave at your laptop to scroll, pause, skip or turn a page. No camera, no extra hardware, works in the dark.

The speaker plays a steady tone at 18–21 kHz. A hand moving toward the laptop reflects it back slightly higher in pitch, a hand moving away slightly lower (about 117 Hz at 1 m/s for a 20 kHz tone). The microphone hears the shift and software reads it as movement.

"Ripple" is a working name. This is an early prototype: the software is complete and tested against a simulator, the tone has been confirmed on one real laptop, and gesture recognition from a real hand is still unproven. The status table below is kept honest.

**Try it without any hardware:** `npm install && npm run dev`, open `/lab.html`, press **Start simulated (no mic)**.

## What has and has not been verified

| | Status |
|---|---|
| Signal processing, recogniser, calibration, hopping, custom gestures | Tested against a physics simulation of speaker, hand and microphone (`npm test`, 28 tests) |
| Lab page and landing site | Run and checked in a browser in simulated mode |
| Can a real laptop produce and hear the tone? | **Yes, on one laptop** (see below). Tested from the command line, not through the browser |
| Gestures from a real hand | **Not tested.** Nobody has yet waved at it knowingly. This is what is left of the week-1 gate |
| Chrome extension | Loads and passes a 10-step end-to-end check in Chrome for Testing 143 with a fake microphone (`scripts/e2e-extension.mjs`): install, switch a tab on, offscreen audio starts, a gesture scrolls the page, switch off |
| Neural network | Trained on **simulated** gestures only. It proves the pipeline end to end; it has never seen a real laptop |
| Distance, data over sound, breathing | Pass in simulation only |

### First real-hardware result (one laptop, 12 November 2026)

Intel sof-hda-dsp laptop, built-in speakers at 30% system volume, built-in digital microphone, measured with `scripts/hw-test.ts`:

- All of 18.0–20.5 kHz were heard at 37–53 dB above the surrounding noise. 21 kHz was marginal (25–42 dB between runs).
- Holding 20.5 kHz for 12 s through the real pipeline: 32–38 dB signal, **no false gestures**.
- Holding 19 kHz gave only 24–25 dB, and the first version of the pipeline fired **seven false gestures in 12 s** on it. That led to the `minSnrDb` guard (30 dB): below it nothing is recognised and the state reports `signal: 'weak'`. With the guard, the same condition gives none.
- The tone's level wanders by 4–25% on its own. The interference rule that watches for a wobbling tone was loosened to sit well above that.
- Partway through, Bluetooth earbuds connected and the system moved all sound to them. The microphone heard nothing. That led to the `lost` / `found` events, so the product can say "sound has moved to headphones" rather than fail silently.
- The default microphone on this machine was the empty headset jack, which records pure silence. Calibration reports that as "could not hear the tone at all"; choosing the right input device is something the UI does not yet help with.

A second session (wave test, 20 s holds with a start cue) added:

- The same 20.5 kHz tone arrived about 20 dB weaker than before at identical volume settings, and the guard correctly refused to recognise anything. Any single frequency can sit in a deep, position-dependent fade, so the engine now hops to another tone when the signal stays weak for two seconds.
- At 18.5 kHz the signal was clean (47 dB, steady to ±8% for 18.6 s) and no gestures fired. It is **not confirmed that anyone was waving** during that run, so this is either a clean false-trigger result or evidence that a real hand reflects less than the 10% threshold assumes. Settling that is the next experiment.

Open questions from these sessions: a 19 kHz tone read about 25 dB weaker when held for 12 s than in a 0.7 s burst seconds earlier (speaker protection? room standing waves? not yet understood), and it is unknown whether anyone was moving near the laptop during the runs.

Run it yourself (Linux, PulseAudio tools): `npx tsx scripts/hw-test.ts`. Sit still for the false-trigger check, or wave during the 12 s hold and see what it recognises.

## Quick start

```bash
npm install
npm run dev        # landing site at /, Lab at /lab.html
npm test           # 28 tests against the simulator
npm run build      # library → dist/lib, site → dist/site, extension → dist/extension
```

In the Lab, **Start simulated (no mic)** shows everything working with a virtual hand. **Start with microphone** is the real thing: use the laptop's own speakers (not headphones or Bluetooth) at 50–70% volume, then run **Calibrate**.

To load the extension: `npm run build:ext`, open `chrome://extensions`, turn on Developer mode, **Load unpacked**, choose `dist/extension`.

## Layout

```
src/core/         the engine (this is the npm library)
  audio.ts          tone generation + microphone capture (AudioWorklet), or a simulated room
  dsp.ts            4096-sample Hann FFT every 1024 samples → band picture around each tone
  recognizer.ts     segmenter + stage-one rules: push, pull, tap, double tap, swipes
  ripple.ts         the public API; presence, interference hopping, custom gestures
  calibration.ts    finds the best tone and volume for a laptop
  ml.ts             patch buffer, ONNX classifier, custom-gesture matching
  ranging.ts        stretch: distance by chirp echo timing
  modem.ts          stretch: data over sound (16-FSK)
  breathing.ts      stretch, experimental: breathing rate from carrier phase
  sim.ts            physics model used by tests, the Lab's simulated mode and synthetic data
src/lab/          the test bench (week-1 test page, calibration, recorder, measurements)
src/site/         landing page and the demo game "Skim"
extension/        Chrome MV3 extension: offscreen audio, popup, settings, site profiles
training/         PyTorch training script → ONNX
scripts/          synthetic data generator, extension build, extension e2e check
compat/           public list of laptops that work (empty until real laptops are tested)
```

## Library

Not published to npm yet. Build it with `npm run build:lib` (output in `dist/lib`) or import from `src/core`.

```ts
import { ripple } from 'ripple-gestures';

ripple.on('push', () => video.pause());
```

The shared `ripple` starts itself on the visitor's first click or key press (browsers require that before audio or a microphone prompt). For control, use the class:

```ts
import { Ripple } from 'ripple-gestures';

const r = new Ripple({ stereo: true, mode: 'cooking' });
button.onclick = () => r.start();

r.on('gesture', (g) => console.log(g.type, g.speed, g.latencyMs));
r.on('swipe-right', () => slides.next());
r.on('motion', (m) => window.scrollBy(0, m.velocity * 40)); // faster hand, faster scroll
r.on('leave', () => video.pause());                          // user walked away
r.on('return', () => video.play());
r.on('hop', (h) => console.log('moved tone because', h.reason));

await r.calibrate();                    // best tone + quietest volume, saved for next time
await r.recordCustom('circle', 10);     // ten examples, then:
r.on('custom', (c) => console.log(c.name));
await r.useModel('/models/ripple.onnx', ort); // swap the rules for the network
```

Events: `push` `pull` `tap` `double-tap` `swipe-left` `swipe-right` `gesture` (any of those) `custom` `motion` `leave` `return` `hop` `lost` `found` `frame` `segment` `state` `error`.

`new Ripple({ source: 'sim' })` runs with no hardware at all, which is handy for developing against it.

## How the signal processing works

- 48 kHz, 4096-sample Hann window, hop 1024: about 47 frames a second, 11.7 Hz per bin.
- 300 Hz either side of each tone is analysed (25 bins a side). Tones are snapped to bin centres so they do not leak.
- Microphone echo cancellation, noise suppression and auto gain are all off; otherwise the browser removes the tone.
- Per frame: find the tone peak and normalise by it; subtract the resting spectrum learned in the first second; measure how far shifted energy reaches above the tone (approach) and below it (retreat); sum the energy on each side; reject weak shifts.
- One departure from the original plan: instead of scanning outward and stopping at the first gap, the whole side is searched for the furthest bin over threshold that has a neighbour. A hand moving at steady speed produces a peak *detached* from the tone, which a stop-at-gap scan misses entirely.
- Broadband bursts (claps, key clicks) light up both far edges of the band at once and are discarded.
- Stereo: a different tone from each speaker. A sideways swipe moves toward one speaker and away from the other, so the two bands shift in opposite directions.

Latency from the end of a movement to the gesture event is about 85 ms in simulation (four quiet frames end a segment). Taps wait a further 420 ms to see whether a second tap makes it a double tap.

## Machine learning

Stage one is rules (in `recognizer.ts`). Stage two is a small CNN, about 26k parameters and 100 KB, that takes a 2 × 32 × 50 patch (two bands, ~0.7 s, 50 bins) and outputs a class and a 64-number embedding.

```bash
npm run synth -- --count 6000 --out training/data/synth.json   # simulated gestures
pip install -r training/requirements.txt
python training/train.py --data "training/data/*.json" --out public/models/ripple.onnx
```

Real data comes from the Lab's **Record & model** tab: pick a label, arm the recorder, gesture, download. Those files go in `training/data/` alongside (or instead of) the synthetic set. Record the `none` class generously: typing, reaching for a cup, people walking past. That class is what keeps false triggers down.

Custom gestures use the embedding (or a simple pooled patch when no network is loaded) and match a new movement to the nearest of the user's ten examples. No retraining.

The numbers that matter, all measurable in the Lab's **Measure** tab: false triggers per hour, detection rate per gesture, delay from gesture to action, and the share of laptops that pass calibration.

## Extension

- The service worker cannot use audio, so the engine lives in an offscreen document created with reasons `USER_MEDIA` and `AUDIO_PLAYBACK` (checked against the Chrome offscreen API reference, November 2026).
- Offscreen documents cannot show a permission prompt, so the microphone is granted once from the settings page, which opens on install.
- The offscreen document exists only while the tab in front is one you switched on. Switch tabs and the tone and the microphone stop.
- A page with Ripple on shows a small "Ripple on" pill, which flashes the action when a gesture lands.
- Profiles are chosen from the page: video, slides, PDF, recipe, or plain reading. Modes (cooking, sheet music, presentation, accessibility) override them.

Known limits: Chrome's built-in PDF viewer cannot be scrolled by an extension (PDF.js viewers work). Slide controls send synthetic arrow keys, which some sites ignore. The content script is declared for all URLs so it survives navigation; it does nothing until a tab is switched on.

Anonymous counts are opt-in and, as shipped, go nowhere: `TELEMETRY_ENDPOINT` in `extension/background.ts` is empty. Point it at a small free-tier endpoint when there is one.

## Privacy and safety

- Raw audio never leaves the device and is never stored. The recorder saves only the small band pictures.
- Only the narrow band around the tone is analysed, far above speech.
- The tone plays only where the user turns it on, with a visible indicator, at a capped gain (`maxGain`, 0.6). Calibration then picks the lowest gain that works.
- Children, teenagers and pets can hear 18 kHz. Calibration tries 21 kHz first and works down.

## Prior art and novelty (searched November 2026)

This is not new, and that matters for how it is pitched.

- **The technique** is SoundWave (Gupta, Morris, Patel, Tan; CHI 2012, Microsoft Research and University of Washington): 18–22 kHz tone, laptop speaker and microphone, Doppler shift. [Paper page](https://www.microsoft.com/en-us/research/publication/soundwave-using-doppler-effect-sense-gestures/).
- **Patents exist.** Microsoft holds a family titled "User control gesture detection" that describes capturing speaker-originated sound with the microphone and detecting Doppler shift: [EP2795434B1](https://patents.google.com/patent/EP2795434B1/en) and [WO2013096023A1](https://patents.google.com/patent/WO2013096023A1/en). A separate US patent, 9,176,589, covers gesture recognition with notebook speakers and a microphone using Doppler shift. Whether any of these is in force, where, and whether this code would infringe has **not** been assessed. That needs a patent attorney before any commercial use.
- **Browser versions already exist.** [doppler.js](https://github.com/DanielRapp/doppler) by Daniel Rapp (2015) implements SoundWave with the Web Audio API, and [AudioScroll](https://github.com/hgarrereyn/AudioScroll-Extension) is a Chrome extension built on it that scrolls pages with hand movement. [ultrasound-motion-webapp](https://github.com/jake-g/ultrasound-motion-webapp) is another.

What the search did not turn up, and so what Ripple can honestly claim over those: named gestures rather than a raw left/right bandwidth number, per-laptop calibration, stereo swipes, presence, interference handling, site profiles, a trained classifier with a data pipeline, and measured false-trigger figures. The claim is "a finished, measured product built on a known technique", not "a new idea".

## Still owed before treating this as a product

- **A hand.** Wave at it on real hardware and tune the thresholds.
- **More laptops.** One has passed the tone test; the compatibility list needs many.
- **The browser audio path** on real hardware (Chrome's capture pipeline, not just PulseAudio).
- **A patent opinion** (see above).
- A measured false-trigger rate over hours, not seconds.
- Microphone and speaker device selection in the UI.
- A backend for the opt-in counts and the compatibility list.

## Licence

MIT. See [LICENSE](LICENSE). Note the patent section above: the licence covers this code, not third-party patents on the technique.
