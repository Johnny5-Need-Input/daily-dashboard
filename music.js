/*
 * Background music: a shuffled playlist of real, public-domain classical
 * recordings, with gentle fades between pieces.
 *
 * Licensing:
 *  - Chopin nocturnes: Musopen "Complete Chopin Collection", CC0 (no rights reserved)
 *    https://archive.org/details/musopen-chopin
 *  - Bach, Goldberg Variations: Kimiko Ishizaka, "The Open Goldberg Variations", CC0
 *    https://archive.org/details/The_Open_Goldberg_Variations-11823
 *  - Beethoven "Moonlight" and Satie Gymnopedie No. 1: Musopen recordings released
 *    into the public domain, streamed from Wikimedia Commons.
 */
(() => {
  "use strict";

  const COMMONS = "https://upload.wikimedia.org/wikipedia/commons";
  // hashPath = the "x/xy" folder Commons derives from md5(file name), precomputed
  const commonsSources = (hashPath, file) => [
    `${COMMONS}/transcoded/${hashPath}/${encodeURIComponent(file)}/${encodeURIComponent(file)}.mp3`,
    `${COMMONS}/${hashPath}/${encodeURIComponent(file)}`,
  ];

  const TRACKS = [
    { title: "Aria", work: "Goldberg Variations", composer: "J. S. Bach", artist: "Kimiko Ishizaka", src: ["assets/music/goldberg-aria.mp3"] },
    { title: "Variation 13", work: "Goldberg Variations", composer: "J. S. Bach", artist: "Kimiko Ishizaka", src: ["assets/music/goldberg-var13.mp3"] },
    { title: "Variation 25", work: "Goldberg Variations", composer: "J. S. Bach", artist: "Kimiko Ishizaka", src: ["assets/music/goldberg-var25.mp3"] },
    { title: "Aria da capo", work: "Goldberg Variations", composer: "J. S. Bach", artist: "Kimiko Ishizaka", src: ["assets/music/goldberg-aria-da-capo.mp3"] },
    { title: "Nocturne in E-flat major, Op. 9 No. 2", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-op9-no2.mp3"] },
    { title: "Nocturne in B-flat minor, Op. 9 No. 1", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-op9-no1.mp3"] },
    { title: "Nocturne in D-flat major, Op. 27 No. 2", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-op27-no2.mp3"] },
    { title: "Nocturne in E-flat major, Op. 55 No. 2", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-op55-no2.mp3"] },
    { title: "Nocturne in E major, Op. 62 No. 2", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-op62-no2.mp3"] },
    { title: "Nocturne in E minor, Op. 72 No. 1", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-op72-no1.mp3"] },
    { title: "Nocturne in C-sharp minor (Lento con gran espressione)", composer: "Chopin", artist: "Musopen", src: ["assets/music/chopin-nocturne-c-sharp-minor.mp3"] },
    { title: "\"Moonlight\" Sonata, I. Adagio sostenuto", composer: "Beethoven", artist: "Paul Pitman / Musopen",
      src: commonsSources("4/48", "Ludwig_van_Beethoven_-_sonata_no._14_in_c_sharp_minor_'moonlight',_op._27_no._2_-_i._adagio_sostenuto.ogg") },
    { title: "Gymnopédie No. 1", composer: "Satie", artist: "Musopen",
      src: commonsSources("9/90", "Erik_Satie_-_gymnopedies_-_la_1_ere._lent_et_douloureux.ogg") },
  ];

  const FADE = 3.5;          // seconds of fade in/out between pieces
  let audio = null, order = [], pos = 0, srcIdx = 0, playing = false;
  let volume = 0.4, fadeTimer = null, saveTimer = null, onChange = () => {};
  const store = {
    get(k, d) { try { const v = localStorage.getItem("dd." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("dd." + k, JSON.stringify(v)); } catch { /* ignore */ } },
  };

  function shuffle() {
    const a = TRACKS.map((_, i) => i);
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    // don't start a new round with the piece that just ended
    if (order.length && a[0] === order[order.length - 1]) a.push(a.shift());
    return a;
  }
  const label = (t) => `${t.composer} · ${t.title}${t.work ? ` (${t.work})` : ""}`;

  function fadeTo(target, seconds, done) {
    clearInterval(fadeTimer);
    const start = audio.volume, steps = Math.max(1, Math.round(seconds * 20));
    let n = 0;
    fadeTimer = setInterval(() => {
      n++;
      audio.volume = Math.max(0, Math.min(1, start + (target - start) * (n / steps)));
      if (n >= steps) { clearInterval(fadeTimer); done && done(); }
    }, 50);
  }

  function load(resumeAt = 0) {
    const t = TRACKS[order[pos]];
    audio.src = t.src[srcIdx];
    audio.currentTime = 0;
    audio.volume = 0;
    const go = () => {
      if (resumeAt && isFinite(audio.duration) && resumeAt < audio.duration - 10) audio.currentTime = resumeAt;
      audio.play().then(() => { fadeTo(volume, FADE); onChange(label(t)); }).catch(() => next());
    };
    audio.addEventListener("loadedmetadata", go, { once: true });
    audio.load();
  }
  function next() {
    srcIdx = 0;
    pos++;
    if (pos >= order.length) { order = shuffle(); pos = 0; }
    if (playing) load();
  }

  function ensureAudio() {
    if (audio) return;
    audio = new Audio();
    audio.preload = "auto";
    audio.addEventListener("error", () => {
      // try this track's backup source, otherwise move on
      const t = TRACKS[order[pos]];
      if (srcIdx + 1 < t.src.length) { srcIdx++; if (playing) load(); }
      else if (playing) next();
    });
    audio.addEventListener("timeupdate", () => {
      if (!playing || !isFinite(audio.duration)) return;
      if (audio.duration - audio.currentTime < FADE && !audio._fading) { audio._fading = true; fadeTo(0, FADE); }
    });
    audio.addEventListener("playing", () => { audio._fading = false; });
    audio.addEventListener("ended", () => { audio._fading = false; next(); });
  }

  function start() {
    ensureAudio();
    playing = true;
    const saved = store.get("musicPos", null);
    if (saved && Array.isArray(saved.order) && saved.order.length === TRACKS.length) {
      order = saved.order; pos = saved.pos % order.length; srcIdx = 0; load(saved.time || 0);
    } else { order = shuffle(); pos = 0; srcIdx = 0; load(); }
    clearInterval(saveTimer);
    saveTimer = setInterval(() => { if (playing) store.set("musicPos", { order, pos, time: audio.currentTime }); }, 5000);
  }
  function stop() {
    if (!audio) return;
    playing = false;
    store.set("musicPos", { order, pos, time: audio.currentTime });
    clearInterval(saveTimer);
    fadeTo(0, 1.2, () => audio.pause());
    onChange("");
  }
  function skip() {
    if (!playing) return;
    fadeTo(0, 1.2, () => { audio.pause(); next(); });
  }
  function setVolume(v) {
    volume = Math.max(0, Math.min(1, v));
    if (audio && playing && !audio._fading) { clearInterval(fadeTimer); audio.volume = volume; }
  }

  window.DDMusic = {
    start, stop, skip, setVolume,
    isPlaying: () => playing,
    onChange: (fn) => { onChange = fn; },
    tracks: TRACKS,
  };
})();
