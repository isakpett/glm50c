/* Lasermåler – measuring and cut-list tool for the Bosch GLM 50 C.
 *
 * Plain JavaScript, no build step. Sections:
 *   1. Config          5. Rendering
 *   2. Helpers         6. Laser (Bluetooth)
 *   3. State           7. Actions
 *   4. Calculations    8. Wiring + start
 *
 * All lengths are stored in metres; the unit setting only affects display and input.
 */
'use strict';
(() => {
  /* ======================================================================
   * 1. Config
   * ==================================================================== */
  const APP_VERSION = '16';
  const APP_DATE = '29.11.2026';

  // Bosch MT protocol over BLE (documented frames only – see project notes; never send guessed bytes).
  const BLE = {
    service: '00005301-0000-0041-5253-534f46540000',
    characteristic: '00004301-0000-0041-5253-534f46540000',
    sync: Uint8Array.of(0xC0, 0x55, 0x02, 0x01, 0x00, 0x1A),        // send every button measurement
    measure: Uint8Array.of(0xC0, 0x40, 0x00, 0xEE),                 // measure now
    backlightOff: Uint8Array.of(0xC0, 0x48, 0x00, 0x62),
    backlightOn: Uint8Array.of(0xC0, 0x47, 0x00, 0x20),
  };
  const MAX_RETRIES = 12, RETRY_MS = 4000, MEASURE_TIMEOUT_MS = 6000;

  const KEYS = {
    session: 'glm50c.session.v2', legacy: 'glm50c.measurements.v1', unit: 'glm50c.unit',
    addCm: 'glm50c.listverkAddCm', kerf: 'glm50c.kerfMm', run: 'glm50c.runMarks', dark: 'glm50c.laserDark',
    custom: 'glm50c.customModes', spacing: 'glm50c.spacing', senter: 'glm50c.senter', calc: 'glm50c.calc',
  };
  const UNITS = { m: { f: 1, d: 3 }, cm: { f: 100, d: 1 }, mm: { f: 1000, d: 0 } };
  const DEFAULTS = { addCm: 1.4, kerfMm: 3 };
  const CALC_DEFAULTS = { stCC: 0.6, stW: 0.048, plPW: 1.2, plPH: 2.4, plS: 10, klB: 0.145 };
  const PALETTE = ['#7C5CD6', '#D6457F', '#0E8AA8', '#5E8C1A', '#C2362B', '#8A6A12'];

  /* ======================================================================
   * 2. Helpers
   * ==================================================================== */
  const $ = id => document.getElementById(id);
  const store = {
    get(key, fallback) { try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep working */ } },
  };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // Create an element: el('span', { className: 'x', textContent: 'y' }, child1, child2)
  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(c => c != null && c !== false));
    return node;
  }
  // Big value with a small unit: <el>123<small>mm</small></el>
  function setValue(node, value, small) {
    node.replaceChildren(String(value));
    if (small) node.append(el('small', { textContent: small }));
  }
  // Short facts separated by a thin divider (styled by .parts)
  function setParts(node, parts) {
    node.classList.add('parts');
    node.replaceChildren(...parts.filter(Boolean).map(p => el('span', { textContent: p })));
  }
  function flash(node) { node.classList.remove('flash'); void node.offsetWidth; node.classList.add('flash'); }

  const formatters = {};
  const numberFormat = (min, max) => (formatters[min + '-' + max] ||=
    new Intl.NumberFormat('nb-NO', { minimumFractionDigits: min, maximumFractionDigits: max }));
  const fmtNum = (v, d) => numberFormat(d, d).format(v);
  const fmtTime = t => new Date(t).toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit' });
  const unitInfo = () => UNITS[settings.unit];
  const fmt = m => fmtNum(m * unitInfo().f, unitInfo().d);                       // list precision
  const fineDecimals = () => unitInfo().d + 1;                                    // marking precision
  const fmtFine = m => fmtNum(m * unitInfo().f, fineDecimals());
  const fmtInput = m => numberFormat(0, fineDecimals()).format(m * unitInfo().f); // no trailing ",0"
  const fmtOptional = (v, d = 1) => fmtNum(v, v % 1 ? d : 0);
  const parseNumber = s => { const v = parseFloat(String(s).replace(/\s/g, '').replace(',', '.').replace('−', '-')); return Number.isFinite(v) ? v : null; };
  const parseLen = s => { const v = parseNumber(s); return v == null ? null : v / unitInfo().f; };
  const signedCm = cm => `${cm < 0 ? '−' : '+'}${fmtNum(Math.abs(cm), 1)} cm`;

  /* ======================================================================
   * 3. State (stored only on this phone)
   * ==================================================================== */
  const settings = {
    unit: UNITS[store.get(KEYS.unit, 'mm')] ? store.get(KEYS.unit, 'mm') : 'mm',
    addCm: validNumber(store.get(KEYS.addCm, DEFAULTS.addCm), DEFAULTS.addCm),
    kerfMm: validNumber(store.get(KEYS.kerf, DEFAULTS.kerfMm), DEFAULTS.kerfMm),
    runMarks: store.get(KEYS.run, false) === true,
    laserDark: store.get(KEYS.dark, false) === true,
  };
  function validNumber(v, fallback) { return Number.isFinite(v) && v >= 0 ? v : fallback; }

  // Session: numbers count up from 1 and never change when a piece is deleted.
  let session = store.get(KEYS.session, null) || migrateLegacy();
  function migrateLegacy() {
    const old = store.get(KEYS.legacy, []).slice().sort((a, b) => a.t - b.t);
    const s = { nextNo: old.length + 1, plankUsed: 0, items: old.map((i, n) => ({ id: i.id, no: n + 1, t: i.t, m: i.m, add: i.add || 0 })) };
    store.set(KEYS.session, s);
    return s;
  }
  const saveSession = () => store.set(KEYS.session, session);

  let customModes = store.get(KEYS.custom, []);
  if (!Array.isArray(customModes)) customModes = [];
  const saveCustom = () => store.set(KEYS.custom, customModes);

  const spacing = Object.assign({ L: null, n: 10, w: 0.048, ends: 'gap', calc: 'count', g: 0.1 }, store.get(KEYS.spacing, {}));
  const senter = Object.assign({ L: null }, store.get(KEYS.senter, {}));
  const calc = Object.assign({ tab: 'st', dir: 'ligg', open: false }, store.get(KEYS.calc, {}));
  calc.v = Object.assign({}, CALC_DEFAULTS, calc.v || {});
  const saveSpacing = () => store.set(KEYS.spacing, spacing);
  const saveSenter = () => store.set(KEYS.senter, senter);
  const saveCalc = () => store.set(KEYS.calc, calc);

  const ui = {
    mode: 'kutt',               // always opens in Kutt liste, so an addition is never on by surprise
    showing: 'newest',          // big number: newest piece, or 'next' (lowest number left) after a delete
    calcTarget: null,           // calculator field the laser fills
    editingId: null,
  };

  /* ======================================================================
   * 4. Calculations (pure)
   * ==================================================================== */
  const finalLength = it => it.m + (it.add || 0);
  const sortedPieces = () => session.items.slice().sort((a, b) => a.no - b.no);
  const customOf = mode => typeof mode === 'string' && mode.startsWith('c:') ? customModes.find(c => 'c:' + c.id === mode) : null;

  // What the current mode adds to each new measurement (locked in when measured).
  function modeAddition(mode = ui.mode) {
    if (mode === 'listverk') return { add: settings.addCm / 100, cm: settings.addCm, label: 'Listverk vinduer' };
    const c = customOf(mode);
    if (c) return { add: c.addCm / 100, cm: c.addCm, label: c.name, tag: c.name, color: c.color };
    return { add: 0, cm: 0, label: 'Kutt liste' };
  }
  const additionText = it => it.add
    ? `${it.tag || 'Listverk'}: ${fmt(it.m)} ${it.add < 0 ? '−' : '+'} ${fmt(Math.abs(it.add))} ${settings.unit}` : '';

  // Running marks from the plank end: end of piece i = plank already used + pieces 1..i + blades between.
  function runningMarks(pieces) {
    const marks = new Map();
    let pos = session.plankUsed || 0;
    pieces.forEach((it, i) => { pos += (i ? settings.kerfMm / 1000 : 0) + finalLength(it); marks.set(it.id, pos); });
    return marks;
  }

  // Studs: one flush at each end; inner studs at c/c with the leftover split equally between both end fields.
  function studCentres(L, cc, w) {
    if (!(L > w && cc > w && w > 0)) return null;
    const first = w / 2, last = L - w / 2, span = last - first;
    const centres = [first];
    if (span > cc) {
      const inner = Math.max(0, Math.ceil(span / cc - 2 - 1e-9));                   // full c/c fields in the middle
      const end = (span - inner * cc) / 2;
      for (let i = 0; i <= inner; i++) centres.push(first + end + i * cc);
    }
    centres.push(last);
    return centres;
  }

  // Lik avstand: gap for a count, and the count whose gap is nearest a wanted gap.
  function gapFor(L, n, w, ends) {
    if (!Number.isInteger(n) || n < 1 || (ends === 'piece' && n < 2)) return null;
    const free = L - n * w;
    if (free < 0) return null;
    return ends === 'gap' ? free / (n + 1) : free / (n - 1);
  }
  function countFor(L, g, w, ends) {
    if (w + g <= 0) return null;
    const exact = ends === 'gap' ? (L - g) / (w + g) : (L + g) / (w + g);
    let best = null;
    for (const n of [Math.floor(exact), Math.ceil(exact)]) {
      const gap = gapFor(L, n, w, ends);
      if (gap != null && (!best || Math.abs(gap - g) < Math.abs(best.gap - g))) best = { n, gap };
    }
    return best;
  }

  /* ======================================================================
   * 5. Rendering
   * ==================================================================== */
  function render(flashId) {
    if (customOf(ui.mode) === undefined && ui.mode.startsWith('c:')) ui.mode = 'kutt';   // its custom mode was deleted
    const inCalc = ui.mode === 'kalk';
    const custom = customOf(ui.mode);

    document.body.dataset.mode = custom ? 'custom' : ui.mode;
    if (custom) document.body.style.setProperty('--mode', custom.color); else document.body.style.removeProperty('--mode');
    document.querySelectorAll('[data-unit]').forEach(b => b.setAttribute('aria-pressed', b.dataset.unit === settings.unit));
    renderModeButtons();
    renderBottomBar(inCalc);

    $('readoutCard').classList.toggle('hidden', inCalc);
    $('listCard').classList.toggle('hidden', inCalc);
    $('calcCard').classList.toggle('hidden', !inCalc);

    if (inCalc) renderCalc();
    else renderMeasuring(flashId);
    markLaserTarget();
  }

  let modeButtonsKey = '';
  function renderModeButtons() {
    const row = $('modeRow');
    const key = JSON.stringify(customModes.map(c => [c.id, c.name, c.color]));
    if (key !== modeButtonsKey) {                      // rebuild custom buttons only when they changed
      modeButtonsKey = key;
      row.querySelectorAll('.custom-mode').forEach(b => b.remove());
      for (const c of customModes) {
        const b = el('button', { type: 'button', className: 'custom-mode', textContent: c.name || 'Uten navn' });
        b.dataset.mode = 'c:' + c.id;
        b.style.setProperty('--c', c.color);
        row.insertBefore(b, $('modeKalk'));
      }
    }
    row.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === ui.mode));
  }

  function renderBottomBar(inCalc) {
    const canMeasure = laser.connected();
    const show = !inCalc || canMeasure;
    const bar = $('bottomBar');
    bar.classList.toggle('hidden', !show);
    bar.classList.toggle('with-measure', canMeasure && !inCalc);
    bar.classList.toggle('measure-only', inCalc);
    $('measureBtn').classList.toggle('hidden', !canMeasure);
    ['addManual', 'openSaw', 'newSession'].forEach(id => $(id).classList.toggle('hidden', inCalc));
    document.body.classList.toggle('has-bottombar', show);
  }

  function renderMeasuring(flashId) {
    const pieces = sortedPieces();
    const marks = settings.runMarks ? runningMarks(pieces) : null;
    const ma = modeAddition();
    const hasAddition = ui.mode !== 'kutt';

    $('lvBadge').classList.toggle('hidden', !hasAddition);
    $('lvBadge').textContent = `${signedCm(ma.cm)} på hvert mål`;

    // Big number: the newest piece, or the next one to cut after a delete
    const shown = ui.showing === 'newest'
      ? session.items.reduce((a, b) => (!a || b.no > a.no ? b : a), null)
      : pieces[0] || null;
    $('which').textContent = shown ? '#' + shown.no : '';
    $('which').classList.toggle('next', ui.showing === 'next' && !!shown);
    if (shown) {
      setValue($('value'), fmt(finalLength(shown)), settings.unit);
      setParts($('sub'), [
        marks && marks.has(shown.id) ? `Merk ved ${fmt(marks.get(shown.id))} ${settings.unit}` : '',
        additionText(shown), fmtTime(shown.t)]);
    } else {
      $('value').textContent = '–';
      setParts($('sub'), [laser.connected() ? 'Trykk på måleknappen på laseren' : 'Koble til laseren for å starte']);
    }
    if (flashId) flash($('value'));

    // Running marks switch
    $('runToggle').setAttribute('aria-pressed', settings.runMarks);
    $('runInfo').textContent = `Sagblad ${fmtOptional(settings.kerfMm)} mm` +
      (settings.runMarks ? (session.plankUsed ? `, brukt av planken ${fmt(session.plankUsed)} ${settings.unit}` : ', ny planke') : '');
    $('sawPlank').classList.toggle('hidden', !settings.runMarks);
    $('newPlank').classList.toggle('hidden', !settings.runMarks);

    // Piece list
    $('list').replaceChildren(...pieces.map(it => pieceRow(it, marks, it.id === flashId)));
    $('empty').classList.toggle('hidden', pieces.length > 0);
    $('left').textContent = pieces.length ? `${pieces.length} igjen` : '';
    if (!$('saw').classList.contains('hidden')) renderSaw(pieces, marks);
  }

  const TRASH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';
  function pieceRow(it, marks, isNew) {
    const no = el('span', { className: 'no', textContent: it.no });
    if (it.tagColor) { no.style.background = it.tagColor; no.style.color = '#fff'; }
    const dist = el('span', { className: 'dist' });
    setValue(dist, fmt(finalLength(it)), settings.unit);
    const mark = marks ? el('span', { className: 'mark' }, el('small', { textContent: 'Merk ved' }), `${fmt(marks.get(it.id))} ${settings.unit}`) : null;
    const meta = el('span', { className: 'meta' });
    setParts(meta, [additionText(it), fmtTime(it.t)]);
    const del = el('button', { type: 'button', className: 'del', innerHTML: TRASH_ICON });
    del.append('Slett');
    del.dataset.id = it.id;
    del.setAttribute('aria-label', `Slett nummer ${it.no}`);
    const li = el('li', { className: 'piece' + (it.add && !it.tag ? ' lv' : '') + (isNew ? ' flash' : '') },
      no, el('div', { className: 'info' }, dist, mark, meta), del);
    li.dataset.id = it.id;
    return li;
  }

  function renderSaw(pieces, marks) {
    const [cur, next] = pieces;
    $('sawLeft').textContent = pieces.length ? `${pieces.length} igjen` : '';
    $('sawCut').disabled = !cur;
    $('sawNext').classList.toggle('hidden', !next);
    if (!cur) {
      $('sawNo').textContent = ''; $('sawLabel').classList.add('hidden');
      $('sawLen').textContent = 'Alt er kuttet';
      $('sawRaw').textContent = ''; $('sawMark').replaceChildren();
      return;
    }
    $('sawNo').textContent = '#' + cur.no;
    // With running marks on, the mark is what you need at the saw, so it gets the huge number.
    $('sawLabel').textContent = 'Merk ved';
    $('sawLabel').classList.toggle('hidden', !marks);
    setValue($('sawLen'), fmt(marks ? marks.get(cur.id) : finalLength(cur)), settings.unit);
    $('sawRaw').textContent = additionText(cur);
    $('sawMark').replaceChildren(...(marks ? [el('small', { textContent: 'Lengde' }), `${fmt(finalLength(cur))} ${settings.unit}`] : []));
    if (next) $('sawNext').textContent = `Deretter #${next.no}: ${fmt(finalLength(next))} ${settings.unit}` +
      (marks ? `, merk ved ${fmt(marks.get(next.id))}` : '');
  }

  // ---- Calculators ----
  function renderCalc() {
    document.querySelectorAll('#calcCard .u').forEach(e => { e.textContent = settings.unit; });
    $('kaHome').classList.toggle('hidden', !!calc.open);
    $('kaHead').classList.toggle('hidden', !calc.open);
    document.querySelectorAll('.tile').forEach(t => t.setAttribute('aria-current', t.dataset.ka === calc.tab));
    document.querySelectorAll('.calc-panel').forEach(p => p.classList.toggle('hidden', !calc.open || p.id !== 'ka-' + calc.tab));
    const title = document.querySelector(`.tile[data-ka="${calc.tab}"] b`);
    $('kaName').textContent = title ? title.textContent : '';
    if (!calc.open) return;
    ({ st: renderStuds, pl: renderPlates, kl: renderCladding, rv: renderSquare, sp: renderSpacing, ce: renderSenter })[calc.tab]();
  }

  function renderStuds() {
    const v = calc.v, centres = studCentres(v.stL, v.stCC, v.stW);
    $('stRows').replaceChildren();
    if (!centres) {
      $('stN').textContent = '–';
      $('stSub').textContent = v.stL ? 'Sjekk c/c og stenderbredde' : 'Mål eller skriv inn vegglengden';
      return;
    }
    setValue($('stN'), centres.length, centres.length === 1 ? 'stender' : 'stendere');
    const endField = centres[1] - centres[0];
    $('stSub').textContent = centres.length > 2
      ? `Endefelt ${fmtFine(endField)} ${settings.unit} i begge ender, c/c ${fmtFine(v.stCC)} i midten`
      : `Bare én stender i hver ende (felt ${fmtFine(endField)} ${settings.unit})`;
    $('stRows').replaceChildren(...centres.map((c, i) =>
      el('tr', {}, el('td', { textContent: i + 1 }), el('td', { textContent: fmtFine(c) }), el('td', { textContent: fmtFine(c - v.stW / 2) }))));
  }

  function renderPlates() {
    const v = calc.v;
    document.querySelectorAll('[data-plate]').forEach(b => {
      const [pw, ph] = b.dataset.plate.split(',').map(Number);
      b.setAttribute('aria-pressed', Math.abs(pw - v.plPW) < 1e-6 && Math.abs(ph - v.plPH) < 1e-6);
    });
    if (!(v.plW > 0 && v.plH > 0 && v.plPW > 0 && v.plPH > 0)) {
      $('plN').textContent = '–'; $('plSub').textContent = 'Fyll inn bredde og høyde'; return;
    }
    const area = v.plW * v.plH, exact = area / (v.plPW * v.plPH), waste = v.plS > 0 ? v.plS : 0;
    const n = Math.ceil(exact * (1 + waste / 100) - 1e-9);
    setValue($('plN'), n, n === 1 ? 'plate' : 'plater');
    $('plSub').textContent = `Areal ${fmtNum(area, 2)} m², ${fmtNum(exact, 1)} plater uten svinn, svinn ${fmtOptional(waste)} %`;
  }

  function renderCladding() {
    const v = calc.v;
    document.querySelectorAll('[data-dir]').forEach(b => b.setAttribute('aria-pressed', b.dataset.dir === calc.dir));
    $('klDLabel').firstChild.textContent = calc.dir === 'ligg' ? 'Vegghøyde (' : 'Veggbredde (';
    if (!(v.klD > 0 && v.klB > 0)) {
      $('klN').textContent = '–'; $('klSub').textContent = calc.dir === 'ligg' ? 'Fyll inn vegghøyden' : 'Fyll inn veggbredden'; return;
    }
    const n = Math.ceil(v.klD / v.klB - 1e-9), last = v.klD - (n - 1) * v.klB, rip = v.klB - last;
    setValue($('klN'), n, 'bord');
    $('klSub').textContent = rip < 0.0005 ? 'Går opp med hele bord'
      : `Siste bord dekker ${fmtFine(last)} ${settings.unit}. Ripp bort ${fmtFine(rip)} ${settings.unit}.`;
  }

  function renderSquare() {
    const v = calc.v;
    if (v.rvA > 0 && v.rvB > 0) setValue($('rvD'), fmtFine(Math.hypot(v.rvA, v.rvB)), settings.unit);
    else $('rvD').textContent = '–';
  }

  function renderSpacing() {
    const { L, w, ends } = spacing, byGap = spacing.calc === 'gap';
    document.querySelectorAll('[data-ends]').forEach(b => b.setAttribute('aria-pressed', b.dataset.ends === ends));
    document.querySelectorAll('[data-calc]').forEach(b => b.setAttribute('aria-pressed', b.dataset.calc === spacing.calc));
    $('spGField').classList.toggle('hidden', !byGap);
    $('spNField').classList.toggle('hidden', byGap);
    $('spLbl').textContent = byGap ? 'Antall stykker' : 'Mellomrom';
    $('spSub').classList.add('hidden');
    $('spErr').classList.add('hidden');
    const fail = msg => { $('spGap').textContent = '–'; $('spErr').textContent = msg; $('spErr').classList.remove('hidden'); $('spMarks').replaceChildren(); };

    if (!L || L <= 0) return fail('Mål eller skriv inn lengden');
    if (w == null || w < 0) return fail('Skriv inn bredden');
    let n, gap;
    if (byGap) {
      if (spacing.g == null || spacing.g < 0) return fail('Skriv inn ønsket mellomrom');
      const best = countFor(L, spacing.g, w, ends);
      if (!best) return fail('Ingen antall passer. Sjekk lengde, bredde og mellomrom.');
      ({ n, gap } = best);
      setValue($('spGap'), n, n === 1 ? 'stykke' : 'stykker');
      $('spSub').textContent = `Mellomrom blir ${fmtFine(gap)} ${settings.unit} (ønsket ${fmtFine(spacing.g)})`;
      $('spSub').classList.remove('hidden');
    } else {
      n = spacing.n;
      if (!Number.isInteger(n) || n < 1) return fail('Antall må være minst 1');
      if (ends === 'piece' && n < 2) return fail('Trenger minst 2 stykker når de står i endene');
      if (L - n * w < 0) return fail(`Stykkene får ikke plass. Mangler ${fmtFine(n * w - L)} ${settings.unit}.`);
      gap = gapFor(L, n, w, ends);
      setValue($('spGap'), fmtFine(gap), settings.unit);
    }
    $('spMarks').replaceChildren(...Array.from({ length: n }, (_, i) => el('li', {},
      el('span', { className: 'no', textContent: i + 1 }),
      el('span', { className: 'pos', textContent: `${fmtFine((ends === 'gap' ? gap : 0) + i * (w + gap))} ${settings.unit}` }))));
  }

  function renderSenter() {
    if (senter.L > 0) setValue($('ceMid'), fmtFine(senter.L / 2), settings.unit);
    else $('ceMid').textContent = '–';
  }

  function fillCalcInputs() {
    document.querySelectorAll('#calcCard input[data-k]').forEach(inp => {
      const v = calc.v[inp.dataset.k];
      inp.value = v == null ? '' : inp.dataset.k === 'plS' ? fmtOptional(v) : fmtInput(v);
    });
    $('spL').value = spacing.L ? fmtInput(spacing.L) : '';
    $('spW').value = spacing.w != null ? fmtInput(spacing.w) : '';
    $('spG').value = spacing.g != null ? fmtInput(spacing.g) : '';
    $('spN').value = spacing.n;
    $('ceL').value = senter.L ? fmtInput(senter.L) : '';
  }

  // The field the next laser measurement goes into (calculators only).
  function laserTargetInput() {
    if (ui.mode !== 'kalk' || !calc.open) return null;
    if (calc.tab === 'sp') return $('spL');
    if (calc.tab === 'ce') return $('ceL');
    const panel = $('ka-' + calc.tab), active = document.activeElement;
    if (active && active.classList.contains('ka-len') && panel.contains(active)) return active;
    if (ui.calcTarget && panel.contains(ui.calcTarget)) return ui.calcTarget;
    return panel.querySelector('.ka-len');
  }
  function markLaserTarget() {
    document.querySelectorAll('.field.laser-target').forEach(f => f.classList.remove('laser-target'));
    const input = laserTargetInput();
    if (input) input.closest('.field').classList.add('laser-target');
  }

  function renderCustomEditor() {
    $('customList').replaceChildren(...customModes.map(c => {
      const name = el('input', { type: 'text', className: 'cname', value: c.name, placeholder: 'Navn' });
      name.setAttribute('aria-label', 'Navn på modus');
      const add = el('input', { type: 'text', className: 'cadd', value: fmtNum(c.addCm, 1) });
      add.setAttribute('aria-label', 'Tillegg i cm');
      const del = el('button', { type: 'button', textContent: '✕' });
      del.setAttribute('aria-label', `Slett ${c.name}`);
      name.addEventListener('input', () => { c.name = name.value.trim() || 'Uten navn'; saveCustom(); render(); });
      add.addEventListener('change', () => {
        const v = parseNumber(add.value);
        if (v == null || Math.abs(v) > 100) { add.value = fmtNum(c.addCm, 1); toast('Skriv tillegget i cm, for eksempel 1,4 eller −0,2'); return; }
        c.addCm = Math.round(v * 100) / 100; add.value = fmtNum(c.addCm, 1); saveCustom(); render();
      });
      del.addEventListener('click', () => { customModes = customModes.filter(x => x !== c); saveCustom(); renderCustomEditor(); render(); });
      return el('div', { className: 'custom-row' }, el('span', { className: 'dot', style: `background:${c.color}` }), name, add, del);
    }));
  }

  function setStatus(text, kind = 'idle') {
    const s = $('status');
    s.textContent = text;
    s.className = 'status ' + kind;
  }

  function toast(message, actionLabel, action) {
    const t = $('toast');
    t.replaceChildren(message);
    if (actionLabel) {
      const b = el('button', { type: 'button', textContent: actionLabel });
      b.addEventListener('click', () => { hideToast(); action(); });
      t.append(b);
    }
    t.style.pointerEvents = actionLabel ? 'auto' : 'none';
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(hideToast, actionLabel ? 5000 : 2200);
  }
  function hideToast() { const t = $('toast'); t.classList.remove('show'); t.style.pointerEvents = 'none'; }

  /* ======================================================================
   * 6. Laser (Bluetooth)
   * ==================================================================== */
  const laser = {
    device: null, characteristic: null, userDisconnect: false, retries: 0, retryTimer: null,
    wakeLock: null, measuring: false, measureTimer: null,
    connected() { return !!(this.device && this.device.gatt.connected && this.characteristic); },

    async connect() {
      this.userDisconnect = false; this.retries = 0; clearTimeout(this.retryTimer);
      try {
        if (!this.device) {
          this.device = await navigator.bluetooth.requestDevice({
            filters: [{ namePrefix: 'Bosch' }, { namePrefix: 'GLM' }], optionalServices: [BLE.service] });
          this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected());
        }
        await this.setup();
      } catch (err) {
        if (err && err.name === 'NotFoundError') { setStatus('Koble til'); return; }   // picker closed
        console.error(err);
        setStatus('Prøv igjen', 'bad');
        toast('Sjekk at laseren er på og har Bluetooth slått på');
      }
    },

    async setup() {
      setStatus('Kobler til', 'warn');
      const server = await this.device.gatt.connect();
      const service = await server.getPrimaryService(BLE.service);
      this.characteristic = await service.getCharacteristic(BLE.characteristic);
      this.characteristic.removeEventListener('characteristicvaluechanged', onLaserData);
      this.characteristic.addEventListener('characteristicvaluechanged', onLaserData);
      await this.characteristic.startNotifications();
      await this.send(BLE.sync, true);
      if (settings.laserDark) await this.send(BLE.backlightOff);    // tested: stays dark while connected
      this.retries = 0;
      setStatus('Tilkoblet', 'ok');
      $('banner').classList.add('hidden');
      $('disconnect').classList.remove('hidden');
      this.keepAwake(true);
      render();
    },

    onDisconnected() {
      this.characteristic = null;
      this.keepAwake(false);
      this.finishMeasuring();
      $('disconnect').classList.add('hidden');
      if (this.userDisconnect) { setStatus('Koble til'); $('banner').classList.add('hidden'); render(); return; }
      // Laser went to sleep or out of range: warn clearly and quietly try again for a while.
      setStatus('Frakoblet', 'bad');
      $('banner').classList.remove('hidden');
      if (this.retries < MAX_RETRIES) {
        this.retries++;
        $('bannerText').textContent = 'Laseren er frakoblet. Mål kommer ikke inn. Prøver igjen …';
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.setup().catch(() => this.onDisconnected()), RETRY_MS);
      } else {
        $('bannerText').textContent = 'Laseren er frakoblet. Mål kommer ikke inn.';
      }
      render();
    },

    async disconnect() {
      this.userDisconnect = true; clearTimeout(this.retryTimer);
      if (settings.laserDark && this.connected()) await this.send(BLE.backlightOn);   // give the laser its screen back
      if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); else this.onDisconnected();
    },

    // Returns true when written. `strict` rethrows (used during setup).
    async send(bytes, strict = false) {
      try {
        if (!this.characteristic) return false;
        if (this.characteristic.writeValueWithResponse) await this.characteristic.writeValueWithResponse(bytes);
        else await this.characteristic.writeValue(bytes);
        return true;
      } catch (err) { if (strict) throw err; return false; }
    },

    async measure() {
      if (!this.connected() || this.measuring) return;
      this.measuring = true;
      $('measureBtn').disabled = true; $('measureBtn').textContent = 'Måler …';
      this.measureTimer = setTimeout(() => { this.finishMeasuring(); toast('Fikk ikke svar fra laseren'); }, MEASURE_TIMEOUT_MS);
      if (!(await this.send(BLE.measure))) { this.finishMeasuring(); toast('Kunne ikke sende til laseren'); }
    },
    finishMeasuring() {
      this.measuring = false; clearTimeout(this.measureTimer);
      $('measureBtn').disabled = false; $('measureBtn').textContent = 'Mål';
    },

    async keepAwake(on) {
      try {
        if (on && 'wakeLock' in navigator && document.visibilityState === 'visible' && !this.wakeLock) {
          this.wakeLock = await navigator.wakeLock.request('screen');
          this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
        } else if (!on && this.wakeLock) { await this.wakeLock.release(); this.wakeLock = null; }
      } catch { this.wakeLock = null; }   // not supported in this browser
    },
  };

  // Everything the laser sends arrives here.
  function onLaserData(event) {
    const v = event.target.value;
    // Reply to "measure": status 00, length 04, uint32 little-endian in 1/20 mm.
    if (v.byteLength >= 7 && v.getUint8(0) === 0x00 && v.getUint8(1) === 0x04) {
      laser.finishMeasuring();
      const m = v.getUint32(2, true) * 0.05 / 1000;
      if (m > 0 && m < 100) addMeasurement(m); else toast('Laseren fikk ikke målt. Sikt på en flate og prøv igjen.');
      return;
    }
    // Error status while we wait for a measure reply.
    if (laser.measuring && v.byteLength >= 1 && v.getUint8(0) !== 0x00 && v.getUint8(0) !== 0xC0) {
      laser.finishMeasuring(); toast('Laseren kunne ikke måle akkurat nå');
      return;
    }
    // Button measurement (sync mode): C0 55 10 06 …, float32 metres at byte 7.
    if (v.byteLength >= 11 && v.getUint8(0) === 0xC0 && v.getUint8(1) === 0x55 && v.getUint8(2) === 0x10 && v.getUint8(3) === 0x06) {
      const m = v.getFloat32(7, true);
      if (Number.isFinite(m) && m > 0 && m < 100) addMeasurement(m);
    }
  }

  /* ======================================================================
   * 7. Actions
   * ==================================================================== */
  function addMeasurement(m) {
    if (ui.mode === 'kalk') return fillCalcFromLaser(m);
    const ma = modeAddition();
    const it = { id: uid(), no: session.nextNo++, t: Date.now(), m, add: ma.add };
    if (ma.tag) Object.assign(it, { tag: ma.tag, tagColor: ma.color });
    session.items.push(it); saveSession();
    ui.showing = 'newest';
    render(it.id);
  }

  function fillCalcFromLaser(m) {
    if (!calc.open) { toast('Velg en kalkulator først'); return; }
    const input = laserTargetInput();
    if (!input) return;
    input.value = fmtInput(m);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flash(input);
    if (input.classList.contains('ka-len')) ui.calcTarget = input;
    markLaserTarget();
  }

  // Delete one piece; numbers never change. With running marks on, deleting the next piece in line
  // means it was cut from the plank, so its length + one blade stay "used" on that plank.
  function deletePiece(id, verb = 'Slettet') {
    const idx = session.items.findIndex(i => i.id === id);
    if (idx < 0) return;
    const wasNext = sortedPieces()[0].id === id;
    const used = settings.runMarks && wasNext ? finalLength(session.items[idx]) + settings.kerfMm / 1000 : 0;
    const [gone] = session.items.splice(idx, 1);
    session.plankUsed = (session.plankUsed || 0) + used;
    saveSession();
    const prevShowing = ui.showing;
    ui.showing = 'next';
    render();
    toast(`${verb} #${gone.no}`, 'Angre', () => {
      session.items.push(gone);
      session.plankUsed = Math.max(0, (session.plankUsed || 0) - used);
      saveSession(); ui.showing = prevShowing; render();
    });
  }

  function newPlank() {
    const before = session.plankUsed || 0;
    session.plankUsed = 0; saveSession(); render();
    if (before) toast('Ny planke. Merkene starter fra 0.', 'Angre', () => { session.plankUsed = before; saveSession(); render(); });
    else toast('Ny planke. Merkene starter fra 0.');
  }

  function startNewSession() {
    const count = session.items.length, previous = session;
    session = { nextNo: 1, items: [], plankUsed: 0 }; saveSession();
    ui.showing = 'newest'; render();
    if (count) toast('Ny økt startet', 'Angre', () => { session = previous; saveSession(); render(); });
    else toast('Ny økt startet. Nummer starter på 1.');
  }

  function openMeasureDialog(id) {
    const it = id ? session.items.find(i => i.id === id) : null;
    if (id && !it) return;
    ui.editingId = it ? it.id : null;
    const ma = modeAddition();
    $('mdTitle').textContent = it ? `Endre #${it.no}` : 'Legg til mål';
    $('mdLabel').textContent = `${it && it.add ? 'Målt lengde' : 'Lengde'} (${settings.unit})`;
    $('mdInput').value = it ? fmt(it.m) : '';
    $('mdHint').textContent = it
      ? (it.add ? `Tillegget på ${fmt(it.add)} ${settings.unit} beholdes. Nummeret endres ikke.` : 'Nummeret endres ikke.')
      : (ma.add ? `${ma.label}: ${signedCm(ma.cm)} legges til, som ved laser-mål.` : `Får nummer #${session.nextNo}.`);
    $('measureDialog').showModal();
    setTimeout(() => $('mdInput').select(), 50);
  }

  function saveMeasureDialog(event) {
    const m = parseLen($('mdInput').value);
    if (m == null || m <= 0 || m > 100) { event.preventDefault(); toast(`Skriv lengden i ${settings.unit}`); return; }
    if (!ui.editingId) { addMeasurement(m); return; }
    const it = session.items.find(i => i.id === ui.editingId);
    if (it) { it.m = m; saveSession(); render(); toast(`#${it.no} endret til ${fmt(finalLength(it))} ${settings.unit}`); }
  }

  function exportCsv() {
    const pad = n => String(n).padStart(2, '0');
    const stamp = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
    const u = settings.unit;
    const rows = [`Nr;Tid;Modus;Målt (${u});Tillegg (${u});Avstand (${u})`,
      ...sortedPieces().map(i => [i.no, stamp(i.t), i.tag || (i.add ? 'Listverk vinduer' : 'Kutt liste'), fmt(i.m), i.add ? fmt(i.add) : '', fmt(finalLength(i))].join(';'))];
    return '﻿' + rows.join('\r\n');
  }
  async function share() {
    if (!session.items.length) { toast('Ingen mål å dele'); return; }
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const name = `kuttliste-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.csv`;
    const file = new File([exportCsv()], name, { type: 'text/csv' });
    const plain = sortedPieces().map(i => `#${i.no}: ${fmt(finalLength(i))} ${settings.unit}` + (i.add ? ` (${additionText(i)})` : '')).join('\n');
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: 'Kutt liste' }); return; }
      if (navigator.share) { await navigator.share({ title: 'Kutt liste', text: plain }); return; }
    } catch (err) { if (err && err.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(plain); toast('Kopiert til utklippstavlen'); return; } catch { /* fall through to download */ }
    const a = el('a', { href: URL.createObjectURL(file), download: name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function openSaw() { $('saw').classList.remove('hidden'); document.body.classList.add('saw-open'); render(); }
  function closeSaw() { $('saw').classList.add('hidden'); document.body.classList.remove('saw-open'); render(); }

  function openSettings() {
    $('addInput').value = fmtNum(settings.addCm, 1);
    $('kerfInput').value = fmtOptional(settings.kerfMm);
    $('darkToggle').setAttribute('aria-pressed', settings.laserDark);
    renderCustomEditor();
    $('settings').showModal();
  }
  function saveSettings(event) {
    const add = parseNumber($('addInput').value), kerf = parseNumber($('kerfInput').value);
    if (add == null || add < 0 || add > 100) { event.preventDefault(); toast('Skriv tillegget i cm, for eksempel 1,4'); return; }
    if (kerf == null || kerf < 0 || kerf > 20) { event.preventDefault(); toast('Skriv sagbladet i mm, for eksempel 3'); return; }
    settings.kerfMm = Math.round(kerf * 10) / 10; store.set(KEYS.kerf, settings.kerfMm);
    const newAdd = Math.round(add * 100) / 100;
    if (newAdd !== settings.addCm) { settings.addCm = newAdd; store.set(KEYS.addCm, newAdd); toast(`Tillegg satt til ${fmtNum(newAdd, 1)} cm`); }
    render();
  }

  /* ======================================================================
   * 8. Wiring + start
   * ==================================================================== */
  const on = (id, event, handler) => $(id).addEventListener(event, handler);
  const closeOnBackdrop = id => on(id, 'click', e => { if (e.target === $(id)) $(id).close(); });

  // Connection
  on('status', 'click', () => (laser.connected() ? openSettings() : laser.connect()));
  on('bannerConnect', 'click', () => laser.connect());
  on('disconnect', 'click', async () => { await laser.disconnect(); $('settings').close(); });
  on('measureBtn', 'click', () => laser.measure());
  document.addEventListener('visibilitychange', () => { if (laser.connected()) laser.keepAwake(true); });

  // Modes
  on('modeRow', 'click', e => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    ui.mode = b.dataset.mode;
    if (ui.mode === 'kalk') fillCalcInputs();
    render();
    b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const ma = modeAddition();
    toast(ui.mode === 'kalk' ? 'Laseren fyller feltet merket ◉ laser'
      : ui.mode === 'kutt' ? 'Kutt liste: ingen tillegg' : `${ma.label}: ${signedCm(ma.cm)} på hvert mål`);
  });

  // List
  on('list', 'click', e => {
    const del = e.target.closest('.del');
    if (del) { deletePiece(del.dataset.id); return; }
    const row = e.target.closest('.piece');
    if (row) openMeasureDialog(row.dataset.id);                 // tap a row to edit its length
  });
  on('runToggle', 'click', () => {
    settings.runMarks = !settings.runMarks; store.set(KEYS.run, settings.runMarks); render();
    toast(settings.runMarks ? `Fortløpende mål på, sagblad ${fmtOptional(settings.kerfMm)} mm` : 'Fortløpende mål av');
  });
  on('addManual', 'click', () => openMeasureDialog(null));
  on('mdCancel', 'click', () => $('measureDialog').close());
  on('measureForm', 'submit', saveMeasureDialog);

  // ⋯ menu (close first, then the chosen action runs)
  on('openMore', 'click', () => $('moreMenu').showModal());
  on('moreClose', 'click', () => $('moreMenu').close());
  closeOnBackdrop('moreMenu');
  on('newPlank', 'click', () => { $('moreMenu').close(); newPlank(); });
  on('share', 'click', () => { $('moreMenu').close(); share(); });

  // New session: always asks first
  on('newSession', 'click', () => {
    const n = session.items.length;
    $('confirmNewText').textContent = n
      ? `${n} mål i listen blir slettet, og nummer starter på 1 igjen.`
      : 'Listen er tom. Nummer starter på 1 igjen.';
    $('confirmNew').showModal();
  });
  on('confirmNewNo', 'click', () => $('confirmNew').close());
  on('confirmNewYes', 'click', () => { $('confirmNew').close(); startNewSession(); });
  closeOnBackdrop('confirmNew');

  // Saw view
  on('openSaw', 'click', openSaw);
  on('sawClose', 'click', closeSaw);
  on('sawPlank', 'click', newPlank);
  on('sawCut', 'click', () => {
    const cur = sortedPieces()[0];
    if (cur) deletePiece(cur.id, 'Kuttet');
    if (navigator.vibrate) navigator.vibrate(20);
  });

  // Calculators
  on('calcCard', 'click', e => {
    const tile = e.target.closest('[data-ka]');
    if (tile) {
      Object.assign(calc, { tab: tile.dataset.ka, open: true }); ui.calcTarget = null; saveCalc();
      fillCalcInputs(); render(); window.scrollTo(0, 0); return;
    }
    if (e.target.closest('#kaBack')) { calc.open = false; saveCalc(); render(); window.scrollTo(0, 0); return; }
    const dir = e.target.closest('[data-dir]');
    if (dir) { calc.dir = dir.dataset.dir; saveCalc(); render(); return; }
    const plate = e.target.closest('[data-plate]');
    if (plate) { [calc.v.plPW, calc.v.plPH] = plate.dataset.plate.split(',').map(Number); saveCalc(); fillCalcInputs(); render(); return; }
    const ends = e.target.closest('[data-ends]');
    if (ends) { spacing.ends = ends.dataset.ends; saveSpacing(); render(); return; }
    const mode = e.target.closest('[data-calc]');
    if (mode) { spacing.calc = mode.dataset.calc; saveSpacing(); render(); }
  });
  on('calcCard', 'input', e => {
    const k = e.target.dataset.k;
    if (!k) return;
    const val = k === 'plS' ? parseNumber(e.target.value) : parseLen(e.target.value);
    calc.v[k] = val != null && val >= 0 ? val : null;
    saveCalc(); renderCalc();
  });
  ['focusin', 'pointerdown'].forEach(ev => on('calcCard', ev, e => {
    if (e.target.classList && e.target.classList.contains('ka-len')) { ui.calcTarget = e.target; markLaserTarget(); }
  }));
  on('spL', 'input', e => { spacing.L = parseLen(e.target.value); saveSpacing(); renderSpacing(); });
  on('spW', 'input', e => { spacing.w = parseLen(e.target.value); saveSpacing(); renderSpacing(); });
  on('spG', 'input', e => { spacing.g = parseLen(e.target.value); saveSpacing(); renderSpacing(); });
  on('spN', 'input', e => { const v = parseInt(e.target.value, 10); spacing.n = Number.isFinite(v) ? v : 0; saveSpacing(); renderSpacing(); });
  const stepCount = d => { spacing.n = Math.max(1, (Number.isInteger(spacing.n) ? spacing.n : 1) + d); $('spN').value = spacing.n; saveSpacing(); renderSpacing(); };
  on('spMinus', 'click', () => stepCount(-1));
  on('spPlus', 'click', () => stepCount(1));
  on('ceL', 'input', e => { senter.L = parseLen(e.target.value); saveSenter(); renderSenter(); });

  // Settings
  on('openSettings', 'click', openSettings);
  on('settingsForm', 'submit', saveSettings);
  on('addReset', 'click', () => { $('addInput').value = fmtNum(DEFAULTS.addCm, 1); });
  on('kerfReset', 'click', () => { $('kerfInput').value = fmtNum(DEFAULTS.kerfMm, 0); });
  document.querySelectorAll('[data-unit]').forEach(b => b.addEventListener('click', () => {
    settings.unit = b.dataset.unit; store.set(KEYS.unit, settings.unit); fillCalcInputs(); render();
  }));
  on('addCustom', 'click', () => {
    customModes.push({ id: uid(), name: 'Ny modus', addCm: 0, color: PALETTE[customModes.length % PALETTE.length] });
    saveCustom(); renderCustomEditor(); render();
    const inputs = $('customList').querySelectorAll('.cname');
    const last = inputs[inputs.length - 1];
    if (last) { last.focus(); last.select(); }
  });
  on('darkToggle', 'click', async () => {
    settings.laserDark = !settings.laserDark; store.set(KEYS.dark, settings.laserDark);
    $('darkToggle').setAttribute('aria-pressed', settings.laserDark);
    if (!laser.connected()) { toast(settings.laserDark ? 'Skjermen slås av neste gang laseren kobles til' : 'Skjermen på laseren holdes på'); return; }
    const ok = await laser.send(settings.laserDark ? BLE.backlightOff : BLE.backlightOn);
    toast(!ok ? 'Kunne ikke sende til laseren' : settings.laserDark ? 'Skjermen på laseren er slått av' : 'Skjermen på laseren er slått på');
  });

  // Start
  $('versionFooter').textContent = `Versjon ${APP_VERSION}, ${APP_DATE}`;
  $('versionSettings').textContent = `Lasermåler versjon ${APP_VERSION} (${APP_DATE})`;
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if (!navigator.bluetooth) {
    $('unsupported').classList.remove('hidden');
    setStatus('Ingen Bluetooth', 'bad');
    $('status').disabled = true;
  }
  // Test hooks (only with ?demo): tap the big number for a fake measurement; feed raw laser bytes.
  if (new URLSearchParams(location.search).has('demo')) {
    $('value').addEventListener('click', () => addMeasurement(0.3 + Math.random() * 4));
    window.__demoReply = bytes => onLaserData({ target: { value: new DataView(Uint8Array.from(bytes).buffer) } });
  }
  render();
})();
