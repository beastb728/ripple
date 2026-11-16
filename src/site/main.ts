import '../ui/style.css';
import { Ripple } from '../core';
import { Visualiser } from '../ui/visualiser';
import { SkimGame } from './game';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const game = new SkimGame($<HTMLCanvasElement>('game'));
const status = $('status');
let ripple: Ripple | null = null;

game.onScore = (score, lives) => {
  $('score').textContent = `${score}`;
  $('lives').textContent = '●'.repeat(lives) + '○'.repeat(3 - lives);
};
game.onOver = () => { $('lives').textContent = '○○○'; };

// Keyboard and pointer always work, so the game is playable on any machine.
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (e.code === 'Space' || e.code === 'ArrowUp') { e.preventDefault(); game.skip(e.shiftKey ? 1 : 0.55); }
  if (e.code === 'ArrowDown') { e.preventDefault(); game.dive(); }
});
$('game').addEventListener('pointerdown', () => game.skip(0.55));
$('playKeys').onclick = () => { game.start(); status.textContent = 'Space or click to skip (hold Shift for a big one), ↓ to drop.'; };

$('playWave').onclick = async () => {
  if (ripple) { game.start(); return; }
  status.textContent = 'Asking for the microphone…';
  const r = new Ripple();
  try {
    await r.start();
  } catch (err) {
    status.textContent = (err as Error).name === 'NotAllowedError'
      ? 'Microphone refused. You can still play with the keyboard: Space to skip, ↓ to drop.'
      : `Could not start audio (${(err as Error).message}). Keyboard still works: Space to skip.`;
    return;
  }
  ripple = r;
  const band = $<HTMLCanvasElement>('band');
  band.hidden = false;
  const vis = new Visualiser(band);
  let weak = 0, told = false;
  r.on('frame', (f) => {
    vis.draw(f.bands, !f.ready);
    // If the microphone cannot hear the tone, say so rather than leaving the visitor waving at nothing.
    weak = f.bands[0].snrDb < 18 ? weak + 1 : 0;
    if (weak > 140 && !told) {
      told = true;
      status.innerHTML = 'Your microphone can barely hear the tone. Use the laptop\'s own speakers (not headphones), turn the volume up, or <a href="./lab.html">calibrate in the Lab</a>. Keyboard still works.';
    }
  });
  r.on('lost', () => { status.textContent = 'The microphone can no longer hear the tone. Is sound going to headphones or Bluetooth? Keyboard still works.'; });
  r.on('state', (s) => { if (!told && s.signal !== 'lost') status.textContent = s.signal === 'weak' ? 'The tone is too faint to trust. Turn the volume up a little.' : s.ready ? 'Listening. Wave toward the screen to skip; pull back to drop.' : 'Hold still for a second while it learns the room…'; });
  // Faster hand, higher skip: 0.3 m/s is a gentle wave, 1.5 m/s a sharp one.
  const strength = (speed: number) => (speed - 0.3) / 1.2;
  r.on('push', (g) => game.skip(strength(g.speed)));
  r.on('tap', (g) => game.skip(strength(g.speed)));
  r.on('double-tap', (g) => game.skip(strength(g.speed)));
  r.on('pull', () => game.dive());
  $('playWave').textContent = 'Restart';
  game.start();
};
