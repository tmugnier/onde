'use strict';

// Cohérence cardiaque : 6 respirations par minute, guidées par une vague.
// Deux rythmes (5 s / 5 s ou 4 s / 6 s), trois durées et le suivi de la méthode 365.
const RYTHMES = {
  equilibre: { inhale: 5, exhale: 5 },
  apaisant: { inhale: 4, exhale: 6 },
};
const DUREES = [180, 300, 600];
const DEFAUTS = { duree: 300, rythme: 'equilibre' };
const COUNTDOWN = 3;        // secondes d'installation avant le premier cycle
const RESET_CONFIRM_MS = 3000;
// ?duree=20 dans l'URL raccourcit les séances normales (en secondes), pratique pour tester.
const URL_DUREE = Number(new URLSearchParams(location.search).get('duree')) || 0;

const HINTS = [
  'Respirez sans forcer, le souffle reste léger.',
  'Ça va passer. Suivez la vague.',
  'Si vous avez la tête qui tourne, respirez normalement.',
];

// Paramètres de la séance, fixés au démarrage (ou en aperçu sur l'accueil).
let INHALE = 5;
let EXHALE = 5;
let CYCLE = 10;
let SESSION = 300;
let hintOffset = 0;

const app = document.getElementById('app');
const canvas = document.getElementById('wave');
const ctx = canvas.getContext('2d');
const topEl = document.getElementById('top');
const controlsEl = document.getElementById('controls');
const phaseEl = document.getElementById('phase');
const hintEl = document.getElementById('hint');
const timerBtn = document.getElementById('timer');
const timerText = document.getElementById('timerText');
const progressEl = document.getElementById('progress');
const progressFill = document.getElementById('progressFill');
const toggleBtn = document.getElementById('toggle');
const resetBtn = document.getElementById('reset');
const soundBtn = document.getElementById('sound');
const suiviBtn = document.getElementById('suivi');
const suiviDots = document.getElementById('suiviDots');
const suiviCompte = document.getElementById('suiviCompte');
const suiviDialog = document.getElementById('suiviDialog');
const jourSeances = document.getElementById('jourSeances');
const semaineEl = document.getElementById('semaine');
const annonceEl = document.getElementById('annonce');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let state = 'idle'; // idle | countdown | running | paused | done
let elapsed = 0;    // secondes de séance écoulées
let countLeft = 0;  // secondes restantes du décompte de départ
let pausedInCountdown = false;
let prevInhaling = null; // phase de l'image précédente, pour détecter les changements
let lastTs = null;
let amp = 1;        // amplitude de la vague (plate pendant le décompte et à la fin)
let width = 0;
let height = 0;
let wakeLock = null;
let resetArmed = false;
let resetTimer = 0;
let lastPct = -1;
// Bande verticale libre entre le texte du haut et les commandes du bas.
const band = { base: 0, A: 0 };
const bandTarget = { base: 0, A: 0 };

// --- Mémorisation (localStorage peut être indisponible : on retombe sur les valeurs par défaut).

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Navigation privée, stockage plein… : le réglage vaut pour cette visite seulement.
  }
}

function loadReglages() {
  const r = load('cc-reglages', null) || {};
  return {
    duree: DUREES.includes(r.duree) ? r.duree : DEFAUTS.duree,
    rythme: Object.prototype.hasOwnProperty.call(RYTHMES, r.rythme) ? r.rythme : DEFAUTS.rythme,
  };
}

const reglages = loadReglages();
let soundOn = load('cc-son', false) === true;
let timerHidden = load('cc-minuteur-masque', false) === true;

function setSessionParams(rythme, duree) {
  INHALE = RYTHMES[rythme].inhale;
  EXHALE = RYTHMES[rythme].exhale;
  CYCLE = INHALE + EXHALE;
  SESSION = duree;
}

