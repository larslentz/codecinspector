// The live indicator panel: masking lights, overs, original level, status and safe level.
import { LIGHT_EDGES_HZ } from './detect.js';
import { HOP } from './nmr.js';

const UPDATE_MS = 95, MASK_HOLD_MS = 300, BAR_HOLD_MS = 2000, BAR_FULL_DB = 9;
const $ = (id) => document.getElementById(id);
const hz = (f) => (f < 1000 ? `${Math.round(f)} Hz` : `${(f / 1000).toFixed(1)} kHz`);
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
// -40 to -12 dBFS takes the left half of the meter and -12 to 0 the right half.
export const meterPosition = (peak) => {
  const db = 20 * Math.log10(peak || 1e-9);
  return db <= -12 ? Math.max(0, (db + 40) / 28) * 0.5 : 0.5 + Math.min(1, (db + 12) / 12) * 0.5;
};

export const peakOverDb = (result) => result.overDb.reduce((m, v) => Math.max(m, v), 0);
const hasOverload = (result) => !!result?.regions?.some((r) => r.type === 'overload');

export function createPanel({ state, player, startWorker }) {
  const main = $('mask-main');
  const lights = LIGHT_EDGES_HZ.slice(0, 9).map((low, i) => {
    const node = document.createElement('i');
    node.className = 'light';
    node.setAttribute('role', 'img');
    node.dataset.range = `${hz(low)} – ${hz(LIGHT_EDGES_HZ[i + 1])}`;
    $('mask-bands').children[Math.floor(i / 3)].firstElementChild.append(node);
    return node;
  });

  let codec = null, lastPos = null, lastUpdate = 0, latched = false, held = 0, heldAt = 0, heldSource = false;
  let maskAt = Array(9).fill(-Infinity);
  // A jump starts the holds and the over light afresh, so the panel shows the new place and not the old one.
  function resetHolds() { latched = false; lastPos = null; lastUpdate = 0; held = 0; heldAt = 0; heldSource = false; maskAt.fill(-Infinity); }

  function light(node, on, label) {
    node.classList.toggle('on', on);
    const text = `${label}: ${on ? 'Worth a listen' : 'Masked'}`;
    if (node.title !== text) { node.title = text; node.setAttribute('aria-label', text); }
  }

  function renderOverLight() {
    const node = $('over-light');
    node.classList.toggle('on', latched);
    node.title = latched ? 'Over detected. Click to clear.' : 'No over';
    node.setAttribute('aria-label', node.title);
    setText($('over-text'), latched ? 'Over' : 'No over');
  }

  function inputMeter(from, to) {
    const channels = state.info.channels, box = $('input-meter');
    if (box.childElementCount !== channels) box.replaceChildren(...Array.from({ length: channels }, (_, c) => {
      const row = document.createElement('div');
      row.innerHTML = `<small>${channels === 1 ? 'Mono' : c ? 'R' : 'L'}</small><span class="bar level"><i></i></span>`;
      return row;
    }));
    const last = state.levels.length / channels - 1;
    for (let c = 0; c < channels; c++) {
      let peak = 0;
      for (let k = Math.min(last, Math.floor(from / 1024)); k <= Math.min(last, Math.floor(to / 1024)); k++) peak = Math.max(peak, state.levels[k * channels + c]);
      box.children[c].querySelector('i').style.width = `${(100 * meterPosition(peak)).toFixed(1)}%`;
    }
  }

  // ---------- safe level ----------
  function stopSearch() { state.safeWorker?.terminate(); state.safeWorker = null; }

  function renderSafe() {
    const result = state.results[player.codec], found = state.safe[player.codec], searching = !!state.safeWorker;
    $('safe-row').hidden = !hasOverload(result);
    setText($('safe'), searching ? 'Cancel search' : 'Find safe level');
    $('safe').disabled = !!state.running;
    setText($('safe-result'), searching ? `Finding safe level… ${Math.round(state.safeProgress * 100)}%`
      : !found ? ''
      : found.db === null ? 'No safe level was found for this codec.'
      : `Lower your master by ${found.db.toFixed(1)} dB to avoid overloads with this codec.`);
    // "All selected" is only claimed when every checked codec was analyzed and has an answer.
    const all = !searching && found && state.checked.length > 1 && state.checked.every((c) => {
      const r = state.results[c];
      return r && !r.error && (peakOverDb(r) <= 0 || state.safe[c]?.db != null);
    });
    $('safe-all').hidden = !all;
    setText($('safe-all'), all ? `Safe for all selected codecs: lower by ${Math.max(...state.checked.map((c) => state.safe[c]?.db || 0)).toFixed(1)} dB` : '');
  }

  function findSafe() {
    if (state.safeWorker) { stopSearch(); renderSafe(); return; }
    const wanted = state.checked.length > 1 ? state.codecs : [player.codec];
    const targets = wanted.map((c) => ({ codec: c, peakDb: peakOverDb(state.results[c]) })).filter((t) => t.peakDb > 0 && state.safe[t.codec]?.db == null);
    if (!targets.length) return;
    state.safeError = false; state.safeProgress = 0;
    const worker = (state.safeWorker = startWorker());
    const fail = () => { stopSearch(); state.safeError = true; renderSafe(); };
    worker.onerror = fail;
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') state.safeProgress = data.value;
      else if (data.type === 'safe') state.safe[data.codec] = { db: data.db };
      else if (data.type === 'done') stopSearch();
      else if (data.type === 'error') return fail();
      renderSafe();
    };
    worker.postMessage({ type: 'safe', file: state.file, info: state.info, targets });
    renderSafe();
  }

  // ---------- live values ----------
  function update(pos, now = performance.now()) {
    if (player.codec !== codec) { codec = player.codec; latched = false; resetHolds(); renderOverLight(); }
    else if (now - lastUpdate < UPDATE_MS) return;
    lastUpdate = now;
    const result = state.results[codec];
    if (!result?.lights) return;
    // While playing, look at everything passed since the last update so short moments are not skipped.
    const fs = state.info.sampleRate;
    const from = player.playing && lastPos !== null && pos > lastPos && pos - lastPos < fs / 2 ? lastPos + 1 : pos;
    lastPos = pos;

    const frame = (p) => Math.max(0, Math.min(result.lights.length - 1, Math.floor((p - HOP / 2) / HOP)));
    let bits = 0;
    for (let k = frame(from); k <= frame(pos); k++) bits |= result.lights[k] || 0;
    lights.forEach((node, i) => {
      if (bits & (1 << i)) maskAt[i] = now;
      light(node, now - maskAt[i] < MASK_HOLD_MS, node.dataset.range);
    });
    const masking = lights.some((node) => node.classList.contains('on'));
    light(main, masking, 'All ranges');

    const window = (p) => Math.min(result.overDb.length - 1, Math.floor(p / result.overWindow));
    let over = 0, source = false;
    for (let w = window(from); w <= window(pos); w++) {
      if (result.overDb[w] <= 0) continue;
      over = Math.max(over, result.overDb[w]);
      source ||= !!result.sourceOver[w];
    }
    if (over > 0) latched = true;
    if (over >= held || now - heldAt > BAR_HOLD_MS) { held = over; heldAt = now; heldSource = source; }
    renderOverLight();
    $('over-bar').style.width = `${(100 * Math.min(1, held / BAR_FULL_DB)).toFixed(1)}%`;
    $('over-bar').parentElement.title = held > 0 ? 'Decoded peak is over full scale' : 'No over';
    $('over-source').hidden = !(held > 0 && heldSource);
    inputMeter(from, pos);

    const attack = result.regions.some((r) => r.type === 'attack' && pos >= r.start && pos < r.end);
    setText($('panel-status'), player.error ? 'That audio could not be prepared.'
      : state.safeError ? 'The safe level could not be worked out.'
      : state.running || state.safeWorker ? 'Analyzing'
      : player.preparing ? 'Preparing'
      : over > 0 ? 'Possible overload: lowering the level may help'
      : masking || attack ? 'Worth a listen: caused by the codec, not your level'
      : hasOverload(result) ? 'Ready'
      : 'No overloads found');
    renderSafe();
  }

  $('over-light').onclick = () => { latched = false; renderOverLight(); };
  $('safe').onclick = findSafe;

  return {
    update,
    resetHolds,
    reset() { stopSearch(); codec = null; latched = false; resetHolds(); renderOverLight(); $('safe-result').textContent = $('safe-all').textContent = ''; $('panel-status').textContent = 'Ready'; },
  };
}
