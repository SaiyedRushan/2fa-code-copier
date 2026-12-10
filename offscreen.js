// Hidden helper page. The service worker has no clipboard and no audio, so it asks this page.

function copy(text) {
  const box = document.getElementById('clip');
  box.value = text;
  box.select();
  const ok = document.execCommand('copy'); // navigator.clipboard needs focus, which this page never has
  box.value = '';
  return ok;
}

// Two rising sine notes: short, clear, not alarming.
function chime() {
  const ctx = new AudioContext();
  const start = ctx.currentTime + 0.02;
  [
    [880, 0],
    [1318.5, 0.13],
  ].forEach(([freq, delay]) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const t = start + delay;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.22, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.6);
  });
  setTimeout(() => ctx.close(), 1200);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.type === 'copy') sendResponse({ ok: copy(msg.text) });
  if (msg.type === 'chime') {
    chime();
    sendResponse({ ok: true });
  }
});
