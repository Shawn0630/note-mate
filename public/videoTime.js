/* Video playback positions: format seconds as h:mm:ss (or m:ss under an
   hour) for the Chapters panel's per-video position suffix.
   Pure functions — no DOM — so they are unit-testable in node. */
export function formatVideoSeconds(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}