// Sur l'accueil, la vague et le minuteur montrent les réglages choisis.
function previewReglages() {
  setSessionParams(reglages.rythme, URL_DUREE || reglages.duree);
}

// --- Respiration

// Niveau de respiration entre -1 (poumons vides) et +1 (poumons pleins).
// Montée douce pendant l'inspiration, descente douce pendant l'expiration.
function breath(t) {
  const c = ((t % CYCLE) + CYCLE) % CYCLE;
  if (c < INHALE) return -Math.cos(Math.PI * c / INHALE);
  return Math.cos(Math.PI * (c - INHALE) / EXHALE);
}

function isInhaling(t) {
  return ((t % CYCLE) + CYCLE) % CYCLE < INHALE;
}

// --- Son et vibration (synthétisés, aucun fichier audio)

let audio = null;

function ensureAudio() {
  if (!soundOn) return;
  try {
    if (!audio) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audio = new AC();
    }
    if (audio.state === 'suspended') audio.resume();
  } catch {
    audio = null;
  }
}

// Son doux de type bol : attaque courte, longue extinction.
function bell(freq, delay = 0, peak = 0.15) {
  if (!soundOn || !audio || audio.state !== 'running') return;
  const t0 = audio.currentTime + delay;
  const gain = audio.createGain();
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(peak, t0 + 0.05);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.55);
  gain.connect(audio.destination);

  const osc = audio.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = freq;
  osc.connect(gain);

  // Harmonique très discrète pour un timbre un peu plus rond.
  const overtone = audio.createOscillator();
  const overGain = audio.createGain();
  overtone.type = 'sine';
  overtone.frequency.value = freq * 2;
  overGain.gain.value = 0.12;
  overtone.connect(overGain).connect(gain);

  osc.start(t0);
  overtone.start(t0);
  osc.stop(t0 + 1.6);
  overtone.stop(t0 + 1.6);
}

function buzz(pattern) {
  if (!soundOn || typeof navigator.vibrate !== 'function') return;
  // Le navigateur refuse la vibration tant que la page n'a reçu aucun geste.
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  try { navigator.vibrate(pattern); } catch { /* non pris en charge */ }
}

function cue(inhaling) {
  if (inhaling) { bell(396); buzz(40); }
  else { bell(264); buzz([25, 60, 25]); }
}

function renderSound() {
  const label = `Son et vibration : ${soundOn ? 'activé' : 'désactivé'}`;
  soundBtn.setAttribute('aria-pressed', String(soundOn));
  soundBtn.setAttribute('aria-label', label);
  soundBtn.title = label;
}

// --- Dessin

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  width = canvas.clientWidth;
  height = canvas.clientHeight;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  measureBand();
}

// Place la vague dans l'espace laissé libre entre le haut et les commandes.
function measureBand() {
  if (!height) return;
  const origin = canvas.getBoundingClientRect().top;
  const top = topEl.getBoundingClientRect().bottom - origin;
  const bottom = controlsEl.getBoundingClientRect().top - origin;
  const free = Math.max(0, bottom - top);
  bandTarget.A = Math.max(24, Math.min(170, height * 0.2, free / 2 - 36));
  bandTarget.base = free > 0 ? (top + bottom) / 2 : height * 0.55;
  if (!band.base) Object.assign(band, bandTarget);
}

