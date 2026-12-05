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
  const APP_VERSION = '18';
  const APP_DATE = '05.12.2026';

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
    lister: 'glm50c.lister',
  };
  const UNITS = { m: { f: 1, d: 3 }, cm: { f: 100, d: 1 }, mm: { f: 1000, d: 0 } };
  const DEFAULTS = { addCm: 1.4, kerfMm: 3 };
  const CALC_DEFAULTS = { stCC: 0.6, stW: 0.048, plPW: 1.2, plPH: 2.4, plS: 10, klB: 0.145 };
  const PALETTE = ['#7C5CD6', '#D6457F', '#0E8AA8', '#5E8C1A', '#C2362B', '#8A6A12'];

  // Lister: trim profiles. depthMm = how far the trim sticks out from the wall; inner = default for inside corners.
  const LISTER_PROFILES = [
    { id: 'gulv', name: 'Gulvlist 12×58', depthMm: 12, inner: 'rett' },
    { id: 'tak', name: 'Taklist 31×24', depthMm: 24, inner: 'kontra' },
  ];
  const LISTER_DEFAULTS = { stockM: 4.8, extraMm: 0 };
  const CORNER_NAMES = { inn: 'Innvendig hjørne', ut: 'Utvendig hjørne', rett: 'Rett ende' };
  const JOIN_NAMES = { rett: 'Rett kapp', kontra: 'Kontrakutt', gjaer: 'Gjæring 45°' };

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
  const fmtM = m => numberFormat(0, 2).format(m);                                // plain metres, e.g. "4,8"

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

  // Lister: one room at a time. Walls go round the room to the right; wall i starts where wall i−1 ends.
  // A corner is { type: 'inn' | 'ut' | 'rett', join: null | 'rett' | 'kontra' | 'gjaer' } (join null = profile default).
  // The last wall's end type 'start' closes the room: it ends in the first wall's start corner.
  const lister = Object.assign({
    profiles: LISTER_PROFILES.map(p => ({ ...p })), profileId: 'gulv', ...LISTER_DEFAULTS,
    start: { type: 'inn', join: null }, nextEnd: 'inn', walls: [], cut: [],
  }, store.get(KEYS.lister, {}));
  if (!Array.isArray(lister.profiles) || !lister.profiles.length) lister.profiles = LISTER_PROFILES.map(p => ({ ...p }));
  const saveLister = () => store.set(KEYS.lister, lister);

  const ui = {
    mode: 'kutt',               // always opens in Kutt liste, so an addition is never on by surprise
    showing: 'newest',          // big number: newest piece, or 'next' (lowest number left) after a delete
    calcTarget: null,           // calculator field the laser fills
    dialogSave: null,           // what the length dialog does on Lagre
    cornerRef: null,            // corner being edited: 'start' or wall index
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

  // ---- Lister ----
  // Lengths are long point to long point. d = how far the trim sticks out from the wall.
  // At an inside corner the wall measured first runs into the corner ('gjennom');
  // the next one is cut against it ('mot'). Closing the room: the first wall runs through.
  const listerProfile = () => lister.profiles.find(p => p.id === lister.profileId) || lister.profiles[0];
  const roomClosed = () => lister.walls.length > 0 && lister.walls[lister.walls.length - 1].end.type === 'start';
  const startCornerOf = i => (i === 0 ? lister.start : lister.walls[i - 1].end);
  const endCornerOf = i => (lister.walls[i].end.type === 'start' ? lister.start : lister.walls[i].end);
  const joinOf = (corner, prof) => corner.join || prof.inner;

  function endCut(corner, role, d, prof) {
    if (corner.type === 'ut') return { off: d, cut: 'front', text: 'Gjæring 45°, lang spiss foran' };
    if (corner.type !== 'inn') return { off: 0, cut: 'square', text: 'Rett kapp' };
    const join = joinOf(corner, prof);
    if (join === 'gjaer') return { off: 0, cut: 'back', text: 'Gjæring 45°, lang spiss bak' };
    if (role === 'gjennom') return { off: 0, cut: 'square', text: 'Rett kapp, helt inn i hjørnet' };
    if (join === 'kontra') return { off: 0, cut: 'cope', text: 'Kontrakutt, skjær bakover 12–14°' };
    return { off: -d, cut: 'square', text: 'Rett kapp, inntil lista i hjørnet' };
  }
  // 45° joint on a long wall: the first piece ends long point back, the next starts long point front (they overlap by d).
  const JOINT_END = { cut: 'back', text: 'Skjøt 45°, lang spiss bak' };
  const JOINT_START = { cut: 'front', text: 'Skjøt 45°, lang spiss foran' };

  // Split one wall's trim into pieces no longer than a stock length. split: 'hel' | 'midt' | first piece length (m).
  function splitLengths(total, d, stock, split) {
    if (total <= stock + 1e-9 || !(stock > d)) return [total];
    if (split === 'midt') {
      let n = 2;
      while ((total + (n - 1) * d) / n > stock + 1e-9) n++;
      return Array(n).fill((total + (n - 1) * d) / n);
    }
    const out = [];
    let rest = total;
    if (typeof split === 'number' && split > d && split < total) { out.push(Math.min(split, stock)); rest = total - out[0] + d; }
    while (rest > stock + 1e-9) { out.push(stock); rest = rest - stock + d; }
    out.push(rest);
    return out;
  }

  // How many stock lengths the pieces need (first fit, longest first, one blade between pieces).
  function boardsNeeded(lengths, stock, kerf) {
    const boards = [];
    for (const len of lengths.slice().sort((a, b) => b - a)) {
      let b = boards.find(x => x.free >= len + (x.count ? kerf : 0) - 1e-9);
      if (!b) boards.push(b = { free: stock, count: 0 });
      b.free -= len + (b.count ? kerf : 0);
      b.count++;
    }
    return { n: boards.length, rest: boards.reduce((s, b) => s + Math.max(0, b.free), 0) };
  }

  function listerPlan() {
    const prof = listerProfile(), d = prof.depthMm / 1000, count = lister.walls.length, closed = roomClosed();
    let no = 0;
    const walls = lister.walls.map((w, i) => {
      const a = endCut(startCornerOf(i), i === 0 ? 'gjennom' : 'mot', d, prof);
      const b = endCut(endCornerOf(i), closed && i === count - 1 ? 'mot' : 'gjennom', d, prof);
      const total = w.m + a.off + b.off + lister.extraMm / 1000;
      const lengths = total > 0.01 ? splitLengths(total, d, lister.stockM, w.split) : [];
      const pieces = lengths.map((len, k) => {
        const key = `${w.id}:${k}`;
        return { key, no: ++no, len, wallNo: i + 1, cut: lister.cut.includes(key),
          left: k === 0 ? a : JOINT_START, right: k === lengths.length - 1 ? b : JOINT_END };
      });
      return { w, i, pieces, joints: lengths.length - 1 };
    });
    const pieces = walls.flatMap(x => x.pieces);
    return { prof, walls, pieces, closed, boards: boardsNeeded(pieces.map(p => p.len), lister.stockM, settings.kerfMm / 1000) };
  }

  /* ======================================================================
   * 5. Rendering
   * ==================================================================== */
  function render(flashId) {
    if (customOf(ui.mode) === undefined && ui.mode.startsWith('c:')) ui.mode = 'kutt';   // its custom mode was deleted
    const inCalc = ui.mode === 'kalk', inLister = ui.mode === 'lister';
    const custom = customOf(ui.mode);

    document.body.dataset.mode = custom ? 'custom' : ui.mode;
    if (custom) document.body.style.setProperty('--mode', custom.color); else document.body.style.removeProperty('--mode');
    document.querySelectorAll('[data-unit]').forEach(b => b.setAttribute('aria-pressed', b.dataset.unit === settings.unit));
    renderModeButtons();
    renderBottomBar(inCalc);

    $('readoutCard').classList.toggle('hidden', inCalc);
    $('listCard').classList.toggle('hidden', inCalc || inLister);
    $('listerCard').classList.toggle('hidden', !inLister);
    $('listerControls').classList.toggle('hidden', !inLister);
    $('calcCard').classList.toggle('hidden', !inCalc);

    if (inCalc) renderCalc();
    else if (inLister) renderLister(flashId);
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
    $('newSession').textContent = ui.mode === 'lister' ? 'Nytt rom' : 'Ny økt';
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
    $('sawEnds').classList.add('hidden');
    $('sawLen').classList.toggle('done', !cur);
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

  // ---- Lister ----
  const CORNER_ICONS = {
    inn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4v15h15"/></svg>',
    ut: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h15v15"/></svg>',
    rett: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h10M14 5v14"/></svg>',
  };
  const cornerText = (corner, prof) => corner.type === 'inn'
    ? `${CORNER_NAMES.inn}, ${JOIN_NAMES[joinOf(corner, prof)].toLowerCase()}` : CORNER_NAMES[corner.type];

  function renderLister(flashId) {
    const plan = listerPlan(), { prof, closed } = plan, count = lister.walls.length;

    // Readout: the newest wall
    const last = lister.walls[count - 1];
    $('lvBadge').classList.remove('hidden');
    $('lvBadge').textContent = prof.name;
    $('which').classList.remove('next');
    $('which').textContent = `Vegg ${last ? count : 1}`;
    if (last) {
      setValue($('value'), fmt(last.m), settings.unit);
      setParts($('sub'), [closed ? 'Rommet er lukket' : `Neste: vegg ${count + 1}`]);
    } else {
      $('value').textContent = '–';
      setParts($('sub'), [laser.connected() ? 'Mål første vegg fra hjørne til hjørne' : 'Koble til laseren, eller trykk «Legg til»']);
    }
    if (flashId) flash($('value'));
    $('sawPlank').classList.add('hidden');

    // Choices
    $('liProfiles').replaceChildren(...lister.profiles.map(p => {
      const b = el('button', { type: 'button', textContent: p.name });
      b.dataset.profile = p.id;
      b.setAttribute('aria-pressed', p.id === prof.id);
      return b;
    }));
    $('liStartField').classList.toggle('hidden', count > 0);
    document.querySelectorAll('[data-start]').forEach(b => b.setAttribute('aria-pressed', b.dataset.start === lister.start.type));
    $('liEndField').classList.toggle('hidden', closed);
    $('liEndLabel').textContent = `Vegg ${count + 1} slutter i`;
    document.querySelectorAll('[data-end]').forEach(b => {
      b.setAttribute('aria-pressed', b.dataset.end === lister.nextEnd);
      if (b.dataset.end === 'start') b.disabled = count < 2;
    });

    // Room: corner, wall, corner, wall … corner
    const rows = [];
    if (count) rows.push(cornerRow(lister.start, 'start', prof, 'Start'));
    for (const x of plan.walls) {
      rows.push(wallRow(x, flashId));
      const isLast = x.i === count - 1;
      if (isLast && closed) rows.push(cornerRow(lister.start, 'start', prof, 'Tilbake til start'));
      else rows.push(cornerRow(x.w.end, x.i, prof, isLast ? 'Slutt' : ''));
    }
    $('liRoom').replaceChildren(...rows);
    $('liEmpty').classList.toggle('hidden', count > 0);
    $('liCount').textContent = count ? `${count} ${count === 1 ? 'vegg' : 'vegger'}` : '';

    // Totals
    $('liTotals').classList.toggle('hidden', !plan.pieces.length);
    if (plan.pieces.length) {
      const total = plan.pieces.reduce((s, p) => s + p.len, 0);
      $('liBoardsLabel').textContent = `Lister à ${fmtM(lister.stockM)} m`;
      setValue($('liBoards'), plan.boards.n, plan.boards.n === 1 ? 'list' : 'lister');
      $('liSum').textContent = `${plan.pieces.length} stykker, totalt ${fmtM(total)} m. Til overs ca. ${fmtM(plan.boards.rest)} m.` +
        (lister.extraMm ? ` Tillegg ${fmtOptional(lister.extraMm)} mm per vegg.` : '');
    }
    if (!$('saw').classList.contains('hidden')) renderSawLister(plan);
  }

  function cornerRow(corner, ref, prof, label) {
    const b = el('button', { type: 'button', className: 'corner-row' },
      el('span', { className: 'ci', innerHTML: CORNER_ICONS[corner.type] || CORNER_ICONS.inn }),
      el('span', { className: 'ct' }, label ? el('small', { textContent: label }) : null, cornerText(corner, prof)),
      el('span', { className: 'edit', textContent: 'Endre' }));
    b.dataset.corner = ref;
    return el('li', { className: 'corner' }, b);
  }

  function wallRow(x, flashId) {
    const { w, i } = x;
    const len = el('button', { type: 'button', className: 'wall-len' });
    setValue(len, fmt(w.m), settings.unit);
    len.dataset.editWall = w.id;
    len.setAttribute('aria-label', `Endre lengden på vegg ${i + 1}`);
    const del = el('button', { type: 'button', className: 'del', innerHTML: TRASH_ICON });
    del.append('Slett');
    del.dataset.delWall = w.id;
    del.setAttribute('aria-label', `Slett vegg ${i + 1}`);
    const head = el('div', { className: 'wall-head' }, el('span', { className: 'wall-name', textContent: `Vegg ${i + 1}` }), len, del);

    let split = null;
    if (x.joints) {
      const current = typeof w.split === 'number' ? 'eget' : w.split;
      const seg = el('div', { className: 'seg' }, ...[['hel', 'Hel list først'], ['midt', 'Midt på'], ['eget', 'Eget mål']].map(([k, t]) => {
        const b = el('button', { type: 'button', textContent: t });
        Object.assign(b.dataset, { split: k, wall: w.id });
        b.setAttribute('aria-pressed', k === current);
        return b;
      }));
      split = el('div', { className: 'wall-split' },
        el('span', { textContent: `Skjøt 45°, veggen er lengre enn ${fmtM(lister.stockM)} m` }), seg);
    }
    const pieces = x.pieces.length
      ? el('ul', { className: 'lpieces' }, ...x.pieces.map(pieceLine))
      : el('p', { className: 'result-error', textContent: 'Veggen er for kort for disse hjørnene' });
    return el('li', { className: 'wall' + (w.id === flashId ? ' flash' : '') }, head, split, pieces);
  }

  function pieceLine(p) {
    const len = el('span', { className: 'len' });
    setValue(len, fmt(p.len), settings.unit);
    const b = el('button', { type: 'button', className: 'lpiece' + (p.cut ? ' done' : '') },
      el('span', { className: 'no', textContent: p.no }),
      el('span', { className: 'linfo' }, len,
        el('small', { textContent: `Venstre: ${p.left.text}` }), el('small', { textContent: `Høyre: ${p.right.text}` })),
      el('span', { className: 'state', textContent: p.cut ? 'Kuttet' : '' }));
    b.dataset.piece = p.key;
    b.setAttribute('aria-label', `#${p.no}, ${fmt(p.len)} ${settings.unit}${p.cut ? ', kuttet' : ''}. Trykk for å merke som ${p.cut ? 'ikke kuttet' : 'kuttet'}.`);
    return el('li', {}, b);
  }

  // Seen from above with the wall at the top: the trim, its two end cuts and which side is the front.
  function endsDiagram(p) {
    const X0 = 10, X1 = 310, T = 26, B = 82, D = B - T;     // depth drawn larger than life so the angles are easy to read
    const edge = (x, dir, cut) => {          // dir +1 = left end, −1 = right end; returns [top x, bottom x]
      if (cut === 'back' || cut === 'cope') return [x, x + dir * D];
      if (cut === 'front') return [x + dir * D, x];
      return [x, x];
    };
    const [lt, lb] = edge(X0, 1, p.left.cut), [rt, rb] = edge(X1, -1, p.right.cut);
    // A cope is drawn as a curve bowed into the piece.
    const scoop = (a, b, dir) => `Q ${(a + b) / 2 + dir * D * 0.45} ${(T + B) / 2} `;
    let d = `M ${lt} ${T} L ${rt} ${T} `;
    d += p.right.cut === 'cope' ? scoop(rt, rb, -1) + `${rb} ${B} ` : `L ${rb} ${B} `;
    d += `L ${lb} ${B} `;
    d += p.left.cut === 'cope' ? scoop(lb, lt, 1) + `${lt} ${T} ` : `L ${lt} ${T} `;
    const svg = `<svg class="ends-svg" viewBox="0 0 320 104" role="img" aria-label="Kapp i begge ender, sett ovenfra">
      <line class="wall-line" x1="0" y1="20" x2="320" y2="20"/><text x="160" y="14">Vegg</text>
      <path class="trim" d="${d}Z"/><text x="160" y="101">Forside</text></svg>`;
    return el('div', { className: 'ends' }, el('div', { innerHTML: svg }),
      el('div', { className: 'ends-text' },
        el('span', {}, el('small', { textContent: 'Venstre' }), p.left.text),
        el('span', {}, el('small', { textContent: 'Høyre' }), p.right.text)));
  }

  function renderSawLister(plan) {
    const left = plan.pieces.filter(p => !p.cut), [cur, next] = left;
    $('sawLeft').textContent = left.length ? `${left.length} igjen` : '';
    $('sawCut').disabled = !cur;
    $('sawNext').classList.toggle('hidden', !next);
    $('sawLabel').classList.add('hidden');
    $('sawMark').replaceChildren();
    $('sawEnds').classList.toggle('hidden', !cur);
    $('sawLen').classList.toggle('done', !cur);
    if (!cur) {
      $('sawNo').textContent = '';
      $('sawLen').textContent = plan.pieces.length ? 'Alt er kuttet' : 'Ingen vegger ennå';
      $('sawRaw').textContent = '';
      return;
    }
    $('sawNo').textContent = '#' + cur.no;
    setValue($('sawLen'), fmt(cur.len), settings.unit);
    $('sawRaw').textContent = `Vegg ${cur.wallNo}, ${plan.prof.name}. Fra lang spiss til lang spiss.`;
    $('sawEnds').replaceChildren(endsDiagram(cur));
    if (next) $('sawNext').textContent = `Deretter #${next.no}: ${fmt(next.len)} ${settings.unit}`;
  }

  function renderCornerDialog() {
    const corner = cornerByRef(ui.cornerRef), prof = listerProfile();
    if (!corner) return;
    const i = ui.cornerRef;
    $('cdTitle').textContent = i === 'start'
      ? (roomClosed() ? `Hjørnet mellom vegg ${lister.walls.length} og vegg 1` : 'Starten av vegg 1')
      : i === lister.walls.length - 1 ? `Slutten av vegg ${i + 1}` : `Hjørnet mellom vegg ${i + 1} og ${i + 2}`;
    document.querySelectorAll('[data-ctype]').forEach(b => b.setAttribute('aria-pressed', b.dataset.ctype === corner.type));
    $('cdJoinField').classList.toggle('hidden', corner.type !== 'inn');
    document.querySelectorAll('[data-join]').forEach(b => b.setAttribute('aria-pressed', b.dataset.join === joinOf(corner, prof)));
    $('cdHint').textContent = `Standard for ${prof.name}: ${JOIN_NAMES[prof.inner].toLowerCase()}. ` +
      'Veggen som er målt først, går helt inn i hjørnet.';
  }

  function renderProfileEditor() {
    $('profileList').replaceChildren(...lister.profiles.map(p => {
      const name = el('input', { type: 'text', className: 'cname', value: p.name, placeholder: 'Navn' });
      name.setAttribute('aria-label', 'Navn på list');
      const depth = el('input', { type: 'text', className: 'cadd', value: fmtOptional(p.depthMm), inputMode: 'decimal' });
      depth.setAttribute('aria-label', 'Tykkelse ut fra veggen i mm');
      const inner = el('select', { className: 'cselect' }, ...Object.entries(JOIN_NAMES).map(([k, t]) =>
        el('option', { value: k, textContent: t, selected: k === p.inner })));
      inner.setAttribute('aria-label', 'Innvendige hjørner');
      const del = el('button', { type: 'button', textContent: '✕', disabled: lister.profiles.length < 2 });
      del.setAttribute('aria-label', `Slett ${p.name}`);
      name.addEventListener('input', () => { p.name = name.value.trim() || 'Uten navn'; saveLister(); render(); });
      depth.addEventListener('change', () => {
        const v = parseNumber(depth.value);
        if (v == null || v < 0 || v > 200) { depth.value = fmtOptional(p.depthMm); toast('Skriv tykkelsen i mm, for eksempel 12'); return; }
        p.depthMm = v; depth.value = fmtOptional(v); saveLister(); render();
      });
      inner.addEventListener('change', () => { p.inner = inner.value; saveLister(); render(); });
      del.addEventListener('click', () => {
        lister.profiles = lister.profiles.filter(x => x !== p);
        if (lister.profileId === p.id) lister.profileId = lister.profiles[0].id;
        saveLister(); renderProfileEditor(); render();
      });
      return el('div', { className: 'profile-row' },
        el('div', { className: 'custom-row' }, name, depth, del),
        el('label', { className: 'profile-inner' }, el('span', { textContent: 'Innvendige hjørner' }), inner));
    }));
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
    if (ui.mode === 'lister') return addWall(m);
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

  // One length dialog for everything: title, label, start value (m), hint, and what Lagre does.
  function openLengthDialog({ title, label, value, hint, onSave }) {
    ui.dialogSave = onSave;
    $('mdTitle').textContent = title;
    $('mdLabel').textContent = `${label} (${settings.unit})`;
    $('mdInput').value = value ? fmtInput(value) : '';
    $('mdHint').textContent = hint;
    $('measureDialog').showModal();
    setTimeout(() => $('mdInput').select(), 50);
  }

  function openMeasureDialog(id) {
    if (ui.mode === 'lister') {
      return openLengthDialog({ title: `Legg til vegg ${lister.walls.length + 1}`, label: 'Lengde', value: null,
        hint: 'Fra hjørne til hjørne, langs veggen.', onSave: addWall });
    }
    const it = id ? session.items.find(i => i.id === id) : null;
    if (id && !it) return;
    const ma = modeAddition();
    openLengthDialog({
      title: it ? `Endre #${it.no}` : 'Legg til mål',
      label: it && it.add ? 'Målt lengde' : 'Lengde',
      value: it ? it.m : null,
      hint: it
        ? (it.add ? `Tillegget på ${fmt(it.add)} ${settings.unit} beholdes. Nummeret endres ikke.` : 'Nummeret endres ikke.')
        : (ma.add ? `${ma.label}: ${signedCm(ma.cm)} legges til, som ved laser-mål.` : `Får nummer #${session.nextNo}.`),
      onSave: m => {
        if (!it) { addMeasurement(m); return; }
        it.m = m; saveSession(); render(); toast(`#${it.no} endret til ${fmt(finalLength(it))} ${settings.unit}`);
      },
    });
  }

  function saveMeasureDialog(event) {
    const m = parseLen($('mdInput').value);
    if (m == null || m <= 0 || m > 100) { event.preventDefault(); toast(`Skriv lengden i ${settings.unit}`); return; }
    if (ui.dialogSave) ui.dialogSave(m);
  }

  // ---- Lister ----
  function addWall(m) {
    if (roomClosed()) { toast('Rommet er lukket. Slett siste vegg eller start nytt rom.'); return; }
    const closes = lister.nextEnd === 'start' && lister.walls.length >= 2;
    const w = { id: uid(), t: Date.now(), m, split: 'hel', end: { type: closes ? 'start' : lister.nextEnd === 'start' ? 'inn' : lister.nextEnd, join: null } };
    lister.walls.push(w);
    if (lister.nextEnd === 'start') lister.nextEnd = 'inn';
    saveLister();
    render(w.id);
    if (closes) toast('Rommet er lukket');
  }

  const clearCutFor = wallId => { lister.cut = lister.cut.filter(k => !k.startsWith(wallId + ':')); };

  function editWall(id) {
    const i = lister.walls.findIndex(w => w.id === id), w = lister.walls[i];
    if (!w) return;
    openLengthDialog({ title: `Endre vegg ${i + 1}`, label: 'Lengde', value: w.m, hint: 'Fra hjørne til hjørne, langs veggen.',
      onSave: m => { w.m = m; clearCutFor(w.id); saveLister(); render(); toast(`Vegg ${i + 1} endret til ${fmt(m)} ${settings.unit}`); } });
  }

  function deleteWall(id) {
    const i = lister.walls.findIndex(w => w.id === id);
    if (i < 0) return;
    const [gone] = lister.walls.splice(i, 1), cutBefore = lister.cut.slice();
    clearCutFor(gone.id);
    saveLister(); render();
    toast(`Slettet vegg ${i + 1}`, 'Angre', () => { lister.walls.splice(i, 0, gone); lister.cut = cutBefore; saveLister(); render(); });
  }

  function setSplit(wallId, kind) {
    const i = lister.walls.findIndex(w => w.id === wallId), w = lister.walls[i];
    if (!w) return;
    if (kind !== 'eget') { w.split = kind; clearCutFor(w.id); saveLister(); render(); return; }
    openLengthDialog({ title: `Skjøt på vegg ${i + 1}`, label: 'Første stykke',
      value: typeof w.split === 'number' ? w.split : null,
      hint: `Fra starten av lista til lang spiss på skjøten. Høyst ${fmtM(lister.stockM)} m.`,
      onSave: m => {
        if (m > lister.stockM + 1e-9) { toast(`Høyst ${fmtM(lister.stockM)} m`); return; }
        w.split = m; clearCutFor(w.id); saveLister(); render();
      } });
  }

  const cornerByRef = ref => ref === 'start' ? lister.start
    : lister.walls[ref] ? (lister.walls[ref].end.type === 'start' ? lister.start : lister.walls[ref].end) : null;

  function openCornerDialog(ref) {
    ui.cornerRef = ref === 'start' ? 'start' : Number(ref);
    renderCornerDialog();
    $('cornerDialog').showModal();
  }

  function toggleCut(key, verb) {
    const was = lister.cut.includes(key);
    lister.cut = was ? lister.cut.filter(k => k !== key) : lister.cut.concat(key);
    saveLister(); render();
    const p = listerPlan().pieces.find(x => x.key === key);
    if (!was && p) toast(`${verb || 'Kuttet'} #${p.no}`, 'Angre', () => { lister.cut = lister.cut.filter(k => k !== key); saveLister(); render(); });
  }

  function startNewRoom() {
    const previous = JSON.parse(JSON.stringify({ walls: lister.walls, cut: lister.cut, start: lister.start, nextEnd: lister.nextEnd }));
    Object.assign(lister, { walls: [], cut: [], start: { type: 'inn', join: null }, nextEnd: 'inn' });
    saveLister(); render();
    if (previous.walls.length) toast('Nytt rom startet', 'Angre', () => { Object.assign(lister, previous); saveLister(); render(); });
    else toast('Nytt rom startet');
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
    $('stockInput').value = fmtM(lister.stockM);
    $('extraInput').value = fmtOptional(lister.extraMm);
    renderCustomEditor();
    renderProfileEditor();
    $('settings').showModal();
  }
  function saveSettings(event) {
    const add = parseNumber($('addInput').value), kerf = parseNumber($('kerfInput').value);
    const stock = parseNumber($('stockInput').value), extra = parseNumber($('extraInput').value || '0');
    if (add == null || add < 0 || add > 100) { event.preventDefault(); toast('Skriv tillegget i cm, for eksempel 1,4'); return; }
    if (kerf == null || kerf < 0 || kerf > 20) { event.preventDefault(); toast('Skriv sagbladet i mm, for eksempel 3'); return; }
    if (stock == null || stock < 0.5 || stock > 12) { event.preventDefault(); toast('Skriv listelengden i meter, for eksempel 4,8'); return; }
    if (extra == null || Math.abs(extra) > 50) { event.preventDefault(); toast('Skriv tillegget i mm, for eksempel 1'); return; }
    lister.stockM = stock; lister.extraMm = Math.round(extra * 10) / 10; saveLister();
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
      : ui.mode === 'lister' ? 'Lister: mål vegg for vegg rundt rommet'
      : ui.mode === 'kutt' ? 'Kutt liste: ingen tillegg' : `${ma.label}: ${signedCm(ma.cm)} på hvert mål`);
  });

  // Lister
  const onListerClick = e => {
    const t = e.target.closest('button');
    if (!t) return;
    const ds = t.dataset;
    if (ds.profile) { lister.profileId = ds.profile; saveLister(); render(); return; }
    if (ds.start) { lister.start.type = ds.start; saveLister(); render(); return; }
    if (ds.end) { lister.nextEnd = ds.end; saveLister(); render(); return; }
    if (ds.corner != null) { openCornerDialog(ds.corner); return; }
    if (ds.editWall) { editWall(ds.editWall); return; }
    if (ds.delWall) { deleteWall(ds.delWall); return; }
    if (ds.split) { setSplit(ds.wall, ds.split); return; }
    if (ds.piece) toggleCut(ds.piece);
  };
  on('listerControls', 'click', onListerClick);
  on('listerCard', 'click', onListerClick);
  on('cornerDialog', 'click', e => {
    const corner = cornerByRef(ui.cornerRef);
    const type = e.target.closest('[data-ctype]'), join = e.target.closest('[data-join]');
    if (!corner || !(type || join)) return;
    if (type) corner.type = type.dataset.ctype;
    if (join) corner.join = join.dataset.join === listerProfile().inner ? null : join.dataset.join;
    // Lengths of the two walls at this corner may change: forget their "cut" marks.
    const r = ui.cornerRef, n = lister.walls.length;
    const touched = r === 'start' ? [0, roomClosed() ? n - 1 : -1] : [r, r + 1];
    touched.forEach(i => { if (lister.walls[i]) clearCutFor(lister.walls[i].id); });
    saveLister(); renderCornerDialog(); render();
  });
  closeOnBackdrop('cornerDialog');
  on('addProfile', 'click', () => {
    lister.profiles.push({ id: uid(), name: 'Ny list', depthMm: 12, inner: 'rett' });
    saveLister(); renderProfileEditor(); render();
    const inputs = $('profileList').querySelectorAll('.cname');
    const last = inputs[inputs.length - 1];
    if (last) { last.focus(); last.select(); }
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
    if (ui.mode === 'lister') {
      const w = lister.walls.length;
      $('confirmNewTitle').textContent = 'Starte nytt rom?';
      $('confirmNewYes').textContent = 'Start nytt rom';
      $('confirmNewText').textContent = w ? `${w} ${w === 1 ? 'vegg' : 'vegger'} i rommet blir slettet.` : 'Rommet er tomt.';
      $('confirmNew').showModal();
      return;
    }
    $('confirmNewTitle').textContent = 'Starte ny økt?';
    $('confirmNewYes').textContent = 'Start ny økt';
    const n = session.items.length;
    $('confirmNewText').textContent = n
      ? `${n} mål i listen blir slettet, og nummer starter på 1 igjen.`
      : 'Listen er tom. Nummer starter på 1 igjen.';
    $('confirmNew').showModal();
  });
  on('confirmNewNo', 'click', () => $('confirmNew').close());
  on('confirmNewYes', 'click', () => { $('confirmNew').close(); if (ui.mode === 'lister') startNewRoom(); else startNewSession(); });
  closeOnBackdrop('confirmNew');

  // Saw view
  on('openSaw', 'click', openSaw);
  on('sawClose', 'click', closeSaw);
  on('sawPlank', 'click', newPlank);
  on('sawCut', 'click', () => {
    if (ui.mode === 'lister') {
      const cur = listerPlan().pieces.find(p => !p.cut);
      if (cur) toggleCut(cur.key, 'Kuttet');
    } else {
      const cur = sortedPieces()[0];
      if (cur) deletePiece(cur.id, 'Kuttet');
    }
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
