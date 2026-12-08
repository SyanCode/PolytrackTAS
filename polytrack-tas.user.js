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
        started: !!(car && car.started),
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
      // On démarre la voiture nous-mêmes (plus besoin d'appuyer sur une touche), mais après que
      // le jeu a fini de traiter le message en cours : la voiture peut ne pas encore exister.
      const ev0 = S.armed.ev;
      setTimeout(() => {
        const car = S.cars.get(carId);
        if (!car || car.started || !S.drive || S.drive.carId !== carId) return;
        for (const e of ev0) { if (e.f !== 0) break; control(carId, e.s); }
        self.dispatchEvent(new MessageEvent('message', {
          data: { messageType: 5, carId, targetSimulationTimeFrames: null, __tasSynthetic: true },
        }));
      }, 0);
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
    captures: [], slots: {}, editor: '', blockAll: false, noTimeCtl: false, panelHidden: false, trackNames: {}, tab: 'bot', botPick: null,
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
      TAS.trackNames = s.trackNames && typeof s.trackNames === 'object' ? s.trackNames : {};
    } catch (e) { /* ignore */ }
  }
  function saveStore() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        captures: TAS.captures, slots: TAS.slots, editor: TAS.editor,
        blockAll: TAS.blockAll, noTimeCtl: TAS.noTimeCtl, panelHidden: TAS.panelHidden, trackNames: TAS.trackNames,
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
      scheduleRender();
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
    scheduleRender();
  }

  const finishByCode = new Map(); // l'arrivée peut être connue avant la fin du décodage
  function setCaptureFrames(code, frames) {
    finishByCode.set(code, frames);
    const c = TAS.captures.find((x) => x.code === code);
    if (c && c.frames !== frames) { c.frames = frames; c.finished = true; saveStore(); scheduleRender(); }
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
                  car.startSent = true;
                  const id = m.carId;
                  setTimeout(() => sim.post({ messageType: 5, carId: id, targetSimulationTimeFrames: null }), 0);
                }
                sim.cars.set(m.carId, car);
                sim.playerCar = m.carId;
                noteTrackName(trackKey);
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
                notePlayer(rep.code);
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
              if (car) {
                sim.cars.delete(m.carId);
                if (sim.playerCar === m.carId) sim.playerCar = null;
                finalizePlayerCar(car);
              }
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
    if (!ev.length) { toast('Il n\'y a aucun input à jouer.'); return; }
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
    TAS.carStarted = d.started;
    TAS.driveIdx = d.idx;
    TAS.driveN = d.n;
    if (d.event === 'ended' && d.reason === 'stop') {
      TAS.paused = true;
      toast(`Frame ${d.frames} atteinte : à toi ! Tiens tes touches puis F8 pour reprendre (ou F9 frame par frame).`);
    }
    if (d.event === 'ended' && d.reason === 'done') toast('Fin des inputs du TAS.');
    if (d.event === 'ended' && d.reason === 'finished') toast('Arrivée !');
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

  /** depuis le texte de l'éditeur */
  async function startBot(trackKey) {
    let tg;
    try { tg = eventsToToggles(textToEvents(TAS.editor)); } catch (e) { toast('Erreur dans l\'éditeur : ' + e.message); return; }
    return startBotTg(tg, trackKey);
  }
  /** depuis le code d'une run */
  async function startBotCode(code, trackKey) {
    let tg;
    try { tg = await decodeCode(code); } catch (e) { toast('Code de run invalide.'); return; }
    return startBotTg(tg, trackKey);
  }
  async function startBotTg(tg, trackKey) {
    if (BOT.running) { toast('Le bot tourne déjà.'); return; }
    if (!tg.some((a) => a.length)) { toast('Cette run est vide.'); return; }
    const key = trackKey && tracks.has(trackKey) ? trackKey : TAS.lastTrackKey;
    const track = key && tracks.get(key);
    if (!track || !TAS.simUrl) {
      toast(trackKey ? `Ouvre d'abord la piste « ${trackLabel(trackKey)} » dans le jeu.` : 'Lance d\'abord une piste dans le jeu.');
      return;
    }
    BOT.start = BOT.best = null;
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
      BOT.msg = `Cette run n'arrive pas au bout sur « ${trackLabel(key)} ». Elle vient sûrement d'une autre piste : ouvre la bonne piste dans le jeu.`;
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
      toast(`Bot arrêté : ${fmtTime(BOT.best)} (−${BOT.start - BOT.best} ms). Clique ▶ Regarder pour la voir.`);
    } else {
      toast('Bot arrêté, pas encore d\'amélioration.');
    }
    renderAll();
  }

  // ---------------------------------------------------------------------------
  // Presse-papiers
  // ---------------------------------------------------------------------------
  async function copy(text, what) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${what} copié dans le presse-papiers.`);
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
    if (ok) toast(`${what} copié dans le presse-papiers.`);
    else {
      showTab('adv');
      TAS.ui.out.value = text;
      TAS.ui.out.style.display = 'block';
      TAS.ui.out.select();
      toast('Le navigateur bloque la copie : sélectionne le texte affiché et fais Ctrl+C.');
    }
  }

  // ---------------------------------------------------------------------------
  // Noms affichés (piste, joueur) lus dans l'interface du jeu
  // ---------------------------------------------------------------------------
  function readTrackName() {
    const e = document.querySelector('#ui .track-name');
    return e && e.textContent.trim() || null;
  }
  function readReplayPlayer() {
    for (const h of document.querySelectorAll('#ui h2')) {
      const m = /^"(.+)"$/.exec(h.textContent.trim());
      if (m) return m[1];
    }
    return null;
  }
  /** essaie plusieurs fois, l'interface du jeu peut arriver après le message au worker */
  function readLater(fn, cb) {
    let n = 0;
    const tick = () => {
      const v = fn();
      if (v) cb(v);
      else if (++n < 12) setTimeout(tick, 250);
    };
    setTimeout(tick, 150);
  }
  function noteTrackName(key) {
    if (!key) return;
    readLater(readTrackName, (name) => {
      if (TAS.trackNames[key] !== name) { TAS.trackNames[key] = name; saveStore(); scheduleRender(); }
    });
  }
  function notePlayer(code) {
    readLater(readReplayPlayer, (who) => {
      const c = TAS.captures.find((x) => x.code === code);
      if (c && !c.who) { c.who = who; saveStore(); scheduleRender(); }
    });
  }
  const trackLabel = (key) => (key && TAS.trackNames[key]) || (key ? 'piste sans nom' : 'piste inconnue');

  function kindLabel(c) {
    switch (c.kind) {
      case 'replay': return c.who ? `Replay de ${c.who}` : 'Replay du classement';
      case 'run': return c.tas ? 'Ta course (avec TAS)' : 'Ta course';
      case 'essai': return 'Course non terminée';
      case 'fantôme': return 'Fantôme';
      case 'bot': return 'Amélioré par le bot';
      case 'import': return 'Run importée';
      default: return c.kind;
    }
  }
  const isFinished = (c) => c.kind === 'run' || c.kind === 'bot' || c.kind === 'import' || (c.kind === 'replay' && c.finished !== false);

  // ---------------------------------------------------------------------------
  // Actions de haut niveau
  // ---------------------------------------------------------------------------
  function playerCar() {
    const sim = TAS.rt;
    return sim && sim.playerCar != null ? sim.cars.get(sim.playerCar) : null;
  }
  /** appuie sur la touche « recommencer » du jeu (T) */
  function pressRestart() {
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : (document.querySelector('#screen') || document.body);
    for (const type of ['keydown', 'keyup']) {
      target.dispatchEvent(new KeyboardEvent(type, { code: 'KeyT', key: 't', keyCode: 84, which: 84, bubbles: true, cancelable: true }));
    }
  }
  async function playCode(code) {
    if (!(await loadCode(code, true))) return;
    await arm(null);
    const car = playerCar();
    if (!car) {
      toast('Lance la piste dans le jeu (bouton Play) : la run partira toute seule.');
      return;
    }
    // Déjà en train de rouler : on recommence la course pour que la run parte du début.
    // (En mode secours, il faut aussi une nouvelle voiture pour y mettre la run.)
    if (car.frames > 0 || !TAS.rt.timeCtl) pressRestart();
  }

  // ---------------------------------------------------------------------------
  // Interface
  // ---------------------------------------------------------------------------
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .p { position: fixed; top: 64px; right: 12px; width: 360px; max-height: calc(100vh - 84px); display: flex; flex-direction: column;
         background: #161a33; color: #e9ecff; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; border-radius: 12px;
         box-shadow: 0 10px 30px rgba(0,0,0,.55); border: 1px solid #2d3463; z-index: 2147483647; user-select: none; overflow: hidden; }
    .p.min { width: auto; min-width: 220px; }
    .p.min .tabs, .p.min .main, .p.min .banner { display: none; }

    .hd { display: flex; align-items: center; gap: 8px; padding: 9px 10px 9px 14px; background: #20264d; cursor: move; }
    .logo { line-height: 26px; font-weight: 800; letter-spacing: .02em; }
    .logo b { color: #ffd23f; }
    .chip { flex: 1; line-height: 26px; text-align: right; font-size: 12px; color: #aab2e8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chip.live { color: #6be38f; }
    .icon { background: transparent; color: #aab2e8; border: 0; font-size: 16px; width: 26px; height: 26px; border-radius: 6px; cursor: pointer; padding: 0; }
    .icon:hover { background: #2d3463; color: #fff; }

    .banner { display: none; padding: 10px 14px; font-size: 13px; gap: 10px; align-items: center; }
    .banner.show { display: flex; }
    .banner .txt { flex: 1; }
    .banner.ready { background: #ffd23f; color: #1a1a1a; }
    .banner.play { background: #2f6fe0; color: #fff; }
    .banner.pause { background: #2d3463; color: #fff; }
    .banner button { flex: none; }

    .tabs { display: flex; background: #1b2042; border-bottom: 1px solid #2d3463; }
    .tab { flex: 1; background: transparent; border: 0; color: #aab2e8; padding: 9px 4px; font: 600 13px system-ui, sans-serif; cursor: pointer;
           border-bottom: 3px solid transparent; }
    .tab:hover { color: #fff; }
    .tab.on { color: #fff; border-bottom-color: #ffd23f; }

    .main { overflow: auto; padding: 14px; }
    .pane { display: none; }
    .pane.on { display: block; }

    h3 { margin: 0 0 6px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: #8f98d6; }
    p { margin: 0 0 10px; }
    .muted { color: #8f98d6; font-size: 12px; }
    .track { font-size: 15px; font-weight: 700; margin-bottom: 12px; }
    .track span { color: #8f98d6; font-weight: 400; font-size: 12px; display: block; }

    button { white-space: nowrap; font: 600 13px system-ui, sans-serif; border: 0; border-radius: 8px; padding: 7px 12px; cursor: pointer; color: #fff; background: #333b74; }
    button:hover { filter: brightness(1.15); }
    button:disabled { opacity: .45; cursor: default; filter: none; }
    .big { width: 100%; padding: 12px; font-size: 15px; border-radius: 10px; margin-top: 4px; }
    .yellow { background: #ffd23f; color: #1a1a1a; }
    .green { background: #2fa35a; }
    .red { background: #c2414f; }
    .ghost { background: transparent; border: 1px solid #3a427f; color: #d5daff; }
    .sm { padding: 4px 9px; font-size: 12px; border-radius: 6px; }

    .steps { counter-reset: s; margin: 0 0 12px; padding: 0; list-style: none; }
    .steps li { counter-increment: s; position: relative; padding: 0 0 8px 30px; }
    .steps li::before { content: counter(s); position: absolute; left: 0; top: 0; width: 20px; height: 20px; border-radius: 50%;
                        background: #ffd23f; color: #1a1a1a; font-weight: 800; font-size: 12px; display: flex; align-items: center; justify-content: center; }

    .pick { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; max-height: 210px; overflow: auto; }
    .opt { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; background: #1f2550; border: 2px solid transparent; cursor: pointer; }
    .opt:hover { background: #262d5e; }
    .opt.on { border-color: #ffd23f; }
    .opt .dot { width: 14px; height: 14px; border-radius: 50%; border: 2px solid #8f98d6; flex: none; }
    .opt.on .dot { border-color: #ffd23f; background: #ffd23f; box-shadow: inset 0 0 0 2px #1f2550; }
    .opt .who { flex: 1; min-width: 0; }
    .opt .who div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .time { font: 700 15px ui-monospace, "SF Mono", Menlo, Consolas, monospace; }

    .empty { background: #1f2550; border-radius: 10px; padding: 12px; }
    .empty b { color: #ffd23f; }

    .live { background: #1f2550; border-radius: 12px; padding: 14px; text-align: center; margin-bottom: 10px; }
    .live .best { font: 800 34px ui-monospace, "SF Mono", Menlo, Consolas, monospace; letter-spacing: .02em; }
    .live .gain { font-size: 18px; font-weight: 800; color: #6be38f; margin-top: 2px; }
    .live .gain.zero { color: #8f98d6; font-weight: 600; font-size: 14px; }
    .live .sub { color: #8f98d6; font-size: 12px; margin-top: 8px; }
    .spin { display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: #6be38f; margin-right: 6px; animation: pulse 1s infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .row > .grow { flex: 1; }

    .card { background: #1f2550; border-radius: 10px; padding: 10px 12px; margin-bottom: 8px; }
    .card .top { display: flex; align-items: baseline; gap: 8px; }
    .card .top .name { flex: 1; font-weight: 700; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .card .meta { color: #8f98d6; font-size: 12px; margin: 2px 0 8px; }
    .card .row button { flex: 1; padding-left: 4px; padding-right: 4px; }

    input, textarea, select { font: 12px/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace; background: #0f1330; color: #e9ecff;
      border: 1px solid #3a427f; border-radius: 8px; padding: 7px 9px; user-select: text; outline: none; }
    input:focus, textarea:focus, select:focus { border-color: #ffd23f; }
    select { font-family: system-ui, sans-serif; }
    textarea { width: 100%; height: 190px; resize: vertical; }

    details { background: #1b2042; border-radius: 10px; margin-bottom: 8px; }
    summary { cursor: pointer; padding: 10px 12px; font-weight: 700; list-style: none; }
    summary::-webkit-details-marker { display: none; }
    summary::before { content: "▸"; display: inline-block; width: 16px; color: #8f98d6; }
    details[open] summary::before { content: "▾"; }
    details > .in { padding: 0 12px 12px; }
    .seg { display: flex; background: #0f1330; border-radius: 8px; padding: 3px; gap: 3px; }
    .seg button { flex: 1; background: transparent; padding: 5px 0; font-size: 12px; }
    .seg button.on { background: #ffd23f; color: #1a1a1a; }
    kbd { background: #0f1330; border: 1px solid #3a427f; border-bottom-width: 2px; border-radius: 4px; padding: 0 5px; font: 11px ui-monospace, monospace; }
    .keys { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; font-size: 12px; color: #c6ccf5; margin-top: 10px; }
    label.cb { display: flex; gap: 8px; align-items: flex-start; margin-bottom: 8px; cursor: pointer; }
    label.cb input { margin-top: 2px; }
    .frame { font: 12px ui-monospace, monospace; color: #c6ccf5; }

    .toast { position: fixed; left: 50%; top: 16px; transform: translateX(-50%) translateY(-8px); background: #0f1330; color: #fff;
             padding: 10px 16px; border-radius: 10px; border: 1px solid #3a427f; font: 14px system-ui, sans-serif; z-index: 2147483647;
             opacity: 0; transition: opacity .2s, transform .2s; pointer-events: none; max-width: 80vw; text-align: center;
             box-shadow: 0 6px 20px rgba(0,0,0,.5); }
    .toast.show { opacity: 1; transform: translateX(-50%); }
  `;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null) continue;
      if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k in e) e[k] = v;
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid);
    return e;
  }

  let toastTimer = 0;
  function toast(msg) {
    if (!TAS.ui) { console.log('[PolyTrack TAS]', msg); return; }
    TAS.ui.toast.textContent = msg;
    TAS.ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => TAS.ui.toast.classList.remove('show'), 4000);
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderAll(); });
  }
  function renderAll() { renderStatus(); renderBot(); renderCaptures(); }

  function showTab(name) {
    TAS.tab = name;
    const ui = TAS.ui;
    if (!ui) return;
    for (const [k, b] of Object.entries(ui.tabs)) b.classList.toggle('on', k === name);
    for (const [k, p] of Object.entries(ui.panes)) p.classList.toggle('on', k === name);
    if (TAS.panelHidden) togglePanel();
  }

  // --- en-tête et bandeau -----------------------------------------------------
  function renderStatus() {
    const ui = TAS.ui;
    if (!ui) return;
    let chip = '', live = false;
    if (BOT.running && BOT.best != null) {
      const g = BOT.start - BOT.best;
      chip = `🤖 ${fmtTime(BOT.best)}` + (g > 0 ? `  (−${g} ms)` : '  (cherche…)');
      live = true;
    }
    else if (BOT.running) chip = '🤖 démarrage…';
    else if (TAS.driving && TAS.carStarted) chip = '▶ lecture du TAS';
    else if (TAS.armed) chip = '▶ prêt à rejouer';
    else if (TAS.paused) chip = '⏸ pause';
    else if (TAS.speed !== 1) chip = `ralenti x${TAS.speed}`;
    ui.chip.textContent = chip;
    ui.chip.classList.toggle('live', live);

    const b = ui.banner;
    b.className = 'banner';
    ui.bannerBtn.onclick = null;
    if (TAS.driving && TAS.carStarted) {
      b.classList.add('show', 'play');
      ui.bannerTxt.textContent = 'Le TAS conduit… ne touche à rien.';
      ui.bannerBtn.textContent = 'Arrêter';
      ui.bannerBtn.onclick = disarm;
    } else if (TAS.armed) {
      b.classList.add('show', 'ready');
      ui.bannerTxt.textContent = playerCar()
        ? 'La run démarre… Si rien ne bouge, appuie sur T (recommencer).'
        : 'Prêt ! Lance la piste dans le jeu (bouton Play) : la run partira toute seule.';
      ui.bannerBtn.textContent = 'Annuler';
      ui.bannerBtn.onclick = disarm;
    } else if (TAS.paused) {
      b.classList.add('show', 'pause');
      ui.bannerTxt.textContent = `⏸ Jeu en pause à la frame ${TAS.frames}. F8 pour reprendre, F9 pour avancer d'une frame.`;
      ui.bannerBtn.textContent = 'Reprendre';
      ui.bannerBtn.onclick = togglePause;
    }

    // onglet Avancé
    ui.pauseBtn.textContent = TAS.paused ? '▶ Reprendre' : '⏸ Pause';
    for (const btn of ui.speedBtns) btn.classList.toggle('on', +btn.dataset.s === TAS.speed);
    ui.frame.textContent = `Frame ${TAS.frames}  ·  ${fmtTime(TAS.frames)}`;
  }

  // --- onglet Bot -------------------------------------------------------------
  let botView = '';
  function renderBot() {
    const ui = TAS.ui;
    if (!ui) return;
    const pane = ui.panes.bot;
    const key = TAS.lastTrackKey;
    const view = BOT.running ? 'run' : (BOT.best != null && BOT.best < BOT.start ? 'done' : 'idle');
    const sig = view + '|' + key + '|' + TAS.captures.length + '|' + TAS.captures.map((c) => c.code.length + (c.who || '') + c.frames).join() +
      '|' + (TAS.trackNames[key] || '') + '|' + BOT.msg + '|' + TAS.botPick + '|' + (BOT.best < BOT.start);
    if (sig !== botView) {
      botView = sig;
      pane.textContent = '';
      if (view === 'idle') buildBotIdle(pane, key);
      else buildBotLive(pane, view);
    }
    if (view !== 'idle') {
      const secs = Math.max(1, (Date.now() - BOT.t0) / 1000);
      const gain = BOT.best != null ? BOT.start - BOT.best : 0;
      ui.liveBest.textContent = BOT.best != null ? fmtTime(BOT.best) : '…';
      ui.liveGain.textContent = gain > 0 ? `−${gain} ms` : (BOT.running ? 'cherche une amélioration…' : 'pas d\'amélioration');
      ui.liveGain.className = 'gain' + (gain > 0 ? '' : ' zero');
      const mm = Math.floor(secs / 60), ss = Math.floor(secs % 60);
      ui.liveSub.textContent = `départ ${fmtTime(BOT.start || 0)}  ·  ${BOT.tries} essais  ·  ${(BOT.tries / secs).toFixed(1)}/s  ·  ${mm}:${String(ss).padStart(2, '0')}`;
    }
  }

  function buildBotIdle(pane, key) {
    if (!key) {
      pane.append(
        el('p', {}, 'Le bot améliore une run tout seul : il essaie des milliers de petites variantes et garde les plus rapides.'),
        el('div', { class: 'empty' }, el('b', {}, 'Lance une piste dans le jeu pour commencer.')));
      return;
    }
    pane.append(el('div', { class: 'track' }, el('span', {}, 'Piste actuelle'), trackLabel(key)));
    if (BOT.msg) pane.append(el('div', { class: 'empty', style: 'margin-bottom:10px;border:1px solid #c2414f' }, BOT.msg));

    const runs = TAS.captures.filter((c) => isFinished(c) && (c.trackKey === key || !c.trackKey))
      .sort((a, b) => (a.trackKey === key) - (b.trackKey === key) || a.frames - b.frames)
      .sort((a, b) => (b.trackKey === key) - (a.trackKey === key));
    if (!runs.length) {
      pane.append(
        el('h3', {}, 'Il faut d\'abord une run de départ'),
        el('div', { class: 'empty' },
          el('ol', { class: 'steps', style: 'margin:0' },
            el('li', {}, 'Ouvre le ', el('b', {}, 'classement'), ' de cette piste, clique sur un joueur puis sur ', el('b', {}, 'Watch'), '.'),
            el('li', { style: 'padding-bottom:0' }, 'Ou fais une course ', el('b', {}, 'jusqu\'à l\'arrivée'), '.')),
          el('p', { class: 'muted', style: 'margin:10px 0 0' }, 'La run apparaîtra ici automatiquement.')));
      return;
    }
    if (!runs.some((c) => c.code === TAS.botPick)) TAS.botPick = runs[0].code;
    pane.append(el('h3', {}, 'Run de départ'));
    const pick = el('div', { class: 'pick' });
    for (const c of runs) {
      pick.append(el('div', { class: 'opt' + (c.code === TAS.botPick ? ' on' : ''), on: { click: () => { TAS.botPick = c.code; renderBot(); } } },
        el('span', { class: 'dot' }),
        el('div', { class: 'who' }, el('div', {}, kindLabel(c)),
          el('div', { class: 'muted' }, c.trackKey === key ? 'cette piste' : 'piste inconnue')),
        el('span', { class: 'time' }, fmtTime(c.frames))));
    }
    pane.append(pick,
      el('button', { class: 'big yellow', on: { click: () => {
        const c = TAS.captures.find((x) => x.code === TAS.botPick);
        if (c) startBotCode(c.code, c.trackKey);
      } } }, '🤖  Lancer le bot'),
      el('button', { class: 'ghost', style: 'width:100%;margin-top:6px', on: { click: () => playCode(TAS.botPick) } }, '▶  Regarder cette run'),
      el('p', { class: 'muted', style: 'margin:10px 0 0' }, 'Laisse l\'onglet du jeu ouvert. Tu peux arrêter quand tu veux, la meilleure run est gardée.'));
  }

  function buildBotLive(pane, view) {
    const ui = TAS.ui;
    ui.liveBest = el('div', { class: 'best' });
    ui.liveGain = el('div', { class: 'gain' });
    ui.liveSub = el('div', { class: 'sub' });
    pane.append(el('div', { class: 'track' }, el('span', {}, view === 'run' ? 'Le bot travaille sur' : 'Résultat du bot'), trackLabel(BOT.trackKey)));
    pane.append(el('div', { class: 'live' },
      el('div', { class: 'muted' }, view === 'run' ? el('span', { class: 'spin' }) : null, view === 'run' ? 'Meilleur temps trouvé' : 'Meilleur temps'),
      ui.liveBest, ui.liveGain, ui.liveSub));
    if (view === 'run') {
      pane.append(
        el('div', { class: 'row' },
          el('button', { class: 'big red grow', on: { click: stopBot } }, '■  Arrêter'),
          el('button', { class: 'big green grow', disabled: BOT.best >= BOT.start, on: { click: () => playCode(BOT.bestCode) } }, '▶  Regarder')),
        el('p', { class: 'muted', style: 'margin:10px 0 0' }, 'Les gains sont rapides au début, puis ralentissent. Laisse tourner plusieurs minutes pour un bon résultat.'));
    } else {
      pane.append(
        el('button', { class: 'big green', on: { click: () => playCode(BOT.bestCode) } }, '▶  Regarder la run'),
        el('div', { class: 'row', style: 'margin-top:6px' },
          el('button', { class: 'ghost grow', on: { click: () => startBotCode(BOT.bestCode, BOT.trackKey) } }, '🤖 Continuer'),
          el('button', { class: 'ghost grow', on: { click: () => copy(BOT.bestCode, 'Code de la run') } }, '📋 Copier'),
          el('button', { class: 'ghost grow', on: { click: () => { BOT.best = BOT.start = null; BOT.msg = ''; botView = ''; renderBot(); } } }, '↺ Nouveau')),
        el('p', { class: 'muted', style: 'margin:10px 0 0' }, 'La run est aussi rangée dans « Mes runs ».'));
    }
  }

  // --- onglet Mes runs --------------------------------------------------------
  let capsView = '';
  function renderCaptures() {
    const ui = TAS.ui;
    if (!ui) return;
    const sig = TAS.captures.map((c) => c.code.length + c.kind + c.frames + (c.who || '') + (c.trackKey || '')).join() + JSON.stringify(TAS.trackNames);
    if (sig === capsView) return;
    capsView = sig;
    const list = ui.capsList;
    list.textContent = '';
    if (!TAS.captures.length) {
      list.append(el('div', { class: 'empty' }, 'Aucune run pour l\'instant. Regarde un replay du classement (', el('b', {}, 'Watch'), ') ou termine une course : elle apparaîtra ici.'));
      return;
    }
    TAS.captures.forEach((c, i) => {
      const when = new Date(c.at);
      list.append(el('div', { class: 'card' },
        el('div', { class: 'top' }, el('span', { class: 'name' }, kindLabel(c)), el('span', { class: 'time' }, fmtTime(c.frames))),
        el('div', { class: 'meta' }, `${trackLabel(c.trackKey)}  ·  ${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
        el('div', { class: 'row' },
          el('button', { class: 'sm green', title: 'La voiture refait cette run toute seule', on: { click: () => playCode(c.code) } }, '▶ Regarder'),
          el('button', { class: 'sm', title: 'Le bot améliore cette run', disabled: !isFinished(c), on: { click: () => { showTab('bot'); startBotCode(c.code, c.trackKey); } } }, '🤖 Améliorer'),
          el('button', { class: 'sm', title: 'Copier le code pour le partager', on: { click: () => copy(c.code, 'Code de la run') } }, '📋'),
          el('button', { class: 'sm', title: 'Voir et modifier les inputs', on: { click: async () => { if (await loadCode(c.code)) { showTab('adv'); ui.edDetails.open = true; } } } }, '✎'),
          el('button', { class: 'sm red', title: 'Supprimer', style: 'flex:none', on: { click: () => { TAS.captures.splice(i, 1); saveStore(); renderAll(); } } }, '🗑'))));
    });
  }

  function renderSlots() {
    const sel = TAS.ui.slotSel;
    sel.textContent = '';
    const names = Object.keys(TAS.slots).sort();
    sel.append(el('option', { value: '' }, names.length ? 'Choisir une sauvegarde…' : 'Aucune sauvegarde'));
    for (const n of names) sel.append(el('option', { value: n }, n));
  }

  function setEditor(text) {
    TAS.editor = text;
    if (TAS.ui) TAS.ui.ta.value = text;
    saveStore();
  }

  async function loadCode(code, quiet) {
    try {
      const tg = await decodeCode(code);
      setEditor(eventsToText(togglesToEvents(tg)));
      if (!quiet) toast('Inputs chargés dans l\'éditeur (onglet Avancé).');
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
    toast(`Inputs à partir de la frame ${from} décalés de ${delta} ms.`);
  }

  async function importCode(text) {
    const code = text.trim();
    if (!code) { toast('Colle d\'abord un code.'); return; }
    let tg;
    try { tg = await decodeCode(code); } catch (e) { toast('Ce code n\'est pas valide.'); return; }
    const last = Math.max(0, ...tg.flat());
    const key = TAS.lastTrackKey;
    const track = key && tracks.get(key);
    if (track && TAS.simUrl) {
      toast('Run importée, calcul de son temps…');
      const sim = makeEvalSim(track);
      const fin = await sim.run(code, Math.min(MAX_FRAMES, last + 120000));
      sim.close();
      if (fin != null) {
        await addCapture('import', code, fin, { trackKey: key });
        toast(`Run importée : ${fmtTime(fin)} sur ${trackLabel(key)}.`);
        return;
      }
    }
    await addCapture('import', code, last);
    toast('Run importée. Ouvre sa piste pour que le bot puisse l\'utiliser.');
  }

  function buildUI() {
    const host = el('div', { id: 'polytrack-tas' });
    const root = host.attachShadow({ mode: 'open' });
    root.append(el('style', {}, CSS));
    const ui = TAS.ui = { host };

    // En-tête
    ui.chip = el('span', { class: 'chip' });
    const minBtn = el('button', { class: 'icon', title: 'Réduire / agrandir (F4)', on: { click: () => togglePanel() } }, '–');
    const hd = el('div', { class: 'hd' }, el('span', { class: 'logo' }, 'PolyTrack ', el('b', {}, 'TAS')), ui.chip, minBtn);
    ui.minBtn = minBtn;

    // Bandeau d'état
    ui.bannerTxt = el('span', { class: 'txt' });
    ui.bannerBtn = el('button', { class: 'sm ghost', style: 'border-color:currentColor;color:inherit' });
    ui.banner = el('div', { class: 'banner' }, ui.bannerTxt, ui.bannerBtn);

    // Onglets
    ui.tabs = {
      bot: el('button', { class: 'tab', on: { click: () => showTab('bot') } }, '🤖 Bot'),
      runs: el('button', { class: 'tab', on: { click: () => showTab('runs') } }, '📼 Mes runs'),
      adv: el('button', { class: 'tab', on: { click: () => showTab('adv') } }, '⚙ Avancé'),
    };
    ui.panes = { bot: el('div', { class: 'pane' }), runs: el('div', { class: 'pane' }), adv: el('div', { class: 'pane' }) };

    // --- Mes runs
    const codeIn = el('input', { class: 'grow', placeholder: 'Coller un code de run…' });
    ui.capsList = el('div', { style: 'margin-top:12px' });
    ui.panes.runs.append(
      el('p', { class: 'muted' }, 'Toutes les runs que tu regardes ou que tu termines sont enregistrées ici automatiquement.'),
      el('div', { class: 'row' }, codeIn, el('button', { on: { click: () => { importCode(codeIn.value); codeIn.value = ''; } } }, 'Importer')),
      ui.capsList);

    // --- Avancé
    ui.speedBtns = [1, 0.5, 0.25, 0.1, 0.05].map((s) =>
      el('button', { 'data-s': String(s), on: { click: () => { if (s === 1 || needTimeCtl()) setSpeed(s); } } }, s === 1 ? 'Normal' : `x${s}`));
    ui.pauseBtn = el('button', { class: 'grow', on: { click: togglePause } }, '⏸ Pause');
    ui.frame = el('div', { class: 'frame', style: 'margin:8px 0' });
    const timeSec = el('details', { open: true }, el('summary', {}, '⏱ Ralenti et image par image'),
      el('div', { class: 'in' },
        el('p', { class: 'muted' }, 'Pour faire un TAS à la main : ralentis ou mets en pause, puis avance image par image en tenant les touches voulues.'),
        el('div', { class: 'seg' }, ...ui.speedBtns),
        ui.frame,
        el('div', { class: 'row' }, ui.pauseBtn,
          el('button', { on: { click: () => step(1) } }, '+1'),
          el('button', { on: { click: () => step(10) } }, '+10'),
          el('button', { on: { click: () => step(100) } }, '+100')),
        el('div', { class: 'keys' },
          el('span', {}, el('kbd', {}, 'F8')), el('span', {}, 'pause / reprendre'),
          el('span', {}, el('kbd', {}, 'F9')), el('span', {}, 'avancer d\'1 frame (Maj : 10, Ctrl : 100)'),
          el('span', {}, el('kbd', {}, 'F7')), el('span', {}, 'changer la vitesse'),
          el('span', {}, el('kbd', {}, 'F4')), el('span', {}, 'réduire ce panneau'))));

    ui.ta = el('textarea', { spellcheck: false, placeholder: '0 up\n1520 up right\n1780 up' });
    ui.ta.value = TAS.editor;
    ui.ta.addEventListener('input', () => { TAS.editor = ui.ta.value; saveStore(); });
    const stopIn = el('input', { type: 'number', min: '0', placeholder: 'frame', style: 'width:90px' });
    const fromIn = el('input', { type: 'number', min: '0', placeholder: 'dès frame', style: 'width:90px' });
    const deltaIn = el('input', { type: 'number', placeholder: '± ms', style: 'width:70px' });
    ui.out = el('textarea', { readOnly: true, style: 'display:none;height:60px;margin-top:6px' });
    ui.edDetails = el('details', {}, el('summary', {}, '✎ Éditeur d\'inputs'),
      el('div', { class: 'in' },
        el('p', { class: 'muted' }, 'Une ligne par changement : la frame (1 frame = 1 ms) puis les touches tenues. Ex. ', el('code', {}, '1504 up left'), '. « - » = aucune touche.'),
        ui.ta,
        el('div', { class: 'row', style: 'margin-top:6px' },
          el('button', { class: 'green grow', on: { click: () => arm(null) } }, '▶ Jouer'),
          el('button', { class: 'grow', on: { click: () => { showTab('bot'); startBot(null); } } }, '🤖 Améliorer'),
          el('button', { class: 'ghost', on: { click: () => {
            try { setEditor(eventsToText(textToEvents(TAS.editor))); toast('Aucune erreur, texte remis en forme.'); } catch (e) { toast('Erreur : ' + e.message); }
          } } }, 'Vérifier')),
        el('div', { class: 'row', style: 'margin-top:6px' },
          el('button', { class: 'ghost grow', on: { click: () => copy(TAS.editor, 'Texte') } }, '📋 Copier le texte'),
          el('button', { class: 'ghost grow', on: { click: async () => {
            try { copy(await encodeToggles(eventsToToggles(textToEvents(TAS.editor))), 'Code'); } catch (e) { toast('Erreur : ' + e.message); }
          } } }, '📋 Copier le code')),
        ui.out,
        el('h3', { style: 'margin-top:12px' }, 'Rejouer puis reprendre la main'),
        el('div', { class: 'row' }, el('span', {}, 'Jusqu\'à la frame'), stopIn,
          el('button', { class: 'green', on: { click: () => {
            const f = parseInt(stopIn.value, 10);
            if (!Number.isFinite(f) || f < 0) { toast('Indique la frame où reprendre la main.'); return; }
            arm(f);
          } } }, '▶ Go')),
        el('h3', { style: 'margin-top:12px' }, 'Décaler les inputs'),
        el('div', { class: 'row' }, fromIn, deltaIn,
          el('button', { on: { click: () => {
            const f = parseInt(fromIn.value, 10), d = parseInt(deltaIn.value, 10);
            if (Number.isFinite(f) && Number.isFinite(d) && d !== 0) shiftFrames(f, d); else toast('Indique une frame et un décalage.');
          } } }, 'Décaler'))));

    ui.slotSel = el('select', { class: 'grow' });
    const nameIn = el('input', { class: 'grow', placeholder: 'Nom de la sauvegarde' });
    const saveSec = el('details', {}, el('summary', {}, '💾 Sauvegardes de l\'éditeur'),
      el('div', { class: 'in' },
        el('div', { class: 'row' }, ui.slotSel,
          el('button', { on: { click: () => { if (ui.slotSel.value) { setEditor(TAS.slots[ui.slotSel.value]); toast('Sauvegarde chargée dans l\'éditeur.'); } } } }, 'Charger'),
          el('button', { class: 'red', on: { click: () => { if (ui.slotSel.value) { delete TAS.slots[ui.slotSel.value]; saveStore(); renderSlots(); } } } }, '🗑')),
        el('div', { class: 'row', style: 'margin-top:6px' }, nameIn,
          el('button', { on: { click: () => {
            const n = nameIn.value.trim();
            if (!n) { toast('Donne un nom à la sauvegarde.'); return; }
            TAS.slots[n] = TAS.editor; saveStore(); renderSlots(); nameIn.value = ''; toast('Sauvegardé.');
          } } }, 'Sauver'))));

    const optSec = el('details', {}, el('summary', {}, '⚙ Options'),
      el('div', { class: 'in' },
        el('label', { class: 'cb' },
          el('input', { type: 'checkbox', checked: TAS.blockAll, on: { change: (e) => { TAS.blockAll = e.target.checked; saveStore(); } } }),
          el('span', {}, 'Ne jamais envoyer mes temps au classement', el('div', { class: 'muted' }, 'Les runs faites avec le TAS ou le bot ne sont jamais envoyées, même sans cette option.'))),
        el('label', { class: 'cb' },
          el('input', { type: 'checkbox', checked: TAS.noTimeCtl, on: { change: (e) => { TAS.noTimeCtl = e.target.checked; saveStore(); toast('Recharge la page pour appliquer.'); } } }),
          el('span', {}, 'Mode secours', el('div', { class: 'muted' }, 'À cocher seulement si le jeu ne se charge plus. Désactive pause et ralenti.')))));

    optSec.querySelector('.in').append(
      el('button', { class: 'ghost', style: 'width:100%', on: { click: () => copy(diagnostic(), 'Diagnostic') } }, '📋 Copier le diagnostic (en cas de problème)'));
    ui.panes.adv.append(timeSec, ui.edDetails, saveSec, optSec);

    const panel = el('div', { class: 'p' + (TAS.panelHidden ? ' min' : '') },
      hd, ui.banner, el('div', { class: 'tabs' }, ...Object.values(ui.tabs)),
      el('div', { class: 'main' }, ...Object.values(ui.panes)));
    ui.panel = panel;
    ui.toast = el('div', { class: 'toast' });
    root.append(panel, ui.toast);
    minBtn.textContent = TAS.panelHidden ? '+' : '–';

    // Cliquer un bouton ne doit pas voler le focus au jeu (sinon les touches n'y arrivent plus).
    panel.addEventListener('mousedown', (e) => {
      if (!/^(INPUT|TEXTAREA|SELECT|OPTION)$/.test(e.target.tagName)) {
        e.preventDefault();
        const a = root.activeElement;
        if (a && a.blur) a.blur();
      }
    });

    // Déplacement du panneau
    hd.addEventListener('pointerdown', (e) => {
      if (e.target.closest && e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const move = (ev) => {
        panel.style.left = Math.max(0, Math.min(innerWidth - 60, ev.clientX - dx)) + 'px';
        panel.style.top = Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy)) + 'px';
        panel.style.right = 'auto';
      };
      const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
      addEventListener('pointermove', move);
      addEventListener('pointerup', up);
    });

    document.documentElement.append(host);
    showTab(TAS.tab || 'bot');
    renderAll();
    renderSlots();
    setInterval(() => { if (BOT.running) { renderBot(); renderStatus(); } }, 1000);
  }

  function diagnostic() {
    const car = playerCar();
    return JSON.stringify({
      script: (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '?',
      page: location.host + location.pathname,
      simulation: !!TAS.simUrl, course: !!TAS.rt, controleTemps: TAS.rt ? TAS.rt.timeCtl : null,
      voiture: car ? { frames: car.frames, injectee: !!car.injected } : null,
      arme: !!TAS.armed, lecture: !!TAS.driving, demarree: !!TAS.carStarted, pause: TAS.paused, vitesse: TAS.speed,
      runs: TAS.captures.length, pistes: tracks.size, piste: TAS.lastTrackKey ? trackLabel(TAS.lastTrackKey) : null,
      bot: { tourne: BOT.running, essais: BOT.tries, depart: BOT.start, meilleur: BOT.best },
      navigateur: navigator.userAgent,
    });
  }

  function togglePanel() {
    TAS.panelHidden = !TAS.panelHidden;
    TAS.ui.panel.classList.toggle('min', TAS.panelHidden);
    TAS.ui.minBtn.textContent = TAS.panelHidden ? '+' : '–';
    saveStore();
  }

  // Clavier : raccourcis + le jeu ne doit pas recevoir ce qu'on tape dans le panneau.
  function keyGuard(e) {
    const ui = TAS.ui;
    // Seuls les champs de texte du panneau gardent le clavier pour eux.
    const t = e.composedPath()[0];
    if (ui && t && t.closest && ui.host.shadowRoot.contains(t) && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) {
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