function draw(clock) {
  const cx = width / 2;
  const baseY = band.base;
  const A = band.A * amp;
  // Environ un cycle et demi visible sur la largeur : on voit arriver la prochaine montée.
  const pxPerSec = width / 15;
  const step = 4;

  // La vague défile vers la gauche : à droite du centre, c'est le « futur ».
  const yAt = (x, ripple) => baseY - A * breath(elapsed + (x - cx) / pxPerSec) + ripple;

  ctx.clearRect(0, 0, width, height);

  // Vagues secondaires translucides, pour la profondeur.
  if (!reducedMotion.matches) {
    for (let k = 2; k >= 1; k--) {
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= width + step; x += step) {
        const ripple = 10 * k * Math.sin(x / (70 + 30 * k) + clock * 0.5 * k + k) + 14 * k;
        ctx.lineTo(x, yAt(x, ripple));
      }
      ctx.lineTo(width, height);
      ctx.closePath();
      ctx.fillStyle = `rgba(95, 212, 208, ${0.07 + 0.03 * (2 - k)})`;
      ctx.fill();
    }
  }

  // Vague principale : remplissage dégradé puis trait.
  const line = new Path2D();
  for (let x = 0; x <= width + step; x += step) {
    const y = yAt(x, 0);
    if (x === 0) line.moveTo(x, y); else line.lineTo(x, y);
  }
  const body = new Path2D(line);
  body.lineTo(width + step, height);
  body.lineTo(0, height);
  body.closePath();
  const grad = ctx.createLinearGradient(0, baseY - A, 0, height);
  grad.addColorStop(0, 'rgba(95, 212, 208, 0.40)');
  grad.addColorStop(1, 'rgba(16, 50, 74, 0.05)');
  ctx.fillStyle = grad;
  ctx.fill(body);

  ctx.lineWidth = 3;
  ctx.strokeStyle = '#5fd4d0';
  ctx.lineJoin = 'round';
  ctx.stroke(line);

  // Repère vertical au centre.
  const guideTop = baseY - band.A - 24;
  const guideBottom = baseY + band.A + 24;
  ctx.save();
  ctx.setLineDash([4, 8]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(232, 244, 248, 0.25)';
  ctx.beginPath();
  ctx.moveTo(cx, guideTop);
  ctx.lineTo(cx, guideBottom);
  ctx.stroke();
  ctx.restore();

  // Point lumineux qui suit la respiration.
  const dotY = yAt(cx, 0);
  ctx.save();
  ctx.shadowColor = 'rgba(255, 255, 255, 0.9)';
  ctx.shadowBlur = 24;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(cx, dotY, 10, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// --- Interface

function setPhase(text) {
  if (phaseEl.textContent === text) return;
  phaseEl.textContent = text;
  phaseEl.classList.toggle('long', text.length > 22);
  phaseEl.classList.remove('fade');
  void phaseEl.offsetWidth; // relance l'animation de fondu
  phaseEl.classList.add('fade');
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

// Annonce pour les lecteurs d'écran, réservée aux moments clés (départ, pause, reprise, fin) :
// les phases « Inspirez / Expirez » et le décompte ne sont pas lus, pour ne pas gêner la respiration.
function announce(text) {
  annonceEl.textContent = '';
  setTimeout(() => { annonceEl.textContent = text; }, 50);
}

// Le focus est perdu quand l'élément actif vient d'être masqué (ou n'existe plus à l'écran).
function focusLost() {
  const a = document.activeElement;
  return !a || a === document.body || a.getClientRects().length === 0;
}

function moveFocus(el) {
  if (el && el.getClientRects().length) el.focus({ preventScroll: true });
}

function formatTime(sec) {
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function phaseText() {
  switch (state) {
    case 'countdown': {
      const n = Math.max(1, Math.ceil(countLeft));
      return n === COUNTDOWN ? `On commence… ${n}` : String(n);
    }
    case 'running': return isInhaling(elapsed) ? 'Inspirez doucement' : "Laissez l'air sortir";
    case 'paused': return 'Pause, prenez votre temps';
    case 'done': return 'Séance terminée';
    default: return 'Quand vous voulez';
  }
}

function updateUi() {
  setPhase(phaseText());
  setText(timerText, formatTime(SESSION - elapsed));
  if (state === 'countdown' || state === 'running' || state === 'paused') {
    setText(hintEl, HINTS[(Math.floor(elapsed / 60) + hintOffset) % HINTS.length]);
  }
  const ratio = SESSION > 0 ? Math.min(1, elapsed / SESSION) : 0;
  progressFill.style.transform = `scaleX(${ratio})`;
  const pct = Math.round(ratio * 100);
  if (pct !== lastPct) {
    lastPct = pct;
    progressEl.setAttribute('aria-valuenow', String(pct));
  }
}

function renderTimer() {
  timerBtn.classList.toggle('is-hidden', timerHidden);
  const label = timerHidden ? 'Afficher le temps restant' : 'Temps restant, appuyer pour masquer';
  timerBtn.setAttribute('aria-label', label);
  timerBtn.title = label;
}

function renderReglages() {
  for (const group of document.querySelectorAll('[data-reglage]')) {
    const key = group.dataset.reglage;
    for (const btn of group.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.value === String(reglages[key])));
    }
  }
}

// Affiche les éléments propres à chaque écran (attribut data-show).
function updateView() {
  app.dataset.state = state;
  for (const el of document.querySelectorAll('[data-show]')) {
    el.hidden = !el.dataset.show.split(' ').includes(state);
  }
  toggleBtn.textContent = state === 'idle' || state === 'done' ? 'Démarrer' : state === 'paused' ? 'Reprendre' : 'Pause';
}

// --- Boucle

function frame(ts) {
  // Plafond à 0,1 s : si les images ont été suspendues (onglet masqué, écran en veille),
  // la séance reprend là où elle s'était arrêtée au lieu de sauter d'un coup.
  const dt = lastTs === null ? 0 : Math.min(0.1, Math.max(0, (ts - lastTs) / 1000));
  lastTs = ts;

  if (state === 'countdown') {
    countLeft -= dt;
    if (countLeft <= 0) {
      state = 'running';
      elapsed = Math.min(-countLeft, 0.5); // reste d'image, horloge exacte
      prevInhaling = null;
      updateView();
    }
  } else if (state === 'running') {
    elapsed += dt;
    if (elapsed >= SESSION) {
      elapsed = SESSION;
      finish();
    }
  }

  // Repères sonores : déclenchés au changement de phase, jamais en pause ni après la fin.
  if (state === 'running') {
    const inhaling = isInhaling(elapsed);
    if (inhaling !== prevInhaling) {
      prevInhaling = inhaling;
      cue(inhaling);
    }
  }

  const flat = state === 'done' || state === 'countdown' || (state === 'paused' && pausedInCountdown);
  amp += ((flat ? 0 : 1) - amp) * Math.min(1, dt * (state === 'countdown' ? 3 : 1.5));
  const k = Math.min(1, dt * 3);
  band.base += (bandTarget.base - band.base) * k;
  band.A += (bandTarget.A - band.A) * k;

  updateUi();
  draw(ts / 1000);
  requestAnimationFrame(frame);
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch {
    // Refusé (batterie faible, onglet masqué…) : pas grave.
  }
}

function releaseWakeLock() {
  if (wakeLock) wakeLock.release();
  wakeLock = null;
}

// --- Séance

function startSession(rythme, duree, court) {
  setSessionParams(rythme, duree);
  hintOffset = court ? 1 : 0;
  elapsed = 0;
  countLeft = COUNTDOWN;
  pausedInCountdown = false;
  prevInhaling = null;
  lastPct = -1;
  state = 'countdown';
  disarmReset();
  ensureAudio();
  requestWakeLock();
  updateView();
  announce(court ? 'Séance de 2 minutes. Suivez la vague.' : 'Séance commencée. Suivez la vague.');
  if (focusLost()) moveFocus(toggleBtn);
}

function startNormal() {
  startSession(reglages.rythme, URL_DUREE || reglages.duree, false);
}

function pause() {
  pausedInCountdown = state === 'countdown';
  state = 'paused';
  releaseWakeLock();
  updateView();
  announce('En pause.');
}

function resume() {
  ensureAudio();
  if (pausedInCountdown) {
    countLeft = COUNTDOWN; // le décompte repart de 3
    state = 'countdown';
  } else {
    state = 'running';
  }
  pausedInCountdown = false;
  requestWakeLock();
  updateView();
  announce('Reprise.');
}

function finish() {
  state = 'done';
  disarmReset();
  releaseWakeLock();
  // Deux notes descendantes, très douces.
  bell(396, 0, 0.1);
  bell(264, 0.7, 0.1);
  enregistrerSeance(SESSION);
  updateView();
  announce('Séance terminée.');
  if (focusLost()) moveFocus(toggleBtn);
}

function reset() {
  state = 'idle';
  elapsed = 0;
  pausedInCountdown = false;
  lastPct = -1;
  disarmReset();
  releaseWakeLock();
  previewReglages();
  updateView();
  if (focusLost() || document.activeElement === phaseEl) moveFocus(toggleBtn);
}

function primaryAction() {
  if (state === 'idle' || state === 'done') startNormal();
  else if (state === 'countdown' || state === 'running') pause();
  else if (state === 'paused') resume();
}

function disarmReset() {
  clearTimeout(resetTimer);
  resetArmed = false;
  resetBtn.textContent = 'Recommencer';
}

// --- Suivi de la méthode 365 (3 séances par jour), sans série à tenir ni culpabilisation.

const OBJECTIF = 3;
const JOURS_GARDES = 60;
const JOURS_COURTS = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];
const JOURS_LONGS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

// Journal : { 'AAAA-MM-JJ': [{ h: '08:12', min: 5 }, …] }, en heure locale.
let journal = load('cc-journal', null) || {};

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function seancesDu(d) {
  const list = journal[dayKey(d)];
  return Array.isArray(list) ? list : [];
}

function enregistrerSeance(dureeSec) {
  const now = new Date();
  const key = dayKey(now);
  const h = `${String(now.getHours()).padStart(2, '0')}h${String(now.getMinutes()).padStart(2, '0')}`;
  journal[key] = [...seancesDu(now), { h, min: Math.max(1, Math.round(dureeSec / 60)) }];
  // On ne garde que les derniers jours.
  const limite = new Date(now);
  limite.setDate(limite.getDate() - JOURS_GARDES);
  const cle = dayKey(limite);
  for (const k of Object.keys(journal)) if (k < cle) delete journal[k];
  save('cc-journal', journal);
  renderSuivi();
}

function dotsHtml(n) {
  let html = '';
  for (let i = 0; i < OBJECTIF; i++) html += `<span class="dot${i < n ? ' on' : ''}"></span>`;
  if (n > OBJECTIF) html += `<span class="dot-plus">+${n - OBJECTIF}</span>`;
  return html;
}

function renderSuivi() {
  const today = new Date();
  const n = seancesDu(today).length;
  suiviDots.innerHTML = dotsHtml(n);
  suiviCompte.textContent = `${Math.min(n, OBJECTIF)}/${OBJECTIF} aujourd'hui`;
  suiviBtn.setAttribute('aria-label', `Méthode 365 : ${n} séance${n > 1 ? 's' : ''} aujourd'hui sur ${OBJECTIF}. Voir le suivi`);

  // Détail du jour : les 3 créneaux, avec l'heure des séances faites.
  const list = seancesDu(today);
  let jour = '';
  for (let i = 0; i < Math.max(OBJECTIF, list.length); i++) {
    const s = list[i];
    jour += s
      ? `<li class="fait"><span class="dot on"></span>Séance ${i + 1} · ${s.h} · ${s.min} min</li>`
      : `<li><span class="dot"></span>Séance ${i + 1}</li>`;
  }
  jourSeances.innerHTML = jour;

  // Les 7 derniers jours, aujourd'hui à droite.
  let semaine = '';
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const c = seancesDu(d).length;
    const nom = i === 0 ? "aujourd'hui" : JOURS_LONGS[d.getDay()];
    semaine += `<div class="jour-col${i === 0 ? ' today' : ''}" role="listitem" aria-label="${nom} : ${c} séance${c > 1 ? 's' : ''}">
      <span class="mini-dots" aria-hidden="true">${dotsHtml(c)}</span>
      <span class="jour-nom" aria-hidden="true">${i === 0 ? 'Auj.' : JOURS_COURTS[d.getDay()]}</span>
    </div>`;
  }
  semaineEl.innerHTML = semaine;
}

