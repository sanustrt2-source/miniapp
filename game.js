/* ============================================================
   TURBO RUNNER — 3D endless runner (Three.js r149)
   ============================================================ */
(function () {
  'use strict';

  /* ---------- constants ---------- */
  const LANES = [-2.4, 0, 2.4];
  const BASE_SPEED = 13;
  const MAX_SPEED = 34;
  const GRAVITY = 32;
  const JUMP_V = 10.4;
  const STAND_H = 1.72;
  const SLIDE_H = 0.72;
  const SPAWN_Z = -80;
  const ROAD_TILE = 5.3125;

  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const damp = (c, t, rate, dt) => c + (t - c) * (1 - Math.exp(-rate * dt));
  const pick = (arr) => arr[(Math.random() * arr.length) | 0];
  const fmt = (n) => Math.round(n).toLocaleString('ru-RU');

  /* ---------- persistent state ---------- */
  const LB_KEY = 'turboRunnerLeaderboard';
  const NAME_KEY = 'turboRunnerPlayer';
  const MAX_LEADERS = 10;
  const DEFAULT_NAME = 'БЕГУН';

  // Облачный рейтинг (server.py). Пусто — API на том же адресе, откуда открыта игра.
  // Если сервер на другом домене, укажите его URL, например 'https://bot.example.com'.
  const CLOUD_API = '';
  const CLOUD_TIMEOUT_MS = 6500;

  function normalizeName(value) {
    let s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (s.length > 14) s = s.slice(0, 14).trim();
    return s;
  }
  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function sanitizeLeaderboard(raw) {
    if (!Array.isArray(raw)) return [];
    const list = [];
    for (let i = 0; i < raw.length; i++) {
      const e = raw[i];
      if (!e || typeof e !== 'object') continue;
      const score = Math.floor(Number(e.score));
      if (!isFinite(score) || score <= 0) continue;
      const dist = Number(e.distance);
      list.push({
        name: normalizeName(e.name) || DEFAULT_NAME,
        score: score,
        distance: e.distance != null && isFinite(dist) ? Math.max(0, dist) : null
      });
    }
    list.sort(function (a, b) { return b.score - a.score; });
    return list.slice(0, MAX_LEADERS);
  }

  function saveLeaderboard() {
    try { localStorage.setItem(LB_KEY, JSON.stringify(leaderboard)); } catch (e) { /* ignore */ }
  }
  function savePlayerName() {
    try { localStorage.setItem(NAME_KEY, playerName); } catch (e) { /* ignore */ }
  }

  let storedBest = 0;
  let storedMuted = false;
  let playerName = DEFAULT_NAME;
  let hasCustomName = false;
  let leaderboard = [];
  try {
    storedBest = Number(localStorage.getItem('turboRunnerBest') || 0) || 0;
    storedMuted = localStorage.getItem('turboRunnerMuted') === '1';
    const savedName = normalizeName(localStorage.getItem(NAME_KEY));
    if (savedName) {
      playerName = savedName;
      hasCustomName = true;
    }
    try {
      leaderboard = sanitizeLeaderboard(JSON.parse(localStorage.getItem(LB_KEY) || '[]'));
    } catch (e) { leaderboard = []; }
  } catch (e) { /* storage may be blocked */ }
  if (!leaderboard.length && storedBest > 0) {
    // переносим старый рекорд в таблицу лидеров
    leaderboard.push({ name: 'ЧЕМПИОН', score: Math.floor(storedBest), distance: null });
  }
  if (leaderboard.length && leaderboard[0].score > storedBest) {
    storedBest = leaderboard[0].score;
    try { localStorage.setItem('turboRunnerBest', String(storedBest)); } catch (e) { /* ignore */ }
  }

  // Контекст Telegram и состояние облачного рейтинга.
  // Функции readTelegramContext/cloudApiBase объявлены ниже и поднимаются движком.
  let tgContext = readTelegramContext();
  if (!hasCustomName && tgContext.name) playerName = tgContext.name;

  const cloud = {
    base: cloudApiBase(),
    status: cloudApiBase() === null ? 'disabled' : 'idle', // idle | loading | ready | error | disabled
    board: [],
    token: 0,
    run: { id: 0, state: 'idle', inTop: false, rank: 0, error: '' }
  };
  let nameDirty = false;
  let nameSyncTimer = null;
  let nameSyncSeq = 0;
  let nameSyncPayload = null;

  const G = {
    mode: 'menu',        // menu | playing | paused | dying | over | leaders
    speed: BASE_SPEED,
    distance: 0,
    coins: 0,
    best: storedBest,
    muted: storedMuted,
    lane: 1,
    targetX: 0,
    vy: 0,
    onGround: true,
    slideTimer: 0,
    slideQueued: false,
    runPhase: 0,
    tumble: 0,
    shake: 0,
    dyingTimer: 0,
    nextSpawn: 30,
    newRecord: false,
    lastScore: 0,
    lastEntryIdx: -1,
    leadersFrom: 'menu',
    hudTimer: 0
  };

  /* ---------- DOM ---------- */
  const canvas = document.getElementById('game');
  const overlay = document.getElementById('overlay');
  const hud = document.getElementById('hud');
  const scoreEl = document.getElementById('scoreEl');
  const coinEl = document.getElementById('coinEl');
  const distEl = document.getElementById('distEl');
  const bestEl = document.getElementById('bestEl');
  const speedFill = document.getElementById('speedFill');
  const pauseBtn = document.getElementById('pauseBtn');
  const muteBtn = document.getElementById('muteBtn');
  const hintEl = document.getElementById('hint');

  /* ---------- audio (tiny synth) ---------- */
  let audioCtx = null;
  function ensureAudio() {
    if (G.muted) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { /* audio unavailable */ }
  }
  function tone(freq, dur, type, vol, freqEnd, delay) {
    if (G.muted || !audioCtx) return;
    try {
      const t0 = audioCtx.currentTime + (delay || 0);
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      if (freqEnd) osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + dur);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(vol || 0.08, t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch (e) { /* ignore */ }
  }
  const sfx = {
    jump() { tone(320, 0.16, 'sine', 0.07, 660); },
    slide() { tone(240, 0.2, 'sawtooth', 0.035, 90); },
    lane() { tone(520, 0.06, 'square', 0.018, 720); },
    coin() {
      tone(880, 0.09, 'triangle', 0.07);
      tone(1320, 0.14, 'triangle', 0.06, null, 0.07);
    },
    crash() {
      tone(180, 0.5, 'sawtooth', 0.13, 40);
      tone(90, 0.6, 'square', 0.09, 30, 0.04);
    },
    start() {
      tone(440, 0.12, 'triangle', 0.07);
      tone(554, 0.12, 'triangle', 0.07, null, 0.11);
      tone(660, 0.2, 'triangle', 0.08, null, 0.22);
    },
    click() { tone(600, 0.05, 'square', 0.02); }
  };

  /* ---------- three.js globals ---------- */
  let renderer, scene, camera, clock;
  let player, visual, model, legL, legR, armL, armR, scarfTail, blobShadow;
  let roadTex;
  let dynamicGroup;
  let sunLight;

  let obstacles = [];
  let coins = [];
  let particles = [];
  let buildings = [];
  let lamps = [];

  const obstaclePools = { crate: [], wall: [], bar: [], hurdle: [] };
  const coinPool = [];
  const particlePool = [];
  let barMat, wallMat, wallEdgeMat;

  const camBase = new THREE.Vector3(0, 4.5, 8.8);
  const lookAt = new THREE.Vector3();

  /* ---------- texture helpers ---------- */
  function makeCanvas(w, h, draw) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = renderer ? renderer.capabilities.getMaxAnisotropy() : 1;
    tex.encoding = THREE.sRGBEncoding;
    return tex;
  }

  function makeRoadTexture() {
    return makeCanvas(256, 512, (g, w, h) => {
      g.fillStyle = '#2b2f3a';
      g.fillRect(0, 0, w, h);
      for (let i = 0; i < 2200; i++) {
        g.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.035) + ')';
        const s = Math.random() * 2.5 + 0.5;
        g.fillRect(Math.random() * w, Math.random() * h, s, s);
      }
      // subtle tyre wear
      const wear = g.createLinearGradient(0, 0, w, 0);
      wear.addColorStop(0, 'rgba(0,0,0,0.18)');
      wear.addColorStop(0.2, 'rgba(0,0,0,0)');
      wear.addColorStop(0.5, 'rgba(0,0,0,0.1)');
      wear.addColorStop(0.8, 'rgba(0,0,0,0)');
      wear.addColorStop(1, 'rgba(0,0,0,0.18)');
      g.fillStyle = wear;
      g.fillRect(0, 0, w, h);

      // lane dashes (3 lanes across 256px)
      g.fillStyle = 'rgba(255,255,255,0.55)';
      for (const x of [85, 171]) {
        g.fillRect(x - 4, 0, 8, 280);
      }
      // edge lines
      g.fillStyle = 'rgba(255,255,255,0.6)';
      g.fillRect(6, 0, 6, h);
      g.fillRect(w - 12, 0, 6, h);
      // small reflective studs
      g.fillStyle = 'rgba(255,209,102,0.55)';
      for (let y = 30; y < h; y += 128) {
        g.fillRect(2, y, 4, 10);
        g.fillRect(w - 6, y, 4, 10);
      }
    });
  }

  function makeWindowsTexture(base, lit) {
    return makeCanvas(256, 512, (g, w, h) => {
      g.fillStyle = base;
      g.fillRect(0, 0, w, h);
      // seamless facade grid: 8 windows across, 16 floors
      const cell = 32;
      for (let y = 0; y < h; y += cell) {
        for (let x = 0; x < w; x += cell) {
          g.fillStyle = 'rgba(0,0,0,0.24)';
          g.fillRect(x + 5, y + 5, 24, 24);
          const on = Math.random() < 0.55;
          if (on) {
            g.fillStyle = lit;
            g.globalAlpha = rand(0.4, 0.95);
          } else {
            g.fillStyle = 'rgba(3,6,14,0.6)';
            g.globalAlpha = 1;
          }
          g.fillRect(x + 7, y + 7, 20, 22);
          g.globalAlpha = 1;
        }
      }
      g.fillStyle = 'rgba(0,0,0,0.22)';
      for (let y = 0; y < h; y += cell) g.fillRect(0, y, w, 2);
    });
  }

  function makeBuildingMap(baseTex, w, h) {
    const tex = baseTex.clone();
    tex.needsUpdate = true;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(Math.max(1, Math.round(w / 12)), Math.max(1, Math.round(h / 30)));
    return tex;
  }

  function makeGlowTexture() {
    return makeCanvas(256, 256, (g, w, h) => {
      const grd = g.createRadialGradient(w / 2, h / 2, 4, w / 2, h / 2, w / 2);
      grd.addColorStop(0, 'rgba(255,248,220,1)');
      grd.addColorStop(0.18, 'rgba(255,232,180,0.9)');
      grd.addColorStop(0.45, 'rgba(255,190,110,0.4)');
      grd.addColorStop(1, 'rgba(255,170,80,0)');
      g.fillStyle = grd;
      g.fillRect(0, 0, w, h);
    });
  }

  function makeCloudTexture() {
    return makeCanvas(256, 128, (g, w, h) => {
      g.clearRect(0, 0, w, h);
      const blobs = [
        [70, 76, 46], [120, 62, 54], [172, 76, 42], [96, 86, 34], [146, 88, 36]
      ];
      for (const b of blobs) {
        const grd = g.createRadialGradient(b[0], b[1], 2, b[0], b[1], b[2]);
        grd.addColorStop(0, 'rgba(255,255,255,0.95)');
        grd.addColorStop(0.65, 'rgba(255,255,255,0.55)');
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(0, 0, w, h);
      }
    });
  }

  function makeCrateTexture() {
    return makeCanvas(128, 128, (g, w, h) => {
      g.fillStyle = '#ff8a3d';
      g.fillRect(0, 0, w, h);
      g.save();
      g.beginPath(); g.rect(0, 0, w, h); g.clip();
      g.strokeStyle = '#2a1a1f';
      g.lineWidth = 16;
      for (let i = -h; i < w + h; i += 40) {
        g.beginPath(); g.moveTo(i, 0); g.lineTo(i + h, h); g.stroke();
      }
      g.restore();
      g.strokeStyle = '#2a1a1f';
      g.lineWidth = 10;
      g.strokeRect(5, 5, w - 10, h - 10);
      g.fillStyle = 'rgba(255,255,255,0.22)';
      g.fillRect(5, 5, w - 10, 8);
    });
  }

  function makeHurdleTexture() {
    return makeCanvas(128, 64, (g, w, h) => {
      g.fillStyle = '#f4f7ff';
      g.fillRect(0, 0, w, h);
      g.fillStyle = '#ff3b5c';
      for (let i = -h; i < w + h; i += 44) {
        g.save();
        g.beginPath();
        g.moveTo(i, 0); g.lineTo(i + 22, 0); g.lineTo(i + 22 + h, h); g.lineTo(i + h, h);
        g.closePath(); g.fill();
        g.restore();
      }
    });
  }

  /* ---------- init ---------- */
  function init() {
    if (THREE.ColorManagement) THREE.ColorManagement.legacyMode = false;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    } catch (err) {
      showFatal('WebGL недоступен в этом браузере. Попробуйте Chrome, Edge или Firefox.');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;

    scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xf3c69f, 48, 150);

    camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 750);
    camera.position.copy(camBase);

    buildSky();
    buildLights();
    buildRoad();
    buildScenery();
    buildPlayer();
    buildPools();
    setupInput();
    updateMuteButtons();
    initTelegram();
    refreshCloudLeaderboard();

    clock = new THREE.Clock();
    updateHud();
    goMenu();
    requestAnimationFrame(loop);
  }

  function showFatal(msg) {
    overlay.innerHTML = '<div class="panel"><div class="eyebrow">ОШИБКА</div>' +
      '<h1 class="logo">TURBO<span>RUNNER</span></h1>' +
      '<p class="fatal">' + msg + '</p></div>';
    overlay.classList.remove('hidden');
  }

  /* ---------- sky ---------- */
  function buildSky() {
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        topColor: { value: new THREE.Color('#1c5cab').convertLinearToSRGB() },
        horizonColor: { value: new THREE.Color('#ffd9b0').convertLinearToSRGB() },
        offset: { value: 30 },
        exponent: { value: 0.72 }
      },
      vertexShader: [
        'varying vec3 vWorldPosition;',
        'void main() {',
        '  vec4 wp = modelMatrix * vec4(position, 1.0);',
        '  vWorldPosition = wp.xyz;',
        '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
        '}'
      ].join('\n'),
      fragmentShader: [
        'uniform vec3 topColor;',
        'uniform vec3 horizonColor;',
        'uniform float offset;',
        'uniform float exponent;',
        'varying vec3 vWorldPosition;',
        'void main() {',
        '  float h = normalize(vWorldPosition + vec3(0.0, offset, 0.0)).y;',
        '  float t = pow(max(h, 0.0), exponent);',
        '  gl_FragColor = vec4(mix(horizonColor, topColor, t), 1.0);',
        '}'
      ].join('\n')
    });
    const sky = new THREE.Mesh(new THREE.SphereGeometry(460, 32, 20), skyMat);
    sky.renderOrder = -10;
    scene.add(sky);

    const sunSprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: makeGlowTexture(), transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, fog: false
    }));
    sunSprite.position.set(-125, 100, -300);
    sunSprite.scale.set(210, 210, 1);
    scene.add(sunSprite);

    const cloudTex = makeCloudTexture();
    for (let i = 0; i < 8; i++) {
      const cl = new THREE.Sprite(new THREE.SpriteMaterial({
        map: cloudTex, transparent: true, opacity: rand(0.5, 0.85),
        depthWrite: false, fog: false
      }));
      cl.position.set(rand(-190, 190), rand(48, 95), rand(-360, -280));
      cl.scale.set(rand(65, 120), rand(26, 46), 1);
      scene.add(cl);
    }
  }

  /* ---------- lights ---------- */
  function buildLights() {
    scene.add(new THREE.HemisphereLight(0xbfe0ff, 0x6b5236, 1.0));

    sunLight = new THREE.DirectionalLight(0xfff1d6, 2.0);
    sunLight.position.set(24, 36, 18);
    sunLight.target.position.set(0, 0, -14);
    sunLight.castShadow = true;
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    sunLight.shadow.mapSize.set(isMobile ? 1024 : 2048, isMobile ? 1024 : 2048);
    const sc = sunLight.shadow.camera;
    sc.left = -24; sc.right = 24; sc.top = 30; sc.bottom = -30; sc.near = 1; sc.far = 110;
    sunLight.shadow.bias = -0.0004;
    sunLight.shadow.normalBias = 0.02;
    scene.add(sunLight);
    scene.add(sunLight.target);
  }

  /* ---------- road & ground ---------- */
  function buildRoad() {
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(700, 700),
      new THREE.MeshStandardMaterial({ color: '#6e7891', roughness: 1, metalness: 0 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.045, -150);
    scene.add(ground);

    roadTex = makeRoadTexture();
    roadTex.wrapS = roadTex.wrapT = THREE.RepeatWrapping;
    roadTex.repeat.set(1, 64);

    const road = new THREE.Mesh(
      new THREE.PlaneGeometry(8.4, 340),
      new THREE.MeshStandardMaterial({ map: roadTex, roughness: 0.92, metalness: 0.03 })
    );
    road.rotation.x = -Math.PI / 2;
    road.position.set(0, 0.012, -150);
    road.receiveShadow = true;
    scene.add(road);

    const walkMat = new THREE.MeshStandardMaterial({ color: '#8791a6', roughness: 0.95 });
    const curbMat = new THREE.MeshStandardMaterial({ color: '#d7dce6', roughness: 0.8 });
    for (const s of [-1, 1]) {
      const walk = new THREE.Mesh(new THREE.BoxGeometry(5.8, 0.3, 340), walkMat);
      walk.position.set(s * 7.1, 0.15, -150);
      walk.receiveShadow = true;
      scene.add(walk);

      const curb = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.36, 340), curbMat);
      curb.position.set(s * 4.32, 0.18, -150);
      curb.receiveShadow = true;
      scene.add(curb);
    }

    dynamicGroup = new THREE.Group();
    scene.add(dynamicGroup);
  }

  /* ---------- city scenery ---------- */
  function buildScenery() {
    const wallTexes = [
      makeWindowsTexture('#35425f', '#ffe3ab'),
      makeWindowsTexture('#443a60', '#ffd19a'),
      makeWindowsTexture('#2f4557', '#a9ecff')
    ];
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const roofMat = new THREE.MeshStandardMaterial({ color: '#242b3a', roughness: 0.9 });

    for (let i = 0; i < 28; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const g = new THREE.Group();
      const w = rand(4.5, 8);
      const h = rand(9, 38);
      const d = rand(6, 13);

      const mat = new THREE.MeshStandardMaterial({
        map: makeBuildingMap(pick(wallTexes), w, h),
        roughness: 0.88,
        metalness: 0.04,
        color: new THREE.Color().setHSL(rand(0, 1), 0.12, rand(0.8, 0.98))
      });
      const body = new THREE.Mesh(boxGeo, mat);
      body.scale.set(w, h, d);
      body.position.y = h / 2;
      g.add(body);

      const roof = new THREE.Mesh(boxGeo, roofMat);
      roof.scale.set(w * 1.05, 0.6, d * 1.05);
      roof.position.y = h + 0.25;
      g.add(roof);

      if (Math.random() < 0.6) {
        const ant = new THREE.Mesh(boxGeo, roofMat);
        ant.scale.set(0.14, rand(2, 6), 0.14);
        ant.position.set(rand(-w * 0.25, w * 0.25), h + 1.6, rand(-d * 0.2, d * 0.2));
        g.add(ant);
      }

      g.position.set(side * rand(13.5, 19), 0.3, 18 - (i >> 1) * 14 - rand(0, 4));
      scene.add(g);
      buildings.push({ obj: g, side });
    }

    const poleMat = new THREE.MeshStandardMaterial({ color: '#2b3346', roughness: 0.55, metalness: 0.55 });
    const bulbMat = new THREE.MeshStandardMaterial({
      color: '#ffe2a8', emissive: '#ffca6b', emissiveIntensity: 1.2, roughness: 0.4
    });
    const poleGeo = new THREE.CylinderGeometry(0.07, 0.1, 3.6, 8);
    const armGeo = new THREE.BoxGeometry(0.9, 0.09, 0.09);
    const bulbGeo = new THREE.SphereGeometry(0.16, 10, 8);

    for (let i = 0; i < 12; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const g = new THREE.Group();
      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.position.y = 1.8;
      g.add(pole);
      const arm = new THREE.Mesh(armGeo, poleMat);
      arm.position.set(-side * 0.45, 3.6, 0);
      g.add(arm);
      const bulb = new THREE.Mesh(bulbGeo, bulbMat);
      bulb.position.set(-side * 0.86, 3.55, 0);
      g.add(bulb);
      g.position.set(side * 5.9, 0.3, 10 - (i >> 1) * 26 - rand(0, 3));
      scene.add(g);
      lamps.push({ obj: g, side });
    }
  }

  /* ---------- player ---------- */
  function buildPlayer() {
    const hoodie = new THREE.MeshStandardMaterial({ color: '#0da99a', roughness: 0.5, metalness: 0.08 });
    const dark = new THREE.MeshStandardMaterial({ color: '#151a26', roughness: 0.75, metalness: 0.05 });
    const skin = new THREE.MeshStandardMaterial({ color: '#f0bb92', roughness: 0.85 });
    const accent = new THREE.MeshStandardMaterial({ color: '#ff7a2f', roughness: 0.5, metalness: 0.05 });
    const white = new THREE.MeshStandardMaterial({ color: '#eef2fb', roughness: 0.5 });

    player = new THREE.Group();
    visual = new THREE.Group();
    model = new THREE.Group();
    player.add(visual);
    visual.add(model);

    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.31, 0.46, 6, 16), hoodie);
    torso.position.y = 1.16;
    torso.scale.z = 0.8;
    model.add(torso);

    const hips = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.22, 0.3), dark);
    hips.position.y = 0.84;
    model.add(hips);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.255, 20, 16), skin);
    head.position.y = 1.87;
    model.add(head);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.267, 20, 16, 0, Math.PI * 2, 0, Math.PI * 0.62), dark
    );
    hair.position.y = 1.885;
    model.add(hair);

    const brim = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.05, 0.2), accent);
    brim.position.set(0, 1.83, -0.21);
    model.add(brim);

    const eyeGeo = new THREE.SphereGeometry(0.033, 8, 8);
    const eyeMat = new THREE.MeshStandardMaterial({ color: '#1a1420', roughness: 0.4 });
    for (const sx of [-1, 1]) {
      const eye = new THREE.Mesh(eyeGeo, eyeMat);
      eye.position.set(sx * 0.09, 1.885, -0.235);
      model.add(eye);
    }

    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.42, 0.18), accent);
    pack.position.set(0, 1.2, 0.26);
    model.add(pack);
    const packTop = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.1, 0.14), white);
    packTop.position.set(0, 1.4, 0.27);
    model.add(packTop);

    const armGeo = new THREE.BoxGeometry(0.13, 0.5, 0.15);
    const handGeo = new THREE.SphereGeometry(0.075, 10, 8);
    function buildArm(side) {
      const pivot = new THREE.Group();
      pivot.position.set(side * 0.4, 1.48, 0);
      const arm = new THREE.Mesh(armGeo, hoodie);
      arm.position.y = -0.25;
      const hand = new THREE.Mesh(handGeo, skin);
      hand.position.y = -0.52;
      pivot.add(arm, hand);
      model.add(pivot);
      return pivot;
    }
    armL = buildArm(-1);
    armR = buildArm(1);

    const legGeo = new THREE.BoxGeometry(0.19, 0.6, 0.21);
    const shoeGeo = new THREE.BoxGeometry(0.21, 0.13, 0.32);
    function buildLeg(side) {
      const pivot = new THREE.Group();
      pivot.position.set(side * 0.16, 0.8, 0);
      const leg = new THREE.Mesh(legGeo, dark);
      leg.position.y = -0.3;
      const shoe = new THREE.Mesh(shoeGeo, white);
      shoe.position.set(0, -0.63, -0.06);
      pivot.add(leg, shoe);
      model.add(pivot);
      return pivot;
    }
    legL = buildLeg(-1);
    legR = buildLeg(1);

    const scarf = new THREE.Mesh(new THREE.BoxGeometry(0.37, 0.1, 0.34), accent);
    scarf.position.set(0, 1.57, 0.02);
    model.add(scarf);
    scarfTail = new THREE.Group();
    scarfTail.position.set(0, 1.53, 0.16);
    const tailMesh = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.05, 0.4), accent);
    tailMesh.position.z = 0.2;
    scarfTail.add(tailMesh);
    model.add(scarfTail);

    player.traverse((o) => { if (o.isMesh) o.castShadow = true; });
    player.position.set(0, 0, 0);
    scene.add(player);

    const blobTex = makeCanvas(128, 128, (g, w, h) => {
      const grd = g.createRadialGradient(w / 2, h / 2, 4, w / 2, h / 2, w / 2);
      grd.addColorStop(0, 'rgba(0,0,0,0.55)');
      grd.addColorStop(0.6, 'rgba(0,0,0,0.25)');
      grd.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grd;
      g.fillRect(0, 0, w, h);
    });
    blobShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.1, 1.7),
      new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, opacity: 0.32, depthWrite: false })
    );
    blobShadow.rotation.x = -Math.PI / 2;
    blobShadow.position.y = 0.025;
    scene.add(blobShadow);
  }

  /* ---------- obstacle / coin / particle pools ---------- */
  let crateGeo, wallGeo, barGeo, hurdleGeo, coinGeo, particleGeo;
  let crateMat, hurdleMat, coinMat, barOrbGeo, barOrbMat, wallBodyMat;

  const OBSTACLE_DEFS = {
    crate:  { halfW: 0.88, halfD: 0.5,  top: 1.06, bottom: 0 },
    wall:   { halfW: 0.9,  halfD: 0.28, top: 4.2,  bottom: 0 },
    bar:    { halfW: 1.05, halfD: 0.2,  top: 2.25, bottom: 1.65 },
    hurdle: { halfW: 4.25, halfD: 0.25, top: 0.9,  bottom: 0 }
  };

  function buildPools() {
    const crateTexture = makeCrateTexture();
    const hurdleTexture = makeHurdleTexture();
    hurdleTexture.wrapS = THREE.RepeatWrapping;
    hurdleTexture.repeat.set(5, 1);

    crateMat = new THREE.MeshStandardMaterial({ map: crateTexture, roughness: 0.68, metalness: 0.08 });
    hurdleMat = new THREE.MeshStandardMaterial({ map: hurdleTexture, roughness: 0.68, metalness: 0.08 });
    wallMat = new THREE.MeshStandardMaterial({
      color: '#ff3b6b', emissive: '#ff2d55', emissiveIntensity: 0.8, roughness: 0.35, metalness: 0.3
    });
    wallBodyMat = new THREE.MeshStandardMaterial({
      color: '#232a3d', roughness: 0.35, metalness: 0.65
    });
    barMat = new THREE.MeshStandardMaterial({
      color: '#38d9ff', emissive: '#18bde8', emissiveIntensity: 0.9, roughness: 0.3, metalness: 0.4
    });
    wallEdgeMat = new THREE.LineBasicMaterial({ color: '#ffd1dc', transparent: true, opacity: 0.9 });
    coinMat = new THREE.MeshStandardMaterial({
      color: '#ffd166', emissive: '#9a6a00', emissiveIntensity: 0.6, roughness: 0.22, metalness: 0.95
    });

    crateGeo = new THREE.BoxGeometry(1.76, 1.06, 1.0);
    wallGeo = new THREE.BoxGeometry(1.8, 4.2, 0.55);
    barGeo = new THREE.BoxGeometry(2.1, 0.6, 0.4);
    hurdleGeo = new THREE.BoxGeometry(8.5, 0.9, 0.5);
    coinGeo = new THREE.TorusGeometry(0.2, 0.06, 10, 22);
    particleGeo = new THREE.BoxGeometry(0.13, 0.13, 0.13);
    barOrbGeo = new THREE.SphereGeometry(0.16, 12, 8);
    barOrbMat = new THREE.MeshStandardMaterial({
      color: '#e6fdff', emissive: '#38d9ff', emissiveIntensity: 1.6, roughness: 0.2
    });
  }

  function buildObstacleMesh(type) {
    const g = new THREE.Group();
    if (type === 'crate') {
      const m = new THREE.Mesh(crateGeo, crateMat);
      m.position.y = 0.53;
      g.add(m);
    } else if (type === 'wall') {
      const body = new THREE.Mesh(wallGeo, wallBodyMat);
      body.position.y = 2.1;
      g.add(body);

      const vGeo = new THREE.BoxGeometry(0.09, 4.26, 0.58);
      for (const s of [-1, 1]) {
        const v = new THREE.Mesh(vGeo, wallMat);
        v.position.set(s * 0.87, 2.1, 0);
        g.add(v);
      }
      const hGeo = new THREE.BoxGeometry(1.8, 0.09, 0.58);
      for (const y of [0.07, 4.13]) {
        const h = new THREE.Mesh(hGeo, wallMat);
        h.position.set(0, y, 0);
        g.add(h);
      }
      const barGeoX = new THREE.BoxGeometry(1.75, 0.14, 0.62);
      for (const s of [-1, 1]) {
        const bar = new THREE.Mesh(barGeoX, wallMat);
        bar.position.set(0, 2.1, 0);
        bar.rotation.z = s * Math.PI / 4;
        g.add(bar);
      }
    } else if (type === 'bar') {
      const beam = new THREE.Mesh(barGeo, barMat);
      beam.position.y = 1.95;
      g.add(beam);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(barGeo), wallEdgeMat);
      edges.position.y = 1.95;
      g.add(edges);
      for (const s of [-1, 1]) {
        const orb = new THREE.Mesh(barOrbGeo, barOrbMat);
        orb.position.set(s * 1.04, 1.95, 0);
        g.add(orb);
      }
    } else {
      const beam = new THREE.Mesh(hurdleGeo, hurdleMat);
      beam.position.y = 0.45;
      g.add(beam);
      const postGeo = new THREE.BoxGeometry(0.16, 1.4, 0.16);
      for (const s of [-1, 1]) {
        const post = new THREE.Mesh(postGeo, wallMat);
        post.position.set(s * 4.2, 0.7, 0);
        g.add(post);
      }
      const lampGeo = new THREE.SphereGeometry(0.12, 8, 8);
      const lampMat = new THREE.MeshBasicMaterial({ color: '#ffe9a8' });
      for (const s of [-1, 1]) {
        const l = new THREE.Mesh(lampGeo, lampMat);
        l.position.set(s * 4.2, 1.45, 0);
        g.add(l);
      }
    }
    g.traverse((o) => { if (o.isMesh) o.castShadow = true; });
    return g;
  }

  function spawnObstacle(type, x, z) {
    let mesh = obstaclePools[type].pop();
    if (!mesh) mesh = buildObstacleMesh(type);
    mesh.position.set(x, 0, z);
    mesh.visible = true;
    dynamicGroup.add(mesh);
    const def = OBSTACLE_DEFS[type];
    obstacles.push({
      type: type, x: x, z: z, mesh: mesh,
      halfW: def.halfW, halfD: def.halfD, top: def.top, bottom: def.bottom
    });
  }

  function recycleObstacle(o) {
    dynamicGroup.remove(o.mesh);
    obstaclePools[o.type].push(o.mesh);
  }

  function spawnCoin(x, z, y) {
    let mesh = coinPool.pop();
    if (!mesh) {
      mesh = new THREE.Mesh(coinGeo, coinMat);
      mesh.castShadow = true;
    }
    mesh.position.set(x, y, z);
    mesh.rotation.set(0, Math.random() * Math.PI, 0);
    mesh.scale.setScalar(1);
    mesh.visible = true;
    dynamicGroup.add(mesh);
    coins.push({ mesh: mesh, x: x, z: z, baseY: y, phase: Math.random() * Math.PI * 2 });
  }

  function recycleCoin(c) {
    dynamicGroup.remove(c.mesh);
    coinPool.push(c.mesh);
  }

  function spawnCoinLine(x, z, count) {
    for (let i = 0; i < count; i++) spawnCoin(x, z - i * 2.2, 1.15);
  }

  function spawnCoinArc(x, zCenter, span, count, peak, baseY) {
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0.5 : i / (count - 1);
      spawnCoin(x, zCenter - span + t * span * 2, baseY + Math.sin(t * Math.PI) * peak);
    }
  }

  function spawnBurst(pos, color, count, power) {
    for (let i = 0; i < count; i++) {
      let p = particlePool.pop();
      if (!p) {
        const mat = new THREE.MeshBasicMaterial({ color: color, transparent: true, depthWrite: false });
        const mesh = new THREE.Mesh(particleGeo, mat);
        p = { mesh: mesh, vel: new THREE.Vector3(), life: 0, maxLife: 1 };
        scene.add(mesh);
      }
      p.mesh.visible = true;
      p.mesh.position.copy(pos);
      p.mesh.material.color.set(color);
      p.mesh.material.opacity = 1;
      p.mesh.scale.setScalar(rand(0.6, 1.4));
      p.vel.set(rand(-1, 1), rand(0.35, 1.5), rand(-1, 1)).normalize().multiplyScalar(rand(power * 0.35, power));
      p.life = rand(0.45, 0.9);
      p.maxLife = p.life;
      particles.push(p);
    }
  }

  function updateParticles(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        p.mesh.visible = false;
        particlePool.push(p);
        particles.splice(i, 1);
        continue;
      }
      p.vel.y -= 22 * dt;
      p.mesh.position.addScaledVector(p.vel, dt);
      if (p.mesh.position.y < 0.06) {
        p.mesh.position.y = 0.06;
        p.vel.y *= -0.35;
        p.vel.x *= 0.7;
        p.vel.z *= 0.7;
      }
      const k = p.life / p.maxLife;
      p.mesh.material.opacity = k;
      p.mesh.scale.setScalar(0.4 + k * 0.9);
      p.mesh.rotation.x += dt * 6;
      p.mesh.rotation.y += dt * 4;
    }
  }

  /* ---------- spawning ---------- */
  function spawnRow(zOverride) {
    const z = (zOverride === undefined) ? SPAWN_Z : zOverride;

    // rare full-width jump hurdle
    if (z === SPAWN_Z && Math.random() < 0.12) {
      spawnObstacle('hurdle', 0, z);
      spawnCoinArc(0, z, 3.4, 5, 1.25, 1.0);
      return;
    }

    const order = [0, 1, 2];
    for (let i = order.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
    }
    const blockCount = (G.distance > 140 && Math.random() < 0.36) ? 2 : 1;
    const blocked = order.slice(0, blockCount);
    const freeLane = order[blockCount];

    for (const lane of blocked) {
      const r = Math.random();
      const type = r < 0.52 ? 'crate' : (r < 0.78 ? 'bar' : 'wall');
      spawnObstacle(type, LANES[lane], z);
      if (type === 'crate' && Math.random() < 0.45) {
        spawnCoinArc(LANES[lane], z, 3.4, 5, 1.15, 1.0);
      }
    }

    if (Math.random() < 0.72) {
      spawnCoinLine(LANES[freeLane], z - 3, 5);
    } else if (Math.random() < 0.55) {
      spawnCoinArc(LANES[freeLane], z - 6, 4.5, 5, 1.2, 1.05);
    }
  }

  /* ---------- player actions ---------- */
  function getScore() { return Math.floor(G.distance) + G.coins * 10; }

  function changeLane(dir) {
    if (G.mode !== 'playing') return;
    const next = clamp(G.lane + dir, 0, 2);
    if (next === G.lane) return;
    G.lane = next;
    G.targetX = LANES[next];
    sfx.lane();
  }

  function tryJump() {
    if (G.mode !== 'playing') return;
    if (G.slideTimer > 0) G.slideTimer = 0;
    if (G.onGround) {
      G.vy = JUMP_V;
      G.onGround = false;
      sfx.jump();
    }
  }

  function trySlide() {
    if (G.mode !== 'playing') return;
    if (!G.onGround) {
      G.vy = Math.min(G.vy, -16);
      G.slideQueued = true;
      sfx.slide();
      return;
    }
    G.slideTimer = 0.65;
    sfx.slide();
  }

  /* ---------- player physics & look ---------- */
  function updatePlayerPhysics(dt) {
    if (!G.onGround) {
      G.vy -= GRAVITY * dt;
      player.position.y += G.vy * dt;
      if (player.position.y <= 0) {
        player.position.y = 0;
        G.vy = 0;
        G.onGround = true;
        if (G.slideQueued) {
          G.slideQueued = false;
          G.slideTimer = 0.65;
        }
      }
    }
    if (G.slideTimer > 0) G.slideTimer = Math.max(0, G.slideTimer - dt);
    player.position.x = damp(player.position.x, LANES[G.lane], 16, dt);
    G.targetX = LANES[G.lane];
  }

  function updatePlayerVisual(dt, t) {
    if (G.mode === 'dying') {
      G.tumble += dt * 7;
      visual.rotation.x = G.tumble;
      visual.rotation.z = 0;
      player.position.y = Math.max(0, player.position.y - dt * 6);
      if (blobShadow) {
        blobShadow.position.x = player.position.x;
        blobShadow.material.opacity = 0.3;
      }
      return;
    }
    if (G.mode === 'over') return;

    const sliding = G.slideTimer > 0;
    const running = G.onGround && !sliding;
    G.runPhase += dt * (7 + G.speed * 0.55);

    visual.rotation.x = damp(visual.rotation.x, sliding ? 1.02 : 0, 12, dt);
    const lean = clamp(-(G.targetX - player.position.x) * 0.55, -0.32, 0.32);
    visual.rotation.z = damp(visual.rotation.z, lean, 12, dt);

    let tLegL, tLegR, tArmL, tArmR, tBob;
    if (running) {
      const s = Math.sin(G.runPhase);
      tLegL = s * 0.95;
      tLegR = -s * 0.95;
      tArmL = -s * 0.75;
      tArmR = s * 0.75;
      tBob = Math.abs(Math.sin(G.runPhase)) * 0.07;
    } else if (sliding) {
      tLegL = 0.5; tLegR = 0.28; tArmL = -0.7; tArmR = -0.5; tBob = 0.01;
    } else {
      tLegL = 0.62; tLegR = -0.45; tArmL = -1.15; tArmR = -0.8; tBob = 0;
    }
    legL.rotation.x = damp(legL.rotation.x, tLegL, 18, dt);
    legR.rotation.x = damp(legR.rotation.x, tLegR, 18, dt);
    armL.rotation.x = damp(armL.rotation.x, tArmL, 18, dt);
    armR.rotation.x = damp(armR.rotation.x, tArmR, 18, dt);
    model.position.y = damp(model.position.y, tBob, 18, dt);

    scarfTail.rotation.x = Math.sin(t * 9) * 0.18 - 0.1;
    scarfTail.rotation.y = Math.sin(t * 7.5) * 0.28;

    if (blobShadow) {
      blobShadow.position.x = player.position.x;
      const air = clamp(player.position.y / 2.2, 0, 1);
      blobShadow.material.opacity = 0.32 * (1 - air * 0.65);
      blobShadow.scale.setScalar(1 + air * 0.55);
      blobShadow.position.y = 0.025;
    }
  }

  /* ---------- collision ---------- */
  function crash() {
    if (G.mode !== 'playing') return;
    G.mode = 'dying';
    G.dyingTimer = 0.85;
    G.shake = 0.8;
    G.slideTimer = 0;
    const p = player.position.clone();
    p.y += 1.05;
    spawnBurst(p, 0xff5f6d, 22, 7);
    spawnBurst(p, 0xffd166, 8, 4.5);
    sfx.crash();
  }

  function collectCoin(c, index) {
    G.coins++;
    spawnBurst(c.mesh.position.clone(), 0xffd166, 6, 4);
    sfx.coin();
    recycleCoin(c);
    coins.splice(index, 1);
  }

  function checkCollisions() {
    if (G.mode !== 'playing') return;
    const bottom = player.position.y;
    const sliding = G.slideTimer > 0;
    const top = bottom + (sliding ? SLIDE_H : STAND_H);
    const px = player.position.x;

    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      if (Math.abs(o.z) > o.halfD + 0.55) continue;
      if (Math.abs(o.x - px) > o.halfW + 0.35) continue;
      let hit = false;
      if (o.type === 'crate' || o.type === 'hurdle') hit = bottom < o.top;
      else if (o.type === 'wall') hit = true;
      else if (o.type === 'bar') hit = top > o.bottom;
      if (hit) { crash(); return; }
    }

    const centerY = bottom + (sliding ? 0.42 : 0.95);
    for (let i = coins.length - 1; i >= 0; i--) {
      const c = coins[i];
      if (Math.abs(c.z) < 0.95 && Math.abs(c.x - px) < 0.82 && Math.abs(c.baseY - centerY) < 1.05) {
        collectCoin(c, i);
      }
    }
  }

  /* ---------- world scrolling ---------- */
  function updateWorld(scroll, dt, t) {
    const dz = scroll * dt;

    for (let i = obstacles.length - 1; i >= 0; i--) {
      const o = obstacles[i];
      o.z += dz;
      o.mesh.position.z = o.z;
      if (o.z > 16) {
        recycleObstacle(o);
        obstacles.splice(i, 1);
      }
    }

    for (let i = coins.length - 1; i >= 0; i--) {
      const c = coins[i];
      c.z += dz;
      c.mesh.position.z = c.z;
      c.mesh.position.y = c.baseY + Math.sin(t * 3 + c.phase) * 0.07;
      c.mesh.rotation.y = t * 3.4 + c.phase;
      if (c.z > 14) {
        recycleCoin(c);
        coins.splice(i, 1);
      }
    }

    if (barMat) barMat.emissiveIntensity = 0.8 + Math.sin(t * 9) * 0.25;
    if (wallMat) wallMat.emissiveIntensity = 0.55 + Math.sin(t * 5 + 1.3) * 0.15;

    for (const b of buildings) {
      b.obj.position.z += dz;
      if (b.obj.position.z > 34) {
        let min = Infinity;
        for (const o of buildings) {
          if (o.side === b.side && o.obj.position.z < min) min = o.obj.position.z;
        }
        b.obj.position.z = min - rand(11, 18);
        b.obj.position.x = b.side * rand(13.5, 19);
      }
    }

    for (const l of lamps) {
      l.obj.position.z += dz;
      if (l.obj.position.z > 26) {
        let min = Infinity;
        for (const o of lamps) {
          if (o.side === l.side && o.obj.position.z < min) min = o.obj.position.z;
        }
        l.obj.position.z = min - rand(20, 28);
      }
    }

    roadTex.offset.y += dz / ROAD_TILE;
  }

  /* ---------- camera ---------- */
  function updateCamera(dt) {
    camBase.x = damp(camBase.x, player.position.x * 0.42, 5.5, dt);
    camBase.y = damp(camBase.y, 4.4 + player.position.y * 0.16, 5.5, dt);
    camBase.z = 8.8;

    camera.position.copy(camBase);
    if (G.shake > 0.001) {
      camera.position.x += (Math.random() - 0.5) * G.shake;
      camera.position.y += (Math.random() - 0.5) * G.shake * 0.8;
      G.shake *= Math.exp(-dt * 6);
    }
    lookAt.set(player.position.x * 0.22, 1.4 + player.position.y * 0.26, -9);
    camera.lookAt(lookAt);

    const fovTarget = 60 + Math.max(0, G.speed - BASE_SPEED) * 0.42;
    if (Math.abs(camera.fov - fovTarget) > 0.04) {
      camera.fov = damp(camera.fov, fovTarget, 4, dt);
      camera.updateProjectionMatrix();
    }
  }

  /* ---------- main loop ---------- */
  function update(dt, t) {
    if (G.mode === 'playing') {
      G.speed = Math.min(MAX_SPEED, BASE_SPEED + G.distance * 0.018);
      G.distance += G.speed * dt;

      if (G.distance >= G.nextSpawn) {
        spawnRow();
        G.nextSpawn = G.distance + 20 + G.speed * 0.85 + Math.random() * 10;
      }

      updatePlayerPhysics(dt);
      const subN = Math.min(3, Math.max(1, Math.ceil(dt / (1 / 60))));
      const subDt = dt / subN;
      for (let s = 0; s < subN; s++) {
        updateWorld(G.speed, subDt, t);
        checkCollisions();
        if (G.mode !== 'playing') break;
      }
    } else if (G.mode === 'dying') {
      G.dyingTimer -= dt;
      G.speed *= Math.exp(-dt * 3.2);
      updateWorld(G.speed, dt, t);
      if (G.dyingTimer <= 0) finishGame();
    } else if (G.mode === 'menu') {
      G.speed = 7;
      updateWorld(G.speed, dt, t);
    }

    updatePlayerVisual(dt, t);
    updateParticles(dt);
    updateCamera(dt);

    G.hudTimer += dt;
    if (G.hudTimer > 0.09) {
      G.hudTimer = 0;
      if (G.mode === 'playing' || G.mode === 'dying' || G.mode === 'paused') updateHud();
    }
  }

  function loop() {
    requestAnimationFrame(loop);
    const dt = Math.min(clock.getDelta(), 0.05);
    const t = clock.elapsedTime;
    if (G.mode !== 'paused' && G.mode !== 'leaders') update(dt, t);
    renderer.render(scene, camera);
  }

  /* ---------- world reset ---------- */
  function resetWorld() {
    for (const o of obstacles) recycleObstacle(o);
    obstacles.length = 0;
    for (const c of coins) recycleCoin(c);
    coins.length = 0;
    for (const p of particles) {
      p.mesh.visible = false;
      particlePool.push(p);
    }
    particles.length = 0;

    G.distance = 0;
    G.coins = 0;
    G.speed = BASE_SPEED;
    G.lane = 1;
    G.targetX = 0;
    G.vy = 0;
    G.onGround = true;
    G.slideTimer = 0;
    G.slideQueued = false;
    G.runPhase = 0;
    G.tumble = 0;
    G.shake = 0;
    G.dyingTimer = 0;
    G.nextSpawn = 26;
    G.newRecord = false;
    G.lastScore = 0;
    G.lastEntryIdx = -1;

    if (player) {
      player.position.set(0, 0, 0);
      visual.rotation.set(0, 0, 0);
      visual.position.set(0, 0, 0);
      model.position.set(0, 0, 0);
      legL.rotation.set(0, 0, 0);
      legR.rotation.set(0, 0, 0);
      armL.rotation.set(0, 0, 0);
      armR.rotation.set(0, 0, 0);
      if (blobShadow) blobShadow.position.set(0, 0.025, 0);
    }
    updateHud();
  }

  /* ---------- HUD ---------- */
  function updateHud() {
    const score = getScore();
    scoreEl.textContent = fmt(score);
    coinEl.textContent = G.coins;
    distEl.textContent = fmt(G.distance) + ' м';
    bestEl.textContent = fmt(Math.max(G.best, score));
    const pct = clamp((G.speed - BASE_SPEED) / (MAX_SPEED - BASE_SPEED), 0, 1) * 100;
    speedFill.style.width = pct.toFixed(1) + '%';
  }

  /* ---------- overlay screens ---------- */
  function setOverlay(html) {
    overlay.innerHTML = html;
    overlay.classList.remove('hidden');
  }
  function hideOverlay() {
    overlay.classList.add('hidden');
  }

  function showMenuScreen() {
    setOverlay(
      '<div class="panel">' +
        '<div class="eyebrow">3D ENDLESS RUNNER</div>' +
        '<h1 class="logo">TURBO<span>RUNNER</span></h1>' +
        '<p class="tagline">Несёшься по закатному городу: меняй полосу, прыгай через ящики, ' +
          'скользи под лазерами и собирай монеты.</p>' +
        '<button class="btn" data-action="start">ИГРАТЬ</button>' +
        '<button class="btn ghost btn-gold" data-action="leaders">🏆 ТАБЛИЦА ЛИДЕРОВ' +
          (function () { const n = activeBoard().length; return n ? ' · ' + n : ''; })() + '</button>' +
        '<div class="keys">' +
          '<span><kbd>←</kbd><kbd>→</kbd> полоса</span>' +
          '<span><kbd>↑</kbd> <kbd>Space</kbd> прыжок</span>' +
          '<span><kbd>↓</kbd> слайд</span>' +
        '</div>' +
        '<div class="bestrow">Рекорд: <b>' + fmt(G.best) + '</b></div>' +
        '<div class="hint-mobile">Тач или мышь: перетаскивание — ⬅ ➡ полоса, ⬆ прыжок, ⬇ слайд; тап/клик — прыжок</div>' +
      '</div>'
    );
  }

  function showPauseScreen() {
    setOverlay(
      '<div class="panel" style="max-width:420px">' +
        '<div class="eyebrow">ПАУЗА</div>' +
        '<h2 class="over-title">ПЕРЕДЫШКА</h2>' +
        '<div class="stats" style="margin-top:20px">' +
          '<div><span>СЧЁТ</span><b>' + fmt(getScore()) + '</b></div>' +
          '<div><span>ДИСТАНЦИЯ</span><b>' + fmt(G.distance) + ' м</b></div>' +
          '<div><span>МОНЕТЫ</span><b>' + G.coins + '</b></div>' +
        '</div>' +
        '<button class="btn" data-action="resume">ПРОДОЛЖИТЬ</button>' +
        '<button class="btn ghost" data-action="restart">ЗАНОВО</button>' +
        '<button class="btn ghost" data-action="menu">В МЕНЮ</button>' +
      '</div>'
    );
  }

  /* ---------- cloud leaderboard (server.py + Supabase) ---------- */
  function cloudApiBase() {
    if (CLOUD_API) return CLOUD_API.replace(/\/+$/, '');
    if (location.protocol === 'http:' || location.protocol === 'https:') return '';
    return null; // file:// — облако недоступно, работает локальная таблица
  }

  function readTelegramContext() {
    let initData = '';
    let user = null;
    // 1) Telegram передаёт подписанные данные в hash: #tgWebAppData=...
    try {
      const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
      initData = hash.get('tgWebAppData') || '';
    } catch (e) { /* ignore */ }
    // 2) если официальный SDK уже загружен, берём данные и из него
    let sdk = null;
    try { sdk = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null; } catch (e) { sdk = null; }
    if (sdk) {
      if (!initData && sdk.initData) initData = sdk.initData;
      if (sdk.initDataUnsafe && sdk.initDataUnsafe.user) user = sdk.initDataUnsafe.user;
    }
    if (initData) {
      try {
        const parsed = JSON.parse(new URLSearchParams(initData).get('user') || 'null');
        if (parsed && typeof parsed === 'object') user = parsed;
      } catch (e) { /* ignore */ }
    }
    let id = null;
    if (user && user.id != null) {
      const n = Number(user.id);
      if (isFinite(n) && n > 0 && Math.floor(n) === n && n <= 9007199254740991) id = n;
    }
    let name = '';
    if (user) {
      name = normalizeName([user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || '');
    }
    return { id: id, name: name, initData: initData || '' };
  }

  function refreshTelegramIdentity() {
    const next = readTelegramContext();
    const changed = next.id !== tgContext.id || next.initData !== tgContext.initData;
    if (next.id || next.name || next.initData) tgContext = next;
    if (!hasCustomName && tgContext.name) playerName = tgContext.name;
    if (changed && cloud.base !== null) refreshCloudLeaderboard();
  }

  function initTelegram() {
    let sdk = null;
    try { sdk = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null; } catch (e) { sdk = null; }
    if (sdk) {
      try { sdk.ready(); sdk.expand(); } catch (e) { /* ignore */ }
      refreshTelegramIdentity();
      return;
    }
    let inTelegram = false;
    try {
      inTelegram = /(?:^|[#&])tgWebAppData=/.test(location.hash) ||
        /(?:^|[#&])tgWebAppPlatform=/.test(location.hash) ||
        !!window.TelegramWebviewProxy;
    } catch (e) { /* ignore */ }
    if (!inTelegram) return;
    // Официальный SDK нужен для ready()/expand() и актуального initData.
    // Если он не загрузился (нет сети), данных из hash достаточно для игры.
    const script = document.createElement('script');
    script.src = 'https://telegram.org/js/telegram-web-app.js';
    script.onload = function () {
      try {
        const tg = window.Telegram && window.Telegram.WebApp;
        if (tg) { tg.ready(); tg.expand(); }
      } catch (e) { /* ignore */ }
      refreshTelegramIdentity();
    };
    script.onerror = function () { /* ignore */ };
    document.head.appendChild(script);
  }

  function cloudRequest(path, options) {
    if (cloud.base === null) return Promise.reject(new Error('Облачный рейтинг не подключён'));
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({ 'Accept': 'application/json' }, opts.headers || {});
    if (tgContext.initData) opts.headers['X-Telegram-Init-Data'] = tgContext.initData;
    let timer = null;
    if (typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(function () {
        try { controller.abort(); } catch (e) { /* ignore */ }
      }, CLOUD_TIMEOUT_MS);
    }
    return fetch(cloud.base + path, opts).then(function (res) {
      return res.text().then(function (text) {
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok) {
          const msg = data && typeof data.error === 'string'
            ? data.error
            : 'Сервис рейтинга ответил ошибкой ' + res.status;
          const err = new Error(msg);
          err.httpStatus = res.status;
          throw err;
        }
        if (!data || typeof data !== 'object') throw new Error('Сервис рейтинга вернул некорректный ответ');
        return data;
      });
    }).then(function (data) {
      if (timer) clearTimeout(timer);
      return data;
    }, function (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new Error('Сервер рейтинга не отвечает');
      if (err && err.httpStatus) throw err;
      throw new Error('Нет связи с сервером рейтинга');
    });
  }

  function cleanCloudName(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 64);
  }

  function sanitizeCloudRows(raw) {
    if (!Array.isArray(raw)) return [];
    const rows = [];
    for (let i = 0; i < raw.length && rows.length < MAX_LEADERS; i++) {
      const e = raw[i];
      if (!e || typeof e !== 'object') continue;
      const score = Math.floor(Number(e.score));
      if (!isFinite(score) || score <= 0) continue;
      const dist = Number(e.distance);
      rows.push({
        name: cleanCloudName(e.name) || 'Игрок',
        score: score,
        distance: e.distance != null && isFinite(dist) ? Math.max(0, Math.round(dist)) : null,
        isMe: !!e.is_me
      });
    }
    return rows;
  }

  function applyCloudBoard(data) {
    cloud.board = sanitizeCloudRows(data && data.leaderboard);
    cloud.status = 'ready';
    cloud.token++;
  }

  function useCloudBoard() {
    return cloud.base !== null && cloud.status === 'ready';
  }

  function activeBoard() {
    return useCloudBoard() ? cloud.board : leaderboard;
  }

  function updateMenuLeaderboardButton() {
    const btn = overlay.querySelector('[data-action="leaders"]');
    if (!btn) return;
    const count = activeBoard().length;
    btn.textContent = '🏆 ТАБЛИЦА ЛИДЕРОВ' + (count ? ' · ' + count : '');
  }

  function onCloudUpdated() {
    if (G.mode === 'menu') updateMenuLeaderboardButton();
    else if (G.mode === 'leaders') showLeaderboardScreen();
    else if (G.mode === 'over') renderGameOverLeaderboard();
  }

  function refreshCloudLeaderboard() {
    if (cloud.base === null) return;
    const myToken = ++cloud.token;
    if (cloud.status !== 'ready') cloud.status = 'loading';
    cloudRequest('/api/leaderboard', { method: 'GET', cache: 'no-store' })
      .then(function (data) {
        if (myToken !== cloud.token) return;
        applyCloudBoard(data);
        onCloudUpdated();
      })
      .catch(function () {
        if (myToken !== cloud.token) return;
        cloud.status = 'error';
        onCloudUpdated();
      });
  }

  function submitScoreToCloud(score, distance, coins) {
    const run = cloud.run;
    nameDirty = false;
    nameSyncPayload = null;
    clearTimeout(nameSyncTimer);
    run.id++;
    const runId = run.id;
    run.state = 'idle';
    run.inTop = false;
    run.rank = 0;
    run.error = '';
    if (cloud.base === null || score <= 0) {
      if (G.mode === 'over') renderGameOverLeaderboard();
      return;
    }
    if (!tgContext.id) {
      run.state = 'guest';
      if (G.mode === 'over') renderGameOverLeaderboard();
      return;
    }
    run.state = 'sending';
    if (G.mode === 'over') renderGameOverLeaderboard();
    cloudRequest('/api/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        initData: tgContext.initData || '',
        name: playerName || DEFAULT_NAME,
        score: score,
        distance: distance,
        coins: coins
      })
    }).then(function (data) {
      if (data && Array.isArray(data.leaderboard)) {
        applyCloudBoard(data);
        if (nameDirty) {
          for (let i = 0; i < cloud.board.length; i++) {
            if (cloud.board[i].isMe) cloud.board[i].name = playerName || DEFAULT_NAME;
          }
        }
      }
      if (run.id !== runId) { onCloudUpdated(); return; }
      run.state = 'ok';
      run.inTop = !!(data && data.me && data.me.in_top);
      run.rank = data && data.me && data.me.rank ? data.me.rank : 0;
      if (G.mode === 'over') renderGameOverLeaderboard();
      else onCloudUpdated();
      if (nameDirty) {
        nameDirty = false;
        scheduleNameSync({ score: score, distance: distance, coins: coins, runId: runId }, 120);
      }
    }).catch(function (err) {
      if (run.id !== runId) return;
      nameDirty = false;
      run.state = 'error';
      run.error = err && err.message ? err.message : 'сервер рейтинга недоступен';
      if (G.mode === 'over') renderGameOverLeaderboard();
    });
  }

  function scheduleNameSync(payload, delay) {
    nameSyncPayload = payload;
    clearTimeout(nameSyncTimer);
    nameSyncTimer = setTimeout(syncNameToCloud, delay == null ? 550 : delay);
  }

  function syncNameToCloud() {
    const payload = nameSyncPayload;
    if (!payload || cloud.base === null || !tgContext.id) return;
    const seq = ++nameSyncSeq;
    cloudRequest('/api/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        initData: tgContext.initData || '',
        name: playerName || DEFAULT_NAME,
        score: payload.score,
        distance: payload.distance,
        coins: payload.coins
      })
    }).then(function (data) {
      if (seq !== nameSyncSeq) return;
      if (!data || !Array.isArray(data.leaderboard)) return;
      applyCloudBoard(data);
      const sameRun = cloud.run.id === payload.runId;
      if (sameRun && cloud.run.state === 'error') {
        // первая отправка не прошла, но повтор с именем удался — результат всё равно в облаке
        cloud.run.state = 'ok';
        cloud.run.error = '';
        cloud.run.inTop = !!(data.me && data.me.in_top);
        cloud.run.rank = data.me && data.me.rank ? data.me.rank : 0;
      }
      if (sameRun && G.mode === 'over') renderGameOverLeaderboard();
      else onCloudUpdated();
    }).catch(function () { /* имя обновится при следующей записи; игру не тревожим */ });
  }

  function gameOverUsesCloud() {
    return useCloudBoard() && cloud.run.state !== 'error' && cloud.run.state !== 'guest';
  }

  function gameOverNoteHtml(score, cloudMode) {
    if (cloudMode) {
      if (cloud.run.state === 'sending') {
        return '<div class="lb-note">☁️ Отправляем результат в облачный рейтинг…</div>';
      }
      if (score > 0 && cloud.run.state === 'ok') {
        const idx = cloud.board.findIndex(function (e) { return e.isMe; });
        if (idx >= 0) return '<div class="lb-note good">🏆 Ты в таблице лидеров — <b>' + (idx + 1) + '-е место</b></div>';
        if (cloud.board.length >= MAX_LEADERS) return '<div class="lb-note">В топ-' + MAX_LEADERS + ' не попал — нужно больше очков!</div>';
        return '<div class="lb-note">Облачный рейтинг пока пуст — стань первым!</div>';
      }
      return '<div class="lb-note">Набери очки, чтобы попасть в таблицу лидеров.</div>';
    }
    const idx = G.lastEntryIdx;
    if (idx >= 0) return '<div class="lb-note good">🏆 Ты в таблице лидеров — <b>' + (idx + 1) + '-е место</b></div>';
    if (leaderboard.length >= MAX_LEADERS) return '<div class="lb-note">В топ-' + MAX_LEADERS + ' не попал — нужно больше очков!</div>';
    return '<div class="lb-note">Набери очки, чтобы попасть в таблицу лидеров.</div>';
  }

  function gameOverStatusHtml() {
    if (cloud.base === null) return '';
    const st = cloud.run.state;
    if (st === 'error') {
      return '<div class="lb-status warn">⚠️ Не удалось отправить результат: ' +
        escapeHtml(cloud.run.error || 'облако недоступно') + '. Показана локальная таблица.</div>';
    }
    if (st === 'guest') {
      return '<div class="lb-status">☁️ Играй через Telegram, чтобы попасть в общий рейтинг. Показана локальная таблица.</div>';
    }
    if (cloud.status === 'error') {
      return '<div class="lb-status warn">⚠️ Облачный рейтинг недоступен — показана локальная таблица.</div>';
    }
    if (cloud.status === 'loading' || cloud.status === 'idle') {
      if (st === 'sending') return '';
      return '<div class="lb-status">☁️ Загружаем общий рейтинг…</div>';
    }
    if (st === 'ok') {
      return '<div class="lb-status ok">☁️ Результат отправлен в облачный рейтинг.</div>';
    }
    return '';
  }

  function scrollNewRowIntoView() {
    const scroll = overlay.querySelector('.lb-scroll');
    const row = overlay.querySelector('.lb-row.is-new');
    if (!scroll || !row) return;
    const sr = scroll.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (rr.bottom > sr.bottom) scroll.scrollTop += rr.bottom - sr.bottom + 6;
    else if (rr.top < sr.top + 32) scroll.scrollTop -= sr.top + 32 - rr.top;
  }

  function renderGameOverLeaderboard() {
    const noteEl = document.getElementById('lbNote');
    const blockEl = document.getElementById('lbBlock');
    const statusEl = document.getElementById('lbStatus');
    if (!noteEl || !blockEl) return;
    const cloudMode = gameOverUsesCloud();
    const rows = cloudMode ? cloud.board : leaderboard;
    noteEl.innerHTML = gameOverNoteHtml(G.lastScore, cloudMode);
    blockEl.innerHTML = leaderboardTableHtml(rows, cloudMode
      ? function (e) { return !!e.isMe; }
      : function (e, i) { return i === G.lastEntryIdx; });
    if (statusEl) statusEl.innerHTML = gameOverStatusHtml();
    scrollNewRowIntoView();
  }

  /* ---------- leaderboard ---------- */
  function addLeaderboardEntry(entry) {
    if (!(entry.score > 0)) return -1;
    // в таблицу попадают только результаты выше худшего из топ-10
    if (leaderboard.length >= MAX_LEADERS && entry.score <= leaderboard[leaderboard.length - 1].score) return -1;
    leaderboard.push(entry);
    leaderboard.sort(function (a, b) { return b.score - a.score; });
    if (leaderboard.length > MAX_LEADERS) leaderboard.length = MAX_LEADERS;
    saveLeaderboard();
    return leaderboard.indexOf(entry);
  }

  function leaderboardTableHtml(rows, isHighlight) {
    if (!rows || !rows.length) {
      return '<div class="lb-empty">Пока пусто — стань первым лидером!</div>';
    }
    let html = '';
    for (let i = 0; i < rows.length; i++) {
      const e = rows[i];
      const hot = typeof isHighlight === 'function' && isHighlight(e, i);
      const cls = ['lb-row'];
      if (i < 3) cls.push('top' + (i + 1));
      if (hot) cls.push('is-new');
      html +=
        '<tr class="' + cls.join(' ') + '">' +
          '<td class="lb-rank">' + (i + 1) + '</td>' +
          '<td class="lb-name"' + (hot ? ' id="lbNewName"' : '') + '>' + escapeHtml(e.name) + '</td>' +
          '<td class="lb-score">' + fmt(e.score) + '</td>' +
          '<td class="lb-dist">' + (e.distance == null ? '—' : fmt(e.distance) + ' м') + '</td>' +
        '</tr>';
    }
    return '<div class="lb-scroll"><table class="lb-table">' +
      '<thead><tr><th>#</th><th>Игрок</th><th>Счёт</th><th>Дист.</th></tr></thead>' +
      '<tbody>' + html + '</tbody></table></div>';
  }

  function showLeaderboardScreen() {
    const cloudMode = useCloudBoard();
    const rows = cloudMode ? cloud.board : leaderboard;
    let subtitle;
    if (cloudMode) {
      subtitle = 'Общий рейтинг игроков Telegram. Топ-' + MAX_LEADERS + ' лучших результатов.';
    } else if (cloud.base === null) {
      subtitle = 'Топ-' + MAX_LEADERS + ' результатов. Таблица хранится в этом браузере.';
    } else if (cloud.status === 'loading' || cloud.status === 'idle') {
      subtitle = 'Загружаем общий рейтинг… Пока показана локальная таблица.';
    } else {
      subtitle = 'Облачный рейтинг недоступен — показана локальная таблица этого браузера.';
    }
    setOverlay(
      '<div class="panel" style="max-width:480px">' +
        '<div class="eyebrow">ЛУЧШИЕ ЗАЕЗДЫ</div>' +
        '<h2 class="over-title">ТАБЛИЦА ЛИДЕРОВ</h2>' +
        '<p class="lb-sub">' + subtitle + '</p>' +
        '<div class="lb-block">' + leaderboardTableHtml(rows, cloudMode
          ? function (e) { return !!e.isMe; }
          : null) + '</div>' +
        '<button class="btn ghost" data-action="leadersBack">НАЗАД</button>' +
      '</div>'
    );
  }

  function openLeaderboard() {
    if (G.mode !== 'menu' && G.mode !== 'over') return;
    G.leadersFrom = G.mode;
    G.mode = 'leaders';
    pauseBtn.hidden = true;
    showLeaderboardScreen();
    if (cloud.base !== null) refreshCloudLeaderboard();
  }

  function closeLeaderboard() {
    if (G.mode !== 'leaders') return;
    if (G.leadersFrom === 'over') {
      G.mode = 'over';
      showGameOverScreen(G.lastScore);
    } else {
      goMenu();
    }
  }

  function showGameOverScreen(score) {
    const idx = G.lastEntryIdx;
    // В Telegram имя можно менять даже если локальный топ-10 не достигнут:
    // результат всё равно уйдёт в общий облачный рейтинг.
    const showNameField = idx >= 0 || (cloud.base !== null && tgContext.id && score > 0);
    const nameField = showNameField
      ? '<div class="name-field">' +
          '<label for="leaderNameInput">ИМЯ В ТАБЛИЦЕ ЛИДЕРОВ</label>' +
          '<input id="leaderNameInput" class="name-input" type="text" maxlength="14" ' +
            'autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="done" ' +
            'value="' + escapeHtml(playerName || DEFAULT_NAME) + '">' +
        '</div>'
      : '';
    setOverlay(
      '<div class="panel" style="max-width:560px">' +
        '<div class="eyebrow">ЗАЕЗД ОКОНЧЕН</div>' +
        '<h2 class="over-title">СТОЛКНОВЕНИЕ</h2>' +
        (G.newRecord ? '<div class="record">🏆 НОВЫЙ РЕКОРД</div>' : '') +
        '<div class="score-big">' + fmt(score) + '</div>' +
        '<div class="stats">' +
          '<div><span>ДИСТАНЦИЯ</span><b>' + fmt(G.distance) + ' м</b></div>' +
          '<div><span>МОНЕТЫ</span><b>' + G.coins + '</b></div>' +
          '<div><span>РЕКОРД</span><b>' + fmt(G.best) + '</b></div>' +
        '</div>' +
        nameField +
        '<div class="lb-head">ТАБЛИЦА ЛИДЕРОВ</div>' +
        '<div id="lbNote"></div>' +
        '<div class="lb-block" id="lbBlock"></div>' +
        '<div id="lbStatus" class="lb-status"></div>' +
        '<button class="btn" data-action="restart">ЕЩЁ РАЗ</button>' +
        '<button class="btn ghost" data-action="menu">В МЕНЮ</button>' +
      '</div>'
    );
    renderGameOverLeaderboard();
  }

  /* ---------- hint ---------- */
  let hintTimer = null;
  function showHint(text, secs) {
    hintEl.textContent = text;
    hintEl.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(function () { hintEl.classList.remove('show'); }, secs * 1000);
  }
  function hideHint() {
    clearTimeout(hintTimer);
    hintEl.classList.remove('show');
  }

  /* ---------- game flow ---------- */
  function goMenu() {
    resetWorld();
    G.mode = 'menu';
    G.speed = 7;
    hud.classList.add('hidden');
    pauseBtn.hidden = true;
    hideHint();
    showMenuScreen();
    focusGameField();
  }

  function startGame() {
    ensureAudio();
    resetWorld();
    G.mode = 'playing';

    hideOverlay();
    hud.classList.remove('hidden');
    pauseBtn.hidden = false;
    pauseBtn.textContent = '⏸';

    spawnRow(-48);
    G.nextSpawn = 24;

    showHint('← → полоса · ↑ прыжок · ↓ слайд', 3.4);
    sfx.start();
    updateHud();
    focusGameField();
  }

  function pauseGame() {
    if (G.mode !== 'playing') return;
    G.mode = 'paused';
    pauseBtn.textContent = '▶';
    hideHint();
    showPauseScreen();
  }

  function resumeGame() {
    if (G.mode !== 'paused') return;
    G.mode = 'playing';
    hideOverlay();
    pauseBtn.textContent = '⏸';
    clock.getDelta();
    focusGameField();
  }

  function togglePause() {
    if (G.mode === 'playing') pauseGame();
    else if (G.mode === 'paused') resumeGame();
  }

  function finishGame() {
    if (G.mode !== 'dying') return;
    G.mode = 'over';
    const score = getScore();
    G.lastScore = score;
    G.newRecord = score > G.best;
    if (score > G.best) {
      G.best = score;
      try { localStorage.setItem('turboRunnerBest', String(G.best)); } catch (e) { /* ignore */ }
    }
    G.lastEntryIdx = addLeaderboardEntry({
      name: playerName || DEFAULT_NAME,
      score: score,
      distance: Math.round(G.distance)
    });
    updateHud();
    hud.classList.add('hidden');
    pauseBtn.hidden = true;
    showGameOverScreen(score);
    submitScoreToCloud(score, Math.round(G.distance), G.coins);
  }

  function toggleMute() {
    G.muted = !G.muted;
    try { localStorage.setItem('turboRunnerMuted', G.muted ? '1' : '0'); } catch (e) { /* ignore */ }
    updateMuteButtons();
    if (!G.muted) {
      ensureAudio();
      sfx.click();
    }
  }

  function updateMuteButtons() {
    muteBtn.textContent = G.muted ? '🔇' : '🔊';
    muteBtn.title = G.muted ? 'Включить звук' : 'Выключить звук';
  }

  /* ---------- input ---------- */
  function focusGameField() {
    try { canvas.focus({ preventScroll: true }); }
    catch (e) { try { canvas.focus(); } catch (e2) { /* ignore */ } }
  }

  function handleSwipe(dx, dy) {
    if (G.mode === 'paused') { resumeGame(); return; }
    if (G.mode !== 'playing') return;
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (Math.max(ax, ay) < 26) { tryJump(); return; }
    if (ax > ay) changeLane(dx > 0 ? 1 : -1);
    else if (dy < 0) tryJump();
    else trySlide();
  }

  function setupInput() {
    const keyMap = {
      ArrowLeft: 'left', KeyA: 'left',
      ArrowRight: 'right', KeyD: 'right',
      ArrowUp: 'jump', KeyW: 'jump', Space: 'jump',
      ArrowDown: 'slide', KeyS: 'slide'
    };
    // запасная карта по e.key: для раскладок и устройств, где e.code пустой/нестандартный
    const keyFallback = {
      ArrowLeft: 'left', Left: 'left', a: 'left', A: 'left', ф: 'left', Ф: 'left',
      ArrowRight: 'right', Right: 'right', d: 'right', D: 'right', в: 'right', В: 'right',
      ArrowUp: 'jump', Up: 'jump', w: 'jump', W: 'jump', ц: 'jump', Ц: 'jump',
      ArrowDown: 'slide', Down: 'slide', s: 'slide', S: 'slide', ы: 'slide', Ы: 'slide',
      ' ': 'jump', Spacebar: 'jump', Space: 'jump'
    };
    const resolveAction = (e) => keyMap[e.code] || keyFallback[e.key] || null;

    window.addEventListener('keydown', function (e) {
      const target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        // не перехватываем ввод имени в поле таблицы лидеров
        if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Escape' || e.key === 'Escape' || e.key === 'Esc') {
          e.preventDefault();
          focusGameField();
        }
        return;
      }
      const isEscape = e.code === 'Escape' || e.key === 'Escape' || e.key === 'Esc';
      const isPauseKey = e.code === 'KeyP' || e.key === 'p' || e.key === 'P' || e.key === 'з' || e.key === 'З';
      if (isEscape || isPauseKey) {
        e.preventDefault();
        if (G.mode === 'leaders') {
          if (isEscape) closeLeaderboard();
          return;
        }
        togglePause();
        return;
      }
      if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Enter') {
        if (G.mode === 'menu' || G.mode === 'over') {
          e.preventDefault();
          startGame();
        }
        return;
      }
      const action = resolveAction(e);
      if (!action) return;
      e.preventDefault();
      if (e.repeat) return;

      ensureAudio();

      if (G.mode === 'menu' || G.mode === 'over') {
        if (action === 'jump') startGame();
        return;
      }
      if (G.mode === 'leaders') return;
      if (G.mode === 'paused') {
        // любая клавиша управления возвращает в игру
        resumeGame();
        return;
      }
      if (G.mode !== 'playing') return;

      if (action === 'left') changeLane(-1);
      else if (action === 'right') changeLane(1);
      else if (action === 'jump') tryJump();
      else if (action === 'slide') trySlide();
    });

    // свайпы/тапы пальцем и перетаскивания мышью — через Pointer Events
    let pointerStart = null;
    canvas.addEventListener('pointerdown', function (e) {
      focusGameField();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      pointerStart = { id: e.pointerId, x: e.clientX, y: e.clientY };
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });

    canvas.addEventListener('pointerup', function (e) {
      if (!pointerStart || e.pointerId !== pointerStart.id) return;
      const dx = e.clientX - pointerStart.x;
      const dy = e.clientY - pointerStart.y;
      pointerStart = null;
      handleSwipe(dx, dy);
    });

    canvas.addEventListener('pointercancel', function (e) {
      if (pointerStart && e.pointerId === pointerStart.id) pointerStart = null;
    });

    window.addEventListener('resize', function () {
      renderer.setSize(window.innerWidth, window.innerHeight);
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden && G.mode === 'playing') pauseGame();
    });

    window.addEventListener('blur', function () {
      if (G.mode === 'playing') pauseGame();
    });

    overlay.addEventListener('input', function (e) {
      const input = e.target;
      if (!input || input.id !== 'leaderNameInput') return;
      const name = normalizeName(input.value) || DEFAULT_NAME;
      hasCustomName = true;
      playerName = name;
      const entry = leaderboard[G.lastEntryIdx];
      if (entry) {
        entry.name = name;
        saveLeaderboard();
      }
      savePlayerName();
      // сразу обновляем имя в облачной таблице, не дожидаясь сервера
      for (let i = 0; i < cloud.board.length; i++) {
        if (cloud.board[i].isMe) cloud.board[i].name = name;
      }
      if (G.mode === 'over') renderGameOverLeaderboard();
      // и отправляем новое имя на сервер (с задержкой, чтобы не дёргать его на каждую букву)
      if (cloud.base !== null && tgContext.id && G.lastScore > 0) {
        if (cloud.run.state === 'sending') {
          nameDirty = true;
        } else {
          scheduleNameSync({
            score: G.lastScore,
            distance: Math.round(G.distance),
            coins: G.coins,
            runId: cloud.run.id
          });
        }
      }
    });

    document.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      ensureAudio();
      if (action === 'start' || action === 'restart') startGame();
      else if (action === 'menu') goMenu();
      else if (action === 'resume') resumeGame();
      else if (action === 'pause') togglePause();
      else if (action === 'mute') toggleMute();
      else if (action === 'leaders') openLeaderboard();
      else if (action === 'leadersBack') closeLeaderboard();
      // возвращаем фокус на игровое поле, чтобы клавиши не «застревали» на кнопках
      focusGameField();
    });
  }

  /* ---------- boot ---------- */
  if (window.THREE) {
    init();
  } else {
    const fallback = document.createElement('script');
    fallback.src = 'https://unpkg.com/three@0.149.0/build/three.min.js';
    fallback.onload = init;
    fallback.onerror = function () {
      showFatal('Не удалось загрузить Three.js. Проверьте папку vendor или подключение к интернету.');
    };
    document.head.appendChild(fallback);
  }
})();
