// ==UserScript==
// @name         PolyTrack TAS
// @namespace    https://github.com/SyanCode/PolytrackTAS
// @version      1.0.0
// @description  Copie les inputs d'une run PolyTrack (replay ou ta propre run), édite-les et rejoue-les à la frame près. Ralenti, pause et avance frame par frame.
// @match        https://app-polytrack.kodub.com/*
// @match        https://polytrack.game-files.crazygames.com/*
// @match        https://*.game-files.crazygames.com/polytrack/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * Fonctionnement (PolyTrack 0.6.3) :
 * - La physique tourne dans un Web Worker ("simulation_worker") à 1000 frames/s : 1 frame = 1 ms.
 * - Un replay = 5 listes de frames où une touche change d'état (haut, droite, bas, gauche, reset),
 *   compressées (zlib) et encodées en base64url. C'est ce qu'on appelle ici le "code".
 * - Le script remplace le worker par une copie qui charge le vrai code du jeu, mais dont l'horloge
 *   est contrôlée : ralenti, pause, avance image par image, et lecture des inputs à la frame exacte.
 * - Toute run où le TAS a servi n'est jamais envoyée au classement (requête bloquée).
 */
(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const LS_KEY = 'polytrack-tas:v1';
  const KEYS = ['up', 'right', 'down', 'left', 'reset']; // ordre du jeu, bit 0..4
  const MAX_FRAMES = 5999999;

  // ---------------------------------------------------------------------------
  // Code exécuté DANS le worker de simulation (doit rester autonome : il est sérialisé).
  // ---------------------------------------------------------------------------
  function workerPreamble(BASE) {
    const realNow = performance.now.bind(performance);
    const S = {
      realtime: false,
      paused: false, speed: 1, vbase: 0, base: 0, // horloge effective
      userPaused: false, userSpeed: 1,             // réglages de l'utilisateur
      cars: new Map(), playerCar: null,
      armed: null, drive: null, stepTarget: null,
      lastTick: 0, ticks: 0,
    };
    S.base = S.vbase = realNow();

    function vnow() {
      if (!S.realtime) return realNow();
      return S.paused ? S.vbase : S.vbase + (realNow() - S.base) * S.speed;
    }
    function setClock(paused, speed) {
      S.vbase = vnow();
      S.base = realNow();
      S.paused = paused;
      S.speed = speed;
    }
    performance.now = vnow;

    // Chemins relatifs : le worker tourne depuis un blob:, on les résout depuis la vraie URL.
    const origImport = self.importScripts.bind(self);
    self.importScripts = function (...urls) {
      origImport(...urls.map((u) => new URL(u, BASE).href));
      if (typeof self.PolyTrackPhysics === 'function' && !self.PolyTrackPhysics.__tas) {
        const orig = self.PolyTrackPhysics;
        // Comme le jeu : le .wasm est cherché à côté du script du worker.
        const wrapped = function (opts) {
          return orig(Object.assign({ locateFile: (p) => new URL(p, BASE).href }, opts || {}));
        };
        wrapped.__tas = true;
        self.PolyTrackPhysics = wrapped;
      }
    };

    const origPost = self.postMessage.bind(self);
    function status(extra) {
      const car = S.cars.get(S.playerCar);
      origPost(Object.assign({
        __tas: 'status',
        frames: car ? car.frames : 0,
        paused: S.userPaused, speed: S.userSpeed,
        driving: !!S.drive, armed: !!S.armed,
        idx: S.drive ? S.drive.idx : 0, n: S.drive ? S.drive.ev.length : 0,
      }, extra || {}));
    }

    // On lit la frame de chaque voiture dans les états renvoyés au thread principal.
    self.postMessage = function (msg, opt) {
      try {
        if (msg && msg.messageType === 10 && msg.carStateBuffers) {
          for (const b of msg.carStateBuffers) {
            const u = new Uint8Array(b);
            const id = u[0] | (u[1] << 8) | (u[2] << 16) | (u[3] << 24);
            const car = S.cars.get(id);
            if (car) {
              car.frames = u[4] | (u[5] << 8) | (u[6] << 16);
              if (u[11] & 2) car.finished = true;
            }
          }
        }
      } catch (e) { /* ignore */ }
      return origPost(msg, opt);
    };

    function control(carId, s) {
      self.dispatchEvent(new MessageEvent('message', {
        data: {
          messageType: 6, carId,
          up: !!(s & 1), right: !!(s & 2), down: !!(s & 4), left: !!(s & 8), reset: !!(s & 16),
          __tasSynthetic: true,
        },
      }));
    }

    function attach(carId) {
      S.drive = { carId, ev: S.armed.ev, stopAt: S.armed.stopAt, idx: 0, acc: 0, sentInitial: false };
      setClock(true, S.userSpeed); // l'horloge n'avance plus que quand on le décide
      status({ event: 'attached' });
    }
    function endDrive(reason) {
      S.drive = null;
      if (reason === 'stop') S.userPaused = true;
      setClock(S.userPaused, S.userSpeed);
      status({ event: 'ended', reason });
    }

    // Avance de k frames sans jamais dépasser : on ajoute (k - 0.5) ms (min 0.5 ms).
    function advance(k) { S.vbase += Math.max(0.5, k - 0.5); }

    function driveTick(dt) {
      const D = S.drive;
      const car = S.cars.get(D.carId);
      if (!car) { S.drive = null; return; }
      if (!car.started) {
        if (!D.sentInitial) {
          while (D.idx < D.ev.length && D.ev[D.idx].f === 0) control(D.carId, D.ev[D.idx++].s);
          D.sentInitial = true;
        }
        return;
      }
      if (!D.sentInitial) { D.sentInitial = true; }
      const C = car.frames;
      // L'horloge est figée et la simulation vient de tourner : un input envoyé maintenant
      // s'applique exactement à la frame C.
      while (D.idx < D.ev.length && D.ev[D.idx].f <= C) control(D.carId, D.ev[D.idx++].s);
      if (D.stopAt != null && C >= D.stopAt) return endDrive('stop');
      if (car.finished) return endDrive('finished');
      let target = D.idx < D.ev.length ? D.ev[D.idx].f : Infinity;
      if (D.stopAt != null) target = Math.min(target, D.stopAt);
      if (target === Infinity) return endDrive('done');
      if (S.userPaused) return;
      D.acc = Math.min(D.acc + dt * S.userSpeed, 100);
      const k = Math.min(target - C, Math.floor(D.acc));
      if (k >= 1) { advance(k); D.acc -= k; }
    }

    function stepTick() {
      const car = S.cars.get(S.playerCar);
      if (!car || !car.started || car.finished || car.frames >= S.stepTarget) { S.stepTarget = null; status(); return; }
      advance(S.stepTarget - car.frames);
    }

    function afterTick() {
      if (!S.realtime) return;
      const t = realNow();
      const dt = S.lastTick ? Math.min(t - S.lastTick, 100) : 0;
      S.lastTick = t;
      try {
        if (S.drive) driveTick(dt);
        else if (S.stepTarget != null) stepTick();
      } catch (e) { console.error('[PolyTrack TAS]', e); }
      if (++S.ticks % 6 === 0) status();
    }

    if (self.requestAnimationFrame) {
      const raf = self.requestAnimationFrame.bind(self);
      self.requestAnimationFrame = (cb) => raf((ts) => { try { cb(ts); } finally { afterTick(); } });
    } else {
      const si = self.setInterval.bind(self);
      self.setInterval = (cb, ms, ...a) =>
        si(typeof cb === 'function' ? (...x) => { try { cb(...x); } finally { afterTick(); } } : cb, ms, ...a);
    }

    function handleCmd(d) {
      switch (d.__tas) {
        case 'clock':
          S.userPaused = !!d.paused;
          S.userSpeed = d.speed > 0 ? d.speed : 1;
          if (!S.drive) setClock(S.userPaused, S.userSpeed);
          break;
        case 'step':
          if (!S.drive && S.userPaused) {
            const car = S.cars.get(S.playerCar);
            if (car && car.started) S.stepTarget = car.frames + Math.max(1, d.frames | 0);
          }
          break;
        case 'arm': {
          S.armed = { ev: d.events, stopAt: d.stopAt };
          const car = S.cars.get(S.playerCar);
          if (car && !car.started) attach(car.id);
          break;
        }
        case 'disarm':
          S.armed = null;
          if (S.drive) endDrive('disarmed');
          break;
      }
      status();
    }

    self.addEventListener('message', (ev) => {
      const d = ev.data;
      if (d && d.__tas) { ev.stopImmediatePropagation(); handleCmd(d); return; }
      if (!d || typeof d.messageType !== 'number') return;
      switch (d.messageType) {
        case 0: // Init
          if (d.isRealtime) { S.realtime = true; S.base = S.vbase = realNow(); }
          break;
        case 3: // CreateCar
          S.cars.set(d.carId, { id: d.carId, frames: 0, started: false, finished: false });
          if (d.carRecording == null && S.realtime) {
            S.playerCar = d.carId;
            S.stepTarget = null;
            if (S.drive) S.drive = null;
            if (S.armed) attach(d.carId);
          }
          break;
        case 4: // DeleteCar
          S.cars.delete(d.carId);
          if (S.drive && S.drive.carId === d.carId) { S.drive = null; setClock(S.userPaused, S.userSpeed); }
          break;
        case 5: { // StartCar
          const car = S.cars.get(d.carId);
          if (car) { car.started = true; car.frames = 0; }
          break;
        }
        case 6: // ControlCar : pendant la lecture, on ignore le clavier du joueur
          if (S.drive && S.drive.carId === d.carId && !d.__tasSynthetic) ev.stopImmediatePropagation();
          break;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // État côté page
  // ---------------------------------------------------------------------------
  const TAS = {
    rt: null,             // simulation temps réel (celle où l'on joue)
    timeCtl: null,        // true si le worker contrôlé a pu être créé
    paused: false, speed: 1,
    frames: 0, driving: false, armed: false, armInfo: '',
    armedCode: null,      // mode secours (sans contrôle du temps) : replay injecté
    lastTaint: false,
    captures: [], slots: {}, editor: '', blockAll: false, noTimeCtl: false, panelHidden: false,
    ui: null,
  };

  function loadStore() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      TAS.captures = Array.isArray(s.captures) ? s.captures : [];
      TAS.slots = s.slots && typeof s.slots === 'object' ? s.slots : {};
      TAS.editor = typeof s.editor === 'string' ? s.editor : '';
      TAS.blockAll = !!s.blockAll;
      TAS.noTimeCtl = !!s.noTimeCtl;
      TAS.panelHidden = !!s.panelHidden;
    } catch (e) { /* ignore */ }
  }
  function saveStore() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        captures: TAS.captures, slots: TAS.slots, editor: TAS.editor,
        blockAll: TAS.blockAll, noTimeCtl: TAS.noTimeCtl, panelHidden: TAS.panelHidden,
      }));
    } catch (e) { /* ignore */ }
  }
  loadStore();

  // ---------------------------------------------------------------------------
  // Format des replays
  // ---------------------------------------------------------------------------
  function b64urlEncode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(str) {
    const s = atob(str.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  async function pipe(bytes, stream) {
    const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await res.arrayBuffer());
  }

  /** code du jeu -> [up[], right[], down[], left[], reset[]] (frames de bascule) */
  async function decodeCode(code) {
    const raw = await pipe(b64urlDecode(code.trim()), new DecompressionStream('deflate'));
    const tg = [];
    let p = 0;
    for (let k = 0; k < 5; k++) {
      if (raw.length < p + 3) throw new Error('code tronqué');
      const n = raw[p] | (raw[p + 1] << 8) | (raw[p + 2] << 16);
      p += 3;
      if (raw.length < p + 3 * n) throw new Error('code tronqué');
      const arr = [];
      for (let i = 0; i < n; i++, p += 3) {
        const d = raw[p] | (raw[p + 1] << 8) | (raw[p + 2] << 16);
        arr.push(i === 0 ? d : arr[i - 1] + d);
      }
      tg.push(arr);
    }
    return tg;
  }

  async function encodeToggles(tg) {
    let size = 0;
    for (const a of tg) size += 3 + 3 * a.length;
    const buf = new Uint8Array(size);
    let p = 0;
    for (const a of tg) {
      buf[p++] = a.length & 255; buf[p++] = (a.length >>> 8) & 255; buf[p++] = (a.length >>> 16) & 255;
      for (let i = 0; i < a.length; i++) {
        const d = i === 0 ? a[0] : a[i] - a[i - 1];
        buf[p++] = d & 255; buf[p++] = (d >>> 8) & 255; buf[p++] = (d >>> 16) & 255;
      }
    }
    return b64urlEncode(await pipe(buf, new CompressionStream('deflate')));
  }

  /** bascules -> liste d'événements {f, s} (s = touches tenues à partir de la frame f) */
  function togglesToEvents(tg) {
    const frames = [...new Set(tg.flat())].sort((a, b) => a - b);
    const idx = [0, 0, 0, 0, 0];
    const ev = [];
    for (const f of frames) {
      let s = 0;
      for (let k = 0; k < 5; k++) {
        while (idx[k] < tg[k].length && tg[k][idx[k]] <= f) idx[k]++;
        if (idx[k] % 2 === 1) s |= 1 << k;
      }
      ev.push({ f, s });
    }
    return ev;
  }
  function eventsToToggles(ev) {
    const tg = [[], [], [], [], []];
    let prev = 0;
    for (const e of ev) {
      const diff = e.s ^ prev;
      for (let k = 0; k < 5; k++) if (diff & (1 << k)) tg[k].push(e.f);
      prev = e.s;
    }
    return tg;
  }

  function fmtTime(f) {
    const m = Math.floor(f / 60000), s = Math.floor(f / 1000) % 60, ms = f % 1000;
    return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  const KEY_NAMES = {
    up: 0, u: 0, haut: 0, h: 0, '↑': 0, accel: 0,
    right: 1, r: 1, droite: 1, '→': 1,
    down: 2, d: 2, bas: 2, b: 2, '↓': 2, frein: 2,
    left: 3, l: 3, gauche: 3, g: 3, '←': 3,
    reset: 4, x: 4, respawn: 4,
  };

  function eventsToText(ev) {
    const lines = [
      '# PolyTrack TAS - 1 frame = 1 ms',
      '# <frame> <touches tenues à partir de cette frame>   (up right down left reset, ou - pour rien)',
    ];
    for (const e of ev) {
      const keys = KEYS.filter((_, k) => e.s & (1 << k));
      const left = `${e.f} ${keys.length ? keys.join(' ') : '-'}`;
      lines.push(`${left.padEnd(28)}# ${fmtTime(e.f)}`);
    }
    return lines.join('\n') + '\n';
  }

  function parseFrame(tok) {
    let m;
    if (/^\d+$/.test(tok)) return parseInt(tok, 10);
    if ((m = /^(\d+):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(tok))) return (+m[1]) * 60000 + (+m[2]) * 1000 + +(m[3] || '0').padEnd(3, '0');
    if ((m = /^(\d+)(?:\.(\d{1,3}))?s$/.exec(tok))) return (+m[1]) * 1000 + +(m[2] || '0').padEnd(3, '0');
    return NaN;
  }

  function textToEvents(text) {
    const ev = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/#.*/, '').trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      const f = parseFrame(parts[0].replace(/:$/, ''));
      if (!Number.isFinite(f) || f < 0 || f > MAX_FRAMES) throw new Error(`ligne ${i + 1} : frame invalide « ${parts[0]} »`);
      let s = 0;
      for (const t of parts.slice(1).join(' ').split(/[\s,+]+/).filter(Boolean)) {
        const k = t.toLowerCase();
        if (k === '-' || k === 'rien' || k === 'none') continue;
        if (!(k in KEY_NAMES)) throw new Error(`ligne ${i + 1} : touche inconnue « ${t} »`);
        s |= 1 << KEY_NAMES[k];
      }
      ev.push({ f, s, line: i + 1 });
    }
    ev.sort((a, b) => a.f - b.f);
    for (let i = 1; i < ev.length; i++) {
      if (ev[i].f === ev[i - 1].f) throw new Error(`frame ${ev[i].f} en double (lignes ${ev[i - 1].line} et ${ev[i].line})`);
    }
    // On retire les lignes qui ne changent rien.
    const out = [];
    let prev = 0;
    for (const e of ev) {
      if (e.s !== prev || (out.length === 0 && e.f === 0)) out.push({ f: e.f, s: e.s });
      prev = e.s;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Enregistrement des runs du joueur (même logique que le jeu : recordFrame)
  // ---------------------------------------------------------------------------
  function newRecorder() { return { tg: [[], [], [], [], []], last: -1 }; }
  function recordFrame(rec, frame, ctrl) {
    if (frame <= rec.last) return;
    rec.last = frame;
    for (let k = 0; k < 5; k++) {
      const on = (ctrl >> k) & 1;
      if (on !== rec.tg[k].length % 2) rec.tg[k].push(frame);
    }
  }

  function parseCarState(u) {
    let i = 4;
    const frames = u[i] | (u[i + 1] << 8) | (u[i + 2] << 16); i += 3;
    i += 4; // vitesse
    const flags = u[i]; i += 1;
    let finish = null;
    if (flags & 2) { finish = u[i] | (u[i + 1] << 8) | (u[i + 2] << 16); i += 3; }
    i += 2 + 12 + 16; // checkpoint, position, rotation
    const nImp = u[i]; i += 1 + 4 * nImp;
    for (let w = 0; w < 4; w++) if (flags & (8 << w)) i += 24;
    i += 64 + 4; // roues + direction
    return { frames, started: !!(flags & 1), finish, ctrl: u[i] & 31 };
  }

  async function addCapture(kind, code, frames, extra) {
    const dup = TAS.captures.findIndex((c) => c.code === code);
    if (dup >= 0) { // déjà connue : on la remonte en haut
      const [c] = TAS.captures.splice(dup, 1);
      c.at = Date.now();
      TAS.captures.unshift(c);
      saveStore();
      renderCaptures();
      return;
    }
    if (frames == null) {
      try { const tg = await decodeCode(code); frames = Math.max(0, ...tg.flat()); } catch (e) { return; }
    }
    if (finishByCode.has(code)) frames = finishByCode.get(code);
    if (TAS.captures.some((c) => c.code === code)) return;
    TAS.captures.unshift(Object.assign({ kind, code, frames, at: Date.now() }, extra || {}));
    TAS.captures = TAS.captures.slice(0, 40);
    saveStore();
    renderCaptures();
  }

  const finishByCode = new Map(); // l'arrivée peut être connue avant la fin du décodage
  function setCaptureFrames(code, frames) {
    finishByCode.set(code, frames);
    const c = TAS.captures.find((x) => x.code === code);
    if (c && c.frames !== frames) { c.frames = frames; c.finished = true; saveStore(); renderCaptures(); }
  }

  async function finalizePlayerCar(car) {
    if (car.saved) return;
    car.saved = true;
    if (car.injected) return;
    if (car.rec.last < 0) return;
    const finished = car.finish != null;
    const code = await encodeToggles(car.rec.tg);
    addCapture(finished ? 'run' : 'essai', code, finished ? car.finish : car.rec.last, { tas: car.tainted, trackKey: car.trackKey });
  }

  // ---------------------------------------------------------------------------
  // Pistes : on garde de quoi simuler une course hors du jeu (pour le bot)
  // ---------------------------------------------------------------------------
  const tracks = new Map(); // clé -> { init, mountainVertices, mountainOffset, trackData }
  function hashStr(str) {
    let h1 = 0x811c9dc5, h2 = 0x1234567;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619);
      h2 = Math.imul(h2 ^ c, 2246822519);
    }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }
  function rememberTrack(sim, m) {
    if (!sim.initMsg || typeof m.trackData !== 'string') return null;
    const key = hashStr(m.trackData);
    tracks.set(key, { init: sim.initMsg, mountainVertices: m.mountainVertices, mountainOffset: m.mountainOffset, trackData: m.trackData });
    TAS.lastTrackKey = key;
    return key;
  }

  // ---------------------------------------------------------------------------
  // Interception du worker de simulation
  // ---------------------------------------------------------------------------
  function hookSim(w, timeCtl) {
    const sim = { w, timeCtl, realtime: null, cars: new Map(), pendingReplay: new Map(), replayCars: new Map(), post: w.postMessage.bind(w) };

    w.addEventListener('message', (ev) => {
      const d = ev.data;
      if (d && d.__tas) {
        ev.stopImmediatePropagation();
        onStatus(sim, d);
        return;
      }
      if (d && d.messageType === 10 && Array.isArray(d.carStateBuffers)) {
        for (const b of d.carStateBuffers) {
          try {
            const u = new Uint8Array(b);
            const id = u[0] | (u[1] << 8) | (u[2] << 16) | (u[3] << 24);
            const rep = sim.replayCars.get(id);
            if (rep) { // replay : on récupère le vrai temps d'arrivée
              const st = parseCarState(u);
              if (st.finish != null) { sim.replayCars.delete(id); setCaptureFrames(rep, st.finish); }
              continue;
            }
            const car = sim.cars.get(id);
            if (!car) continue;
            const st = parseCarState(u);
            if (st.started && car.prev.finish == null) recordFrame(car.rec, car.prev.frames, st.ctrl);
            car.prev = st;
            car.frames = st.frames;
            if (st.finish != null && car.finish == null) {
              car.finish = st.finish;
              TAS.lastTaint = car.tainted;
              finalizePlayerCar(car);
            }
            if (sim === TAS.rt && id === sim.playerCar) TAS.frames = st.frames;
          } catch (e) { /* ignore */ }
        }
        scheduleRender();
      }
    });

    w.postMessage = function (msg, transfer) {
      let m = msg;
      try {
        if (m && typeof m.messageType === 'number') {
          switch (m.messageType) {
            case 0: // Init
              sim.realtime = !!m.isRealtime;
              sim.initMsg = m;
              if (sim.realtime) {
                TAS.rt = sim;
                TAS.timeCtl = timeCtl;
                setTimeout(sendClock, 0);
                if (TAS.armedEvents && timeCtl) setTimeout(sendArm, 0);
              }
              break;
            case 3: { // CreateCar
              const trackKey = rememberTrack(sim, m);
              if (m.carRecording != null) {
                if (sim.realtime === false) sim.pendingReplay.set(m.carId, { code: m.carRecording, trackKey });
                else addCapture('fantôme', m.carRecording, null, { trackKey });
              } else if (sim.realtime) {
                const car = {
                  id: m.carId, trackKey, rec: newRecorder(), prev: { frames: 0, finish: null }, frames: 0, finish: null,
                  tainted: TAS.armed || TAS.paused || TAS.speed !== 1, injected: false,
                };
                if (!timeCtl && TAS.armedCode) {
                  m = Object.assign({}, m, { carRecording: TAS.armedCode });
                  car.injected = true;
                  car.tainted = true;
                }
                sim.cars.set(m.carId, car);
                sim.playerCar = m.carId;
                TAS.frames = 0;
              }
              break;
            }
            case 5: { // StartCar
              const rep = sim.pendingReplay.get(m.carId);
              if (rep) {
                sim.pendingReplay.delete(m.carId);
                sim.replayCars.set(m.carId, rep.code);
                addCapture('replay', rep.code, null, { trackKey: rep.trackKey });
              }
              break;
            }
            case 6: { // ControlCar
              const car = sim.cars.get(m.carId);
              if (car && car.injected) { // voiture pilotée par le replay injecté
                // Le jeu ne la démarre pas tout seul : on la démarre à la première touche.
                if (!car.startSent && (m.up || m.right || m.down || m.left)) {
                  car.startSent = true;
                  sim.post({ messageType: 5, carId: m.carId, targetSimulationTimeFrames: null });
                }
                return;
              }
              break;
            }
            case 4: { // DeleteCar
              const car = sim.cars.get(m.carId);
              if (car) { sim.cars.delete(m.carId); finalizePlayerCar(car); }
              sim.pendingReplay.delete(m.carId);
              sim.replayCars.delete(m.carId);
              break;
            }
          }
        }
      } catch (e) { console.error('[PolyTrack TAS]', e); }
      return transfer === undefined ? sim.post(m) : sim.post(m, transfer);
    };
    return w;
  }

  const NativeWorker = W.Worker;
  W.Worker = new Proxy(NativeWorker, {
    construct(T, args, newTarget) {
      const url = args[0];
      if (!/simulation_worker/i.test(String(url))) return Reflect.construct(T, args, newTarget);
      const abs = new URL(String(url), document.baseURI).href;
      TAS.simUrl = abs;
      if (!TAS.noTimeCtl) {
        try {
          const src = `(${workerPreamble.toString()})(${JSON.stringify(abs)});\nimportScripts(${JSON.stringify(abs)});\n`;
          const blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
          const w = Reflect.construct(T, [blobUrl, args[1]], newTarget);
          return hookSim(w, true);
        } catch (e) {
          console.warn('[PolyTrack TAS] contrôle du temps indisponible :', e);
        }
      }
      return hookSim(Reflect.construct(T, [abs, args[1]], newTarget), false);
    },
  });

  // ---------------------------------------------------------------------------
  // Classement : jamais de run assistée par le TAS
  // ---------------------------------------------------------------------------
  const xOpen = XMLHttpRequest.prototype.open;
  const xSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__tasUrl = String(url);
    this.__tasMethod = String(method).toUpperCase();
    return xOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__tasMethod === 'POST' && /kodub\.com\/.*leaderboard/.test(this.__tasUrl || '') &&
        typeof body === 'string' && body.includes('recording=') && (TAS.lastTaint || TAS.blockAll)) {
      toast('Envoi au classement bloqué (run faite avec le TAS).');
      xOpen.call(this, 'GET', 'blob:null/polytrack-tas-blocked');
      return xSend.call(this);
    }
    return xSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------------------
  // Commandes vers le worker
  // ---------------------------------------------------------------------------
  function toWorker(cmd) {
    const sim = TAS.rt;
    if (!sim || !sim.timeCtl) return false;
    sim.post(cmd);
    return true;
  }
  function taintLive() {
    const sim = TAS.rt;
    if (sim) for (const car of sim.cars.values()) car.tainted = true;
  }
  function sendClock() { toWorker({ __tas: 'clock', paused: TAS.paused, speed: TAS.speed }); }
  function sendArm() { toWorker({ __tas: 'arm', events: TAS.armedEvents, stopAt: TAS.armedStopAt }); }

  function needTimeCtl() {
    if (TAS.rt && TAS.rt.timeCtl) return true;
    toast(TAS.rt ? 'Contrôle du temps indisponible sur cette page.' : 'Lance une course d\'abord.');
    return false;
  }
  function setSpeed(s) {
    TAS.speed = s;
    if (s !== 1) taintLive();
    sendClock();
    renderStatus();
  }
  function togglePause() {
    if (!needTimeCtl()) return;
    TAS.paused = !TAS.paused;
    taintLive();
    sendClock();
    renderStatus();
  }
  function step(n) {
    if (!needTimeCtl()) return;
    if (!TAS.paused) { TAS.paused = true; sendClock(); }
    taintLive();
    toWorker({ __tas: 'step', frames: n });
    renderStatus();
  }

  async function arm(stopAt) {
    let ev;
    try { ev = textToEvents(TAS.editor); } catch (e) { toast('Erreur : ' + e.message); return; }
    if (!ev.length) { toast('L\'éditeur est vide.'); return; }
    TAS.armed = true;
    TAS.armedEvents = ev;
    TAS.armedStopAt = stopAt;
    if (TAS.rt && TAS.rt.timeCtl) {
      sendArm();
      TAS.armedCode = null;
    } else {
      if (stopAt != null) toast('Sans contrôle du temps, la reprise en main n\'est pas possible : lecture complète.');
      TAS.armedCode = await encodeToggles(eventsToToggles(ev));
    }
    taintLive();
    TAS.armInfo = stopAt != null ? `jusqu'à la frame ${stopAt}, puis à toi` : 'run complète';
    toast(TAS.armedCode
      ? 'TAS armé (mode secours) : roule un peu, fais restart, puis appuie sur une touche.'
      : 'TAS armé : appuie sur une touche pour démarrer (ou fais restart si tu as déjà roulé).');
    renderStatus();
  }
  function disarm() {
    TAS.armed = false;
    TAS.armedEvents = null;
    TAS.armedCode = null;
    toWorker({ __tas: 'disarm' });
    renderStatus();
  }

  function onStatus(sim, d) {
    if (sim !== TAS.rt) return;
    TAS.driving = d.driving;
    TAS.driveIdx = d.idx;
    TAS.driveN = d.n;
    if (d.event === 'ended' && d.reason === 'stop') {
      TAS.paused = true;
      toast(`Frame ${d.frames} atteinte : à toi de jouer (pause active, F9 = frame suivante).`);
    }
    if (d.event === 'ended' && d.reason === 'done') toast('Fin des inputs du TAS : à toi de jouer.');
    scheduleRender();
  }

  // ---------------------------------------------------------------------------
  // Bot : améliore une run tout seul (recherche aléatoire autour de la meilleure run)
  // ---------------------------------------------------------------------------
  const BOT = { running: false, sims: [], best: null, start: null, bestTg: null, tries: 0, t0: 0, nextId: 1, msg: '', trackKey: null };

  /** Une simulation hors écran, aussi rapide que possible, avec le moteur du jeu. */
  function makeEvalSim(track) {
    const w = new NativeWorker(TAS.simUrl);
    const pending = new Map();
    const finish = (id, fin) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      w.postMessage({ messageType: 4, carId: id });
      p.resolve(fin);
    };
    w.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || d.messageType !== 10 || !d.carStateBuffers) return;
      for (const b of d.carStateBuffers) {
        const u = new Uint8Array(b);
        const id = u[0] | (u[1] << 8) | (u[2] << 16) | (u[3] << 24);
        const p = pending.get(id);
        if (!p) continue;
        if (u[11] & 2) finish(id, u[12] | (u[13] << 8) | (u[14] << 16));
        else if ((u[4] | (u[5] << 8) | (u[6] << 16)) >= p.limit) finish(id, null);
      }
    });
    w.addEventListener('error', (e) => {
      console.error('[PolyTrack TAS] bot :', e.message);
      for (const p of pending.values()) p.resolve(null);
      pending.clear();
    });
    w.postMessage(Object.assign({}, track.init, { isRealtime: false }));
    return {
      /** -> temps d'arrivée en frames, ou null si pas arrivé avant `limit` */
      run(code, limit) {
        return new Promise((resolve) => {
          const id = BOT.nextId++;
          pending.set(id, { resolve, limit });
          w.postMessage({
            messageType: 3, carId: id, carRecording: code, trackData: track.trackData,
            mountainVertices: track.mountainVertices, mountainOffset: track.mountainOffset,
          });
          w.postMessage({ messageType: 5, carId: id, targetSimulationTimeFrames: limit });
        });
      },
      close() { w.terminate(); for (const p of pending.values()) p.resolve(null); pending.clear(); },
    };
  }

  const rnd = (n) => Math.floor(Math.random() * n);
  /** petit décalage, surtout 1 à 5 ms, parfois jusqu'à ~60 ms */
  const smallDelta = () => (Math.random() < 0.5 ? -1 : 1) * Math.max(1, Math.round(Math.pow(Math.random(), 3) * 60));

  function mutate(tg, horizon) {
    const c = tg.map((a) => a.slice());
    const n = 1 + (Math.random() < 0.25 ? rnd(3) : 0);
    for (let m = 0; m < n; m++) {
      const r = Math.random();
      const k = rnd(4); // on ne touche pas au reset
      const a = c[k];
      if (r < 0.7 && a.length) { // décaler un appui ou un relâchement
        const i = rnd(a.length);
        const v = a[i] + smallDelta();
        if (v >= 0 && (i === 0 || v > a[i - 1]) && (i === a.length - 1 || v < a[i + 1])) a[i] = v;
      } else if (r < 0.85 && a.length >= 2) { // retirer un appui court (deux bascules voisines)
        const i = rnd(a.length - 1);
        if (a[i + 1] - a[i] <= 80) a.splice(i, 2);
      } else { // ajouter un appui (ou un relâchement) court
        const f = rnd(Math.max(1, horizon));
        const len = 1 + rnd(40);
        let j = 0;
        while (j < a.length && a[j] <= f) j++;
        if (j === a.length || a[j] > f + len) a.splice(j, 0, f, f + len);
      }
    }
    return c;
  }

  async function botLoop(sim) {
    while (BOT.running) {
      const cand = mutate(BOT.bestTg, BOT.best);
      let code;
      try { code = await encodeToggles(cand); } catch (e) { continue; }
      const fin = await sim.run(code, BOT.best + 1);
      if (!BOT.running) return;
      BOT.tries++;
      if (fin == null) continue;
      if (fin < BOT.best) {
        BOT.best = fin;
        BOT.bestTg = cand;
        BOT.bestCode = code;
        setEditor(eventsToText(togglesToEvents(cand)));
      } else if (fin === BOT.best && Math.random() < 0.3) {
        BOT.bestTg = cand; // même temps : on se déplace quand même, pour sortir des impasses
        BOT.bestCode = code;
      }
      renderBot();
    }
  }

  async function startBot(trackKey) {
    if (BOT.running) return;
    let tg;
    try { tg = eventsToToggles(textToEvents(TAS.editor)); } catch (e) { toast('Erreur dans l\'éditeur : ' + e.message); return; }
    if (!tg.some((a) => a.length)) { toast('L\'éditeur est vide : choisis d\'abord une run (bouton 🤖 d\'une run capturée).'); return; }
    const key = trackKey && tracks.has(trackKey) ? trackKey : TAS.lastTrackKey;
    const track = key && tracks.get(key);
    if (!track || !TAS.simUrl) { toast('Ouvre d\'abord la piste de cette run dans le jeu.'); return; }
    BOT.running = true;
    BOT.tries = 0;
    BOT.msg = 'Vérification de la run de départ…';
    renderBot();
    const first = makeEvalSim(track);
    const code = await encodeToggles(tg);
    const maxT = Math.max(0, ...tg.flat());
    const fin = await first.run(code, Math.min(MAX_FRAMES, maxT + 120000));
    if (!BOT.running) { first.close(); return; }
    if (fin == null) {
      first.close();
      BOT.running = false;
      BOT.msg = 'Cette run n\'arrive pas au bout sur cette piste. Ouvre la bonne piste, ou choisis une run terminée.';
      renderBot();
      return;
    }
    BOT.start = BOT.best = fin;
    BOT.bestTg = tg;
    BOT.bestCode = code;
    BOT.trackKey = key;
    BOT.t0 = Date.now();
    BOT.msg = '';
    const n = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 2));
    BOT.sims = [first];
    for (let i = 1; i < n; i++) BOT.sims.push(makeEvalSim(track));
    for (const sim of BOT.sims) botLoop(sim);
    renderBot();
  }

  function stopBot() {
    if (!BOT.running) return;
    BOT.running = false;
    for (const sim of BOT.sims) sim.close();
    BOT.sims = [];
    if (BOT.bestCode && BOT.best < BOT.start) {
      setEditor(eventsToText(togglesToEvents(BOT.bestTg)));
      addCapture('bot', BOT.bestCode, BOT.best, { trackKey: BOT.trackKey });
      toast(`Bot arrêté : ${fmtTime(BOT.best)} (gain ${BOT.start - BOT.best} ms). Clique ▶ Jouer le TAS pour la voir.`);
    } else {
      toast('Bot arrêté, pas encore d\'amélioration.');
    }
    renderBot();
  }

  function renderBot() {
    const ui = TAS.ui;
    if (!ui) return;
    ui.botStart.style.display = BOT.running ? 'none' : '';
    ui.botStop.style.display = BOT.running ? '' : 'none';
    if (BOT.msg) { ui.botSt.textContent = BOT.msg; return; }
    if (BOT.best == null) { ui.botSt.textContent = 'Le bot ne tourne pas.'; return; }
    const secs = Math.max(1, (Date.now() - BOT.t0) / 1000);
    ui.botSt.textContent =
      `Départ   ${fmtTime(BOT.start)}\n` +
      `Meilleur ${fmtTime(BOT.best)}  (-${BOT.start - BOT.best} ms)\n` +
      `Essais   ${BOT.tries}  (${(BOT.tries / secs).toFixed(1)}/s)` + (BOT.running ? '' : '  - arrêté');
  }

  // ---------------------------------------------------------------------------
  // Presse-papiers
  // ---------------------------------------------------------------------------
  async function copy(text, what) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${what} copié.`);
      return;
    } catch (e) { /* iframe sans permission : on tente l'ancienne méthode */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (ok) toast(`${what} copié.`);
    else {
      TAS.ui.out.value = text;
      TAS.ui.out.style.display = 'block';
      TAS.ui.out.select();
      toast('Copie bloquée par le navigateur : sélectionne le texte affiché et fais Ctrl+C.');
    }
  }

  // ---------------------------------------------------------------------------
  // Interface
  // ---------------------------------------------------------------------------
  const CSS = `
    :host { all: initial; }
    .p { position: fixed; top: 60px; right: 10px; width: 330px; max-height: calc(100vh - 80px); overflow: auto;
         background: rgba(22,26,46,.94); color: #e6e8f5; font: 12px/1.4 system-ui, sans-serif; border-radius: 8px;
         box-shadow: 0 4px 18px rgba(0,0,0,.5); z-index: 2147483647; user-select: none; }
    .p.min .body { display: none; }
    .hd { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: #2c3366; border-radius: 8px 8px 0 0;
          cursor: move; font-weight: 700; }
    .hd span { flex: 1; }
    .body { padding: 8px; }
    .sec { margin-bottom: 10px; }
    .sec h4 { margin: 0 0 4px; font-size: 11px; text-transform: uppercase; color: #9aa3d9; letter-spacing: .05em; }
    button { background: #3b4486; color: #fff; border: 0; border-radius: 4px; padding: 3px 7px; font: inherit; cursor: pointer; margin: 1px; }
    button:hover { background: #4b56a6; }
    button.on { background: #e0a400; color: #111; }
    button.danger { background: #8a2f3c; }
    button.go { background: #2f8a4a; }
    textarea, input { background: #10132a; color: #e6e8f5; border: 1px solid #3b4486; border-radius: 4px; font: 11px/1.35 ui-monospace, monospace;
                      box-sizing: border-box; user-select: text; }
    textarea { width: 100%; height: 170px; resize: vertical; padding: 4px; }
    input { padding: 2px 4px; }
    .row { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; margin-top: 3px; }
    .st { font: 11px/1.5 ui-monospace, monospace; background: #10132a; padding: 4px 6px; border-radius: 4px; }
    .cap { display: flex; align-items: center; gap: 3px; padding: 2px 0; border-bottom: 1px solid #262b52; }
    .cap .t { flex: 1; font: 11px ui-monospace, monospace; }
    .cap .k { display: inline-block; min-width: 54px; color: #9aa3d9; }
    .caps { max-height: 150px; overflow: auto; }
    .hint { color: #8a90b8; font-size: 11px; }
    .err { color: #ff8a8a; }
    .toast { position: fixed; left: 50%; top: 14px; transform: translateX(-50%); background: #111; color: #fff; padding: 6px 12px;
             border-radius: 6px; font: 13px system-ui, sans-serif; z-index: 2147483647; opacity: 0; transition: opacity .2s; pointer-events: none; }
    .toast.show { opacity: .95; }
    label { display: inline-flex; gap: 3px; align-items: center; }
  `;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else if (k === 'class') e.className = v;
      else if (k in e) e[k] = v;
      else e.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  }

  let toastTimer = 0;
  function toast(msg) {
    if (!TAS.ui) { console.log('[PolyTrack TAS]', msg); return; }
    TAS.ui.toast.textContent = msg;
    TAS.ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => TAS.ui.toast.classList.remove('show'), 3500);
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderStatus(); });
  }

  function renderStatus() {
    const ui = TAS.ui;
    if (!ui) return;
    const tc = TAS.rt ? (TAS.rt.timeCtl ? 'oui' : 'non (mode secours)') : 'en attente d\'une course';
    let lecture = 'aucune';
    if (TAS.driving) lecture = `en cours (${TAS.driveIdx}/${TAS.driveN})`;
    else if (TAS.armed) lecture = `armé - ${TAS.armInfo}`;
    ui.st.textContent =
      `Frame   ${TAS.frames}  (${fmtTime(TAS.frames)})\n` +
      `Temps   ${TAS.paused ? 'PAUSE' : 'x' + TAS.speed}\n` +
      `TAS     ${lecture}\n` +
      `Ctrl temps : ${tc}`;
    ui.pause.textContent = TAS.paused ? '▶ Reprendre' : '⏸ Pause';
    ui.pause.classList.toggle('on', TAS.paused);
    for (const b of ui.speedBtns) b.classList.toggle('on', +b.dataset.s === TAS.speed);
    ui.disarm.style.display = TAS.armed ? '' : 'none';
  }

  function renderCaptures() {
    const ui = TAS.ui;
    if (!ui) return;
    ui.caps.textContent = '';
    if (!TAS.captures.length) {
      ui.caps.append(el('div', { class: 'hint' }, 'Rien pour l\'instant. Regarde un replay du classement, ou termine une course : les inputs apparaissent ici.'));
      return;
    }
    TAS.captures.forEach((c, i) => {
      const label = `${fmtTime(c.frames)}${c.tas ? ' (TAS)' : ''}`;
      ui.caps.append(el('div', { class: 'cap', title: new Date(c.at).toLocaleString() },
        el('span', { class: 't' }, el('span', { class: 'k' }, c.kind), label),
        el('button', { on: { click: () => loadCode(c.code) }, title: 'Mettre dans l\'éditeur' }, 'Éditer'),
        el('button', { on: { click: async () => { if (BOT.running) { toast('Le bot tourne déjà.'); return; } if (await loadCode(c.code)) startBot(c.trackKey); } }, title: 'Le bot améliore cette run tout seul' }, '🤖'),
        el('button', { on: { click: () => copy(c.code, 'Code') }, title: 'Copier le code du replay' }, 'Code'),
        el('button', { class: 'danger', on: { click: () => { TAS.captures.splice(i, 1); saveStore(); renderCaptures(); } } }, '×'),
      ));
    });
  }

  function renderSlots() {
    const sel = TAS.ui.slotSel;
    sel.textContent = '';
    const names = Object.keys(TAS.slots).sort();
    sel.append(el('option', { value: '' }, names.length ? '— sauvegardes —' : '(aucune sauvegarde)'));
    for (const n of names) sel.append(el('option', { value: n }, n));
  }

  function setEditor(text) {
    TAS.editor = text;
    TAS.ui.ta.value = text;
    saveStore();
  }

  async function loadCode(code) {
    try {
      const tg = await decodeCode(code);
      setEditor(eventsToText(togglesToEvents(tg)));
      toast('Inputs chargés dans l\'éditeur.');
      return true;
    } catch (e) {
      toast('Code invalide : ' + e.message);
      return false;
    }
  }

  function shiftFrames(from, delta) {
    let ev;
    try { ev = textToEvents(TAS.editor); } catch (e) { toast('Erreur : ' + e.message); return; }
    const out = [];
    for (const e of ev) {
      if (e.f < from) { out.push(e); continue; }
      const f = e.f + delta;
      if (f < from || f < 0) continue; // écrasé par le décalage
      out.push({ f, s: e.s });
    }
    out.sort((a, b) => a.f - b.f);
    const dedup = [];
    for (const e of out) {
      if (dedup.length && dedup[dedup.length - 1].f === e.f) dedup[dedup.length - 1] = e;
      else dedup.push(e);
    }
    setEditor(eventsToText(dedup));
    toast(`Inputs à partir de la frame ${from} décalés de ${delta}.`);
  }

  function buildUI() {
    const host = el('div', { id: 'polytrack-tas' });
    const root = host.attachShadow({ mode: 'open' });
    root.append(el('style', {}, CSS));

    const st = el('div', { class: 'st' });
    st.style.whiteSpace = 'pre';
    const speedBtns = [1, 0.5, 0.25, 0.1, 0.05].map((s) =>
      el('button', { 'data-s': String(s), on: { click: () => { if (s === 1 || needTimeCtl()) setSpeed(s); } } }, `x${s}`));
    const pause = el('button', { on: { click: togglePause } }, '⏸ Pause');
    const ta = el('textarea', { spellcheck: false, placeholder: '0 up\n1520 up right\n1780 up\n…' });
    ta.value = TAS.editor;
    ta.addEventListener('input', () => { TAS.editor = ta.value; saveStore(); });
    const codeIn = el('input', { placeholder: 'Coller un code de replay ici', style: 'flex:1' });
    const stopIn = el('input', { type: 'number', min: '0', placeholder: 'frame', style: 'width:70px' });
    const fromIn = el('input', { type: 'number', min: '0', placeholder: 'dès frame', style: 'width:72px' });
    const deltaIn = el('input', { type: 'number', placeholder: '± frames', style: 'width:64px' });
    const slotSel = el('select', { style: 'flex:1;background:#10132a;color:#e6e8f5;border:1px solid #3b4486;border-radius:4px' });
    const out = el('textarea', { readOnly: true, style: 'display:none;height:60px;margin-top:4px' });
    const disarmBtn = el('button', { class: 'danger', on: { click: disarm } }, '■ Désarmer');
    const caps = el('div', { class: 'caps' });
    const botSt = el('div', { class: 'st', style: 'white-space:pre;margin:4px 0' });
    const botStart = el('button', { class: 'go', on: { click: () => startBot(null) } }, '🤖 Améliorer la run de l\'éditeur');
    const botStop = el('button', { class: 'danger', style: 'display:none', on: { click: stopBot } }, '■ Stop');
    const blockCb = el('input', { type: 'checkbox', checked: TAS.blockAll, on: { change: (e) => { TAS.blockAll = e.target.checked; saveStore(); } } });
    const noTcCb = el('input', { type: 'checkbox', checked: TAS.noTimeCtl, on: { change: (e) => { TAS.noTimeCtl = e.target.checked; saveStore(); toast('Pris en compte au prochain rechargement de la page.'); } } });

    const panel = el('div', { class: 'p' + (TAS.panelHidden ? ' min' : '') },
      el('div', { class: 'hd' }, el('span', {}, 'PolyTrack TAS'),
        el('button', { title: 'Réduire (F4)', on: { click: () => togglePanel() } }, '–')),
      el('div', { class: 'body' },
        el('div', { class: 'sec' }, st),
        el('div', { class: 'sec' }, el('h4', {}, 'Temps'),
          el('div', { class: 'row' }, ...speedBtns),
          el('div', { class: 'row' }, pause,
            el('button', { on: { click: () => step(1) } }, '+1'),
            el('button', { on: { click: () => step(10) } }, '+10'),
            el('button', { on: { click: () => step(100) } }, '+100'),
            el('button', { on: { click: () => step(1000) } }, '+1000')),
          el('div', { class: 'hint' }, 'F8 pause · F9 +1 frame (Maj +10, Ctrl +100) · F7 vitesse · F4 panneau')),
        el('div', { class: 'sec' }, el('h4', {}, 'Runs capturées'), caps),
        el('div', { class: 'sec' }, el('h4', {}, '🤖 Bot (TAS automatique)'),
          el('div', { class: 'hint' }, 'Clique 🤖 sur une run ci-dessus : le bot essaie des milliers de petites variantes et garde les plus rapides. Laisse tourner, puis Stop et ▶ Jouer le TAS.'),
          botSt,
          el('div', { class: 'row' }, botStart, botStop)),
        el('div', { class: 'sec' }, el('h4', {}, 'Éditeur d\'inputs'), ta,
          el('div', { class: 'row' },
            el('button', { on: { click: () => copy(TAS.editor, 'Texte') } }, 'Copier texte'),
            el('button', { on: { click: async () => {
              try { copy(await encodeToggles(eventsToToggles(textToEvents(TAS.editor))), 'Code'); } catch (e) { toast('Erreur : ' + e.message); }
            } } }, 'Copier code'),
            el('button', { on: { click: () => {
              try { setEditor(eventsToText(textToEvents(TAS.editor))); toast('Texte remis en forme.'); } catch (e) { toast('Erreur : ' + e.message); }
            } } }, 'Vérifier')),
          el('div', { class: 'row' }, codeIn,
            el('button', { on: { click: () => { if (codeIn.value.trim()) loadCode(codeIn.value); codeIn.value = ''; } } }, 'Importer')),
          el('div', { class: 'row' }, fromIn, deltaIn,
            el('button', { on: { click: () => {
              const f = parseInt(fromIn.value, 10), d = parseInt(deltaIn.value, 10);
              if (Number.isFinite(f) && Number.isFinite(d) && d !== 0) shiftFrames(f, d); else toast('Indique une frame et un décalage.');
            } } }, 'Décaler')),
          out),
        el('div', { class: 'sec' }, el('h4', {}, 'Lecture'),
          el('div', { class: 'row' },
            el('button', { class: 'go', on: { click: () => arm(null) } }, '▶ Jouer le TAS'),
            disarmBtn),
          el('div', { class: 'row' },
            el('button', { class: 'go', on: { click: () => {
              const f = parseInt(stopIn.value, 10);
              if (!Number.isFinite(f) || f < 0) { toast('Indique la frame où reprendre la main.'); return; }
              arm(f);
            } } }, '▶ Jouer jusqu\'à'), stopIn, el('span', { class: 'hint' }, 'puis pause et à toi')),
          el('div', { class: 'hint' }, 'Après avoir armé, relance la course : les inputs sont rejoués à la frame près. Ta run (TAS + ce que tu joues ensuite) apparaît dans « Runs capturées ».')),
        el('div', { class: 'sec' }, el('h4', {}, 'Sauvegardes'),
          el('div', { class: 'row' }, slotSel,
            el('button', { on: { click: () => { if (slotSel.value) { setEditor(TAS.slots[slotSel.value]); toast('Chargé.'); } } } }, 'Charger'),
            el('button', { class: 'danger', on: { click: () => { if (slotSel.value) { delete TAS.slots[slotSel.value]; saveStore(); renderSlots(); } } } }, '×')),
          el('div', { class: 'row' },
            (() => {
              const nameIn = el('input', { placeholder: 'nom', style: 'flex:1' });
              const btn = el('button', { on: { click: () => {
                const n = nameIn.value.trim();
                if (!n) { toast('Donne un nom.'); return; }
                TAS.slots[n] = TAS.editor; saveStore(); renderSlots(); nameIn.value = ''; toast('Sauvegardé.');
              } } }, 'Sauver');
              const frag = document.createDocumentFragment();
              frag.append(nameIn, btn);
              return frag;
            })())),
        el('div', { class: 'sec' }, el('h4', {}, 'Options'),
          el('div', {}, el('label', {}, blockCb, 'Ne jamais envoyer mes temps au classement')),
          el('div', {}, el('label', {}, noTcCb, 'Désactiver le contrôle du temps (si le jeu plante)')),
          el('div', { class: 'hint' }, 'Les runs faites avec le TAS (lecture, pause, ralenti) ne sont jamais envoyées au classement.'))));

    const toastEl = el('div', { class: 'toast' });
    root.append(panel, toastEl);

    // Déplacement du panneau
    const hd = panel.querySelector('.hd');
    hd.addEventListener('pointerdown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const r = panel.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const move = (ev) => {
        panel.style.left = Math.max(0, ev.clientX - dx) + 'px';
        panel.style.top = Math.max(0, ev.clientY - dy) + 'px';
        panel.style.right = 'auto';
      };
      const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
      addEventListener('pointermove', move);
      addEventListener('pointerup', up);
    });

    TAS.ui = { host, panel, st, speedBtns, pause, ta, caps, slotSel, out, toast: toastEl, disarm: disarmBtn, botSt, botStart, botStop };
    document.documentElement.append(host);
    renderStatus();
    renderCaptures();
    renderSlots();
    renderBot();
    setInterval(() => { if (BOT.running) renderBot(); }, 1000);
  }

  function togglePanel() {
    TAS.panelHidden = !TAS.panelHidden;
    TAS.ui.panel.classList.toggle('min', TAS.panelHidden);
    saveStore();
  }

  // Clavier : raccourcis + le jeu ne doit pas recevoir ce qu'on tape dans le panneau.
  function keyGuard(e) {
    const ui = TAS.ui;
    if (ui && e.composedPath().includes(ui.host)) {
      e.stopImmediatePropagation();
      return;
    }
    if (e.type !== 'keydown') return;
    let handled = true;
    switch (e.code) {
      case 'F4': if (ui) togglePanel(); break;
      case 'F7': {
        if (!needTimeCtl()) break;
        const speeds = [1, 0.5, 0.25, 0.1, 0.05];
        setSpeed(speeds[(speeds.indexOf(TAS.speed) + 1) % speeds.length]);
        toast('Vitesse x' + TAS.speed);
        break;
      }
      case 'F8': togglePause(); break;
      case 'F9': step(e.ctrlKey ? 100 : e.shiftKey ? 10 : 1); break;
      default: handled = false;
    }
    if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
  }
  W.addEventListener('keydown', keyGuard, true);
  W.addEventListener('keyup', keyGuard, true);
  W.addEventListener('keypress', keyGuard, true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildUI);
  else buildUI();

  // Accès console pour les curieux.
  W.polytrackTAS = { bot: BOT, startBot, stopBot, decodeCode, encodeToggles, togglesToEvents, eventsToToggles, textToEvents, eventsToText, state: TAS };
})();