function openSuivi() {
  renderSuivi();
  if (typeof suiviDialog.showModal === 'function') {
    if (!suiviDialog.open) suiviDialog.showModal();
  } else {
    suiviDialog.setAttribute('open', '');
  }
}

function closeSuivi() {
  if (typeof suiviDialog.close === 'function') suiviDialog.close();
  else suiviDialog.removeAttribute('open');
}

// --- Événements

toggleBtn.addEventListener('click', primaryAction);

resetBtn.addEventListener('click', () => {
  if (!resetArmed && SESSION - elapsed > 10) {
    resetArmed = true;
    resetBtn.textContent = 'Appuyer à nouveau pour recommencer';
    resetTimer = setTimeout(disarmReset, RESET_CONFIRM_MS);
    return;
  }
  reset();
});

soundBtn.addEventListener('click', () => {
  soundOn = !soundOn;
  save('cc-son', soundOn);
  renderSound();
  ensureAudio();
});

timerBtn.addEventListener('click', () => {
  timerHidden = !timerHidden;
  save('cc-minuteur-masque', timerHidden);
  renderTimer();
});

for (const group of document.querySelectorAll('[data-reglage]')) {
  group.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const key = group.dataset.reglage;
    reglages[key] = key === 'duree' ? Number(btn.dataset.value) : btn.dataset.value;
    save('cc-reglages', reglages);
    renderReglages();
    if (state === 'idle') previewReglages();
  });
}

suiviBtn.addEventListener('click', openSuivi);
document.getElementById('suiviClose').addEventListener('click', closeSuivi);
document.getElementById('suivi365').addEventListener('click', () => {
  closeSuivi();
  // La séance de la méthode : 5 minutes, au rythme choisi.
  startSession(reglages.rythme, URL_DUREE || 300, false);
});
suiviDialog.addEventListener('close', () => {
  if (state === 'idle' || state === 'done') suiviBtn.focus();
});

document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && e.target === document.body && !suiviDialog.open) {
    e.preventDefault();
    primaryAction();
  }
});

// Onglet masqué ou écran verrouillé : la vague ne peut plus guider, on met en pause.
// Au retour, l'écran « Pause » propose de reprendre tranquillement.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && (state === 'running' || state === 'countdown')) {
    pause();
  }
  // Retour sur l'app (éventuellement le lendemain) : le compteur du jour est remis à jour.
  if (document.visibilityState === 'visible') renderSuivi();
});

// Pas de zoom : Safari sur iPhone ignore user-scalable=no, on bloque donc le pincement
// et le double appui à la main.
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
}
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1) e.preventDefault();
}, { passive: false });
let lastTouchEnd = 0;
document.addEventListener('touchend', (e) => {
  const now = e.timeStamp;
  if (now - lastTouchEnd < 300 && !e.target.closest('button, a')) e.preventDefault();
  lastTouchEnd = now;
}, { passive: false });
// Pas de zoom au clavier ni à la molette sur ordinateur (Ctrl + / Ctrl molette).
document.addEventListener('wheel', (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && ['+', '-', '=', '0'].includes(e.key)) e.preventDefault();
});

window.addEventListener('resize', resize);
if ('ResizeObserver' in window) {
  const ro = new ResizeObserver(measureBand);
  ro.observe(topEl);
  ro.observe(controlsEl);
}

previewReglages();
renderReglages();
renderSound();
renderTimer();
renderSuivi();
updateView();
resize();
updateUi();
requestAnimationFrame(frame);

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
