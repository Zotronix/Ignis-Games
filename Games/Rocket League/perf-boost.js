/*
 * perf-boost.js - automatic performance tuning for the Rocket League web port.
 *
 * Load it after the port's own scripts (index.html already has the tag at the end of <body>):
 *     <script src="./perf-boost.js"></script>
 *
 * It runs on the start screen, before Play is pressed, and only uses what the port already exposes:
 *
 *   1. Render resolution - the port's own ?res=WxH mechanism: a smaller canvas plus matching -ResX/-ResY.
 *   2. Frame-rate cap - wraps requestAnimationFrame. High-refresh screens (120/144 Hz) otherwise make the game do
 *      2 to 3 times the work for no visible gain. Caps on a whole number of display frames (60 fps on 120 Hz,
 *      30 fps on 60 Hz) skip display frames; other caps finish the wait with a timer.
 *   3. Quality - a [SystemSettings] block seeded into the player's TASystemSettings.ini (the file the community FPS
 *      configs edit): costly post effects and shadows off, lower LODs, smaller textures, and ScreenPercentage
 *      (renders the 3D scene at a lower internal resolution while the UI stays sharp).
 *
 * Tiers (force one with ?perf=):
 *   high      nothing is changed: the stock look and settings
 *   balanced  canvas <= 1600x900, 60 fps cap, 85% scene scale, post effects off, smaller shadow maps, <= 1024 px textures
 *   low       canvas <= 1280x720, 60 fps cap, 80% scene scale, no shadows, low detail, <= 512 px textures
 *   minimal   max performance: canvas <= 960x540, 30 fps cap, 75% scene scale, lowest LODs, <= 256 px textures,
 *             short draw distance
 *
 * Auto (no ?perf=, the default) adapts to the real frame rate instead of guessing from the hardware:
 *   - It starts on balanced.
 *   - It watches the frames the game really presents (Module.uewPresents, the game's own present counter: the page's
 *     loading animation does not touch it). If they stay under 20 fps on average for 6 seconds of rendering (title
 *     screen, menu or a match; loading pauses and background tabs do not count), the page reloads itself into the
 *     max-performance preset (minimal) and presses Play again for the player. The browser remembers that choice, so
 *     the next visit starts on minimal right away. The WebGL 2 build has no present counter, so auto stays on
 *     balanced there (pick ?perf=low or ?perf=max by hand).
 *   - ?perf=auto forgets the remembered switch and tests balanced again. Only auto adapts: a tier named in the URL
 *     (or given to uewPerf.setTier) is fixed, as is a frame cap from ?maxfps=.
 *
 * Every tuned tier seeds a complete [SystemSettings] block: the stock values with the tier's changes on top. The game
 * saves those values into its own TASystemSettings.ini, so they outlive the visit; a second visit with another tier
 * therefore replaces the whole profile instead of mixing two. After a tuned tier has run in this browser, "high"
 * writes the plain stock block back. That is what makes an A/B test in one browser profile fair: ?perf=low, then
 * ?perf=high restores the stock look. Use ?perf=off (or clear site data) to keep the script away from the saved
 * settings for good.
 *
 * URL options:
 *   ?perf=auto|high|balanced|low|minimal|max|off   choose a tier, or switch the script off (auto = adaptive; max is
 *                                                  another name for minimal, the max-performance preset)
 *   ?maxfps=N                                      frame cap in frames per second (0 = no cap); ?fps is the port's FPS counter
 *   ?perfdebug=1                                   also print the generated ini block and notes
 *   ?res=WxH, ?arg=-ResX=..., ?arg=-ResY=...       the port's own options; the size is then left alone
 *
 * Console: uewPerf.tier, uewPerf.cap, uewPerf.fps (frames presented in the last second, while auto is active), uewPerf.adaptive
 * ("watching" | "max" | "off"), uewPerf.setTier("low" | "balanced" | "minimal" | "max" | "high" | "auto") (setTier changes
 * resolution and quality only before Play is pressed; the frame cap changes at any time).
 * To compare, load the page with ?perf=high (stock quality) and with ?perf=low; the console prints the tier it picked.
 */
(() => {
  "use strict";

  const VERSION = 3;
  if (window.uewPerf && window.uewPerf.version >= VERSION) return;

  /* ------------------------------------------------------------------ options */

  const query = new URLSearchParams(location.search);
  const debug = query.get("perfdebug") === "1";
  const CONFIG_PATH = "Users/Player/Documents/My Games/Rocket League/TAGame/Config/TASystemSettings.ini";

  const ALIASES = { "0": "off", "potato": "minimal", "ultra": "minimal", "max": "minimal", "maxperf": "minimal" };
  const rawPerf = query.get("perf");
  let requested = String(rawPerf ?? "auto").trim().toLowerCase();
  requested = ALIASES[requested] || requested;
  if (!["auto", "off", "high", "balanced", "low", "minimal"].includes(requested)) requested = "auto";
  // ?perf=auto typed out loud: forget a remembered adaptive switch and test balanced again (see the adaptive section)
  const retestRequested = rawPerf !== null && rawPerf.trim().toLowerCase() === "auto";

  // ?maxfps=N caps frames per second (0 = no cap). Not ?fps: the port already shows an FPS counter with that one.
  const maxfpsRaw = query.get("maxfps");
  const maxfps = maxfpsRaw !== null && maxfpsRaw.trim() !== "" && Number.isFinite(Number(maxfpsRaw))
    ? Math.max(0, Math.round(Number(maxfpsRaw))) : null;

  // The port's own ?res= / ?arg=-ResX=... win: the player has already chosen a size.
  const sizeLockedByUser = query.has("res") || query.getAll("arg").some(a => /^-res[xy](=|$)/i.test(a));

  /* ------------------------------------------------------------------ tiers */

  // Post effects and extra passes switched off on every tuned tier. None of them changes how the game plays.
  // DynamicDecals is deliberately not in here: it draws the marker under the ball.
  const EFFECTS_OFF = {
    AmbientOcclusion: false,
    DepthOfField: false,
    Bloom: false,
    bAllowLightShafts: false,
    MotionBlur: false,
    MotionBlurPause: false,
    MotionBlurSkinning: 0,
    LensFlares: false,
    Distortion: false,
    FilteredDistortion: false,
    DropParticleDistortion: true,
    AllowRadialBlur: false,
    AllowSubsurfaceScattering: false,
    AllowImageReflections: false,
    AllowImageReflectionShadowing: false,
    bAllowPostprocessMLAA: false,
  };

  // The "low" profile: Rocket League's Performance render detail plus smaller textures, lower LODs and 8-bit
  // render targets. ScreenPercentage shrinks the 3D scene, not the UI.
  const LOW_PROFILE = {
    ...EFFECTS_OFF,
    ScreenPercentage: 80,
    UpscaleScreenPercentage: true,
    DynamicShadows: false,
    LightEnvironmentShadows: false,
    CompositeDynamicLights: false,
    SHSecondaryLighting: false,
    DirectionalLightmaps: false,
    FogVolumes: false,
    bAllowSeparateTranslucency: false,
    bAllowHighQualityMaterials: false,
    bAllowBetterModulatedShadows: false,
    FloatingPointRenderTargets: false,
    OnlyStreamInTextures: true,
    UnbatchedDecals: false,
    DynamicDecals: true,
    DetailMode: 0,
    ParticleLODBias: 2,
    SkeletalMeshLODBias: 1,
    MaxAnisotropy: 1,
    MaxFilterBlurSampleCount: 4,
  };

  // Texture groups whose MaxLODSize is capped by the tier. UI, RenderTarget and Cinematic textures are left alone.
  const TEXTURE_GROUPS = [
    "Character", "CharacterNormalMap", "CharacterSpecular",
    "Effects", "EffectsNotFiltered", "Skybox", "Lightmap", "Shadowmap", "Bokeh", "ImageBasedReflection",
    "Vehicle", "VehicleNormalMap", "VehicleSpecular", "Weapon", "WeaponNormalMap", "WeaponSpecular",
    "World", "WorldNormalMap", "WorldSpecular", "Terrain_Heightmap", "Terrain_Weightmap",
  ];

  // The game's stock [SystemSettings] values, taken from a TASystemSettings.ini the game wrote itself. Every tuned
  // tier seeds these values with its own changes on top, so a tier switch never leaves values of an earlier tier
  // behind; the high tier writes the plain stock block back after a tuned tier has run here (see the header).
  const STOCK = {
    AmbientOcclusion: true, DepthOfField: true, Bloom: true, bAllowLightShafts: true,
    MotionBlur: true, MotionBlurPause: true, MotionBlurSkinning: 1, LensFlares: true,
    Distortion: true, FilteredDistortion: true, DropParticleDistortion: false, AllowRadialBlur: true,
    AllowSubsurfaceScattering: false, AllowImageReflections: true, AllowImageReflectionShadowing: true,
    bAllowPostprocessMLAA: false,
    ScreenPercentage: 100, UpscaleScreenPercentage: true,
    DynamicShadows: true, LightEnvironmentShadows: true, CompositeDynamicLights: true, SHSecondaryLighting: true,
    DirectionalLightmaps: true, FogVolumes: true, bAllowSeparateTranslucency: false, bAllowHighQualityMaterials: true,
    bAllowBetterModulatedShadows: false, FloatingPointRenderTargets: true, OnlyStreamInTextures: false,
    UnbatchedDecals: true, DynamicDecals: true, DetailMode: 2, ParticleLODBias: 0, SkeletalMeshLODBias: 0,
    MaxAnisotropy: 4, MaxFilterBlurSampleCount: 16, MaxDrawDistanceScale: 1,
    MaxShadowResolution: 1120, MaxWholeSceneDominantShadowResolution: 1344, ShadowTexelsPerPixel: 1.273240,
  };
  const TG_STOCK = "(MinLODSize=1,MaxLODSize=2048,LODBias=0,MinMagFilter=Aniso,MipFilter=Point,MipGenSettings=TMGS_SimpleAverage)";
  const TG_STOCK_SPECIAL = {
    Shadowmap: "(MinLODSize=1,MaxLODSize=2048,LODBias=0,MinMagFilter=Aniso,MipFilter=Point,NumStreamedMips=3,MipGenSettings=TMGS_SimpleAverage)",
    ImageBasedReflection: "(MinLODSize=1,MaxLODSize=2048,LODBias=0,MinMagFilter=Aniso,MipFilter=Point,MipGenSettings=TMGS_Blur5)",
  };
  const TUNED_KEY = "uewPerfTuned";   // set once a tuned tier's values were seeded in this browser

  // pixels: largest canvas (in canvas pixels) the tier allows, fitted to the window's aspect ratio. 0 = port default.
  // fps: frame cap. textures: MaxLODSize for TEXTURE_GROUPS. settings: [SystemSettings] keys for TASystemSettings.ini.
  const TIERS = {
    high: { pixels: 0, fps: 0, textures: 0, settings: null },
    balanced: {
      pixels: 1600 * 900,
      fps: 60,
      textures: 1024,
      settings: {
        ...EFFECTS_OFF,
        ScreenPercentage: 85,
        UpscaleScreenPercentage: true,
        ParticleLODBias: 1,
        MaxAnisotropy: 2,
        MaxFilterBlurSampleCount: 8,
        MaxShadowResolution: 768,
        MaxWholeSceneDominantShadowResolution: 768,
        ShadowTexelsPerPixel: 0.8,
      },
    },
    low: { pixels: 1280 * 720, fps: 60, textures: 512, settings: LOW_PROFILE },
    minimal: {
      pixels: 960 * 540,
      fps: 30,
      textures: 256,
      settings: {
        ...LOW_PROFILE,
        ScreenPercentage: 75,
        ParticleLODBias: 100,
        SkeletalMeshLODBias: 100,
        MaxFilterBlurSampleCount: 2,
        MaxDrawDistanceScale: 0.5,
      },
    },
  };

  /* ------------------------------------------------------------------ state */

  // Auto adapts to the real frame rate (see the header). These are its numbers.
  const ADAPT = {
    start: "balanced",     // where auto starts
    max: "minimal",        // the max-performance preset auto goes to when frames are incredibly low
    lowFps: 20,            // "incredibly low frames": under this many frames per second ...
    window: 6,             // ... on average over this many seconds of real rendering ...
    warmup: 5,             // ... counted after this many seconds of rendering (compile and load hitches are skipped),
    afterGap: 3,           // and after this many seconds whenever rendering stopped for a loading pause
    stepMs: 1000,
  };
  const ADAPT_KEY = "uewPerfAdapt";     // localStorage: tier the adaptive switch chose ("minimal"), remembered per browser
  const RESUME_KEY = "uewPerfResume";   // sessionStorage: the reload was an adaptive switch, press Play again when ready

  const state = {
    tier: "high",          // off | high | balanced | low | minimal
    manual: false,         // true when a tier was named in the URL or given to setTier (auto does not apply then)
    appliedRes: null,      // [w, h] we set, null when the size was left alone
    original: null,        // the port's own canvas size and arguments, to restore on tier changes
    wroteSeed: false,
  };
  let adaptState = "off";        // off | watching | max (auto: balanced start being watched, or the max-performance preset)
  let adaptTimer = 0, resumeDone = false;
  let lastPresents = -1, fpsSample = 0, fpsSamples = [], skipSamples = 0, zeroSteps = 0;

  // The account card is removed and the game script is added when Play is pressed; after that the game's arguments,
  // canvas size and seed files are fixed, and only the frame cap can still change.
  const started = () => !document.getElementById("account") ||
    (typeof document.querySelector === "function" && !!document.querySelector('script[src^="blob:"]')) ||
    !!(window.Module && (window.Module.uewFrameSeqPtr || (window.Module.uewPresents | 0) > 0));

  /* ------------------------------------------------------------------ resolution */

  // Fit the tier's pixel budget to the window's aspect ratio (clamped to 4:3 .. 21:9, so a phone held upright still
  // gets a landscape-shaped frame). Never upscales past the size the port would have picked itself.
  function sizeFor(pixels) {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const winW = Math.max(1, window.innerWidth || 1280), winH = Math.max(1, window.innerHeight || 720);
    const nativeW = Math.max(320, Math.min(3840, Math.round(winW * dpr)) & ~7);
    const nativeH = Math.max(200, Math.min(2160, Math.round(winH * dpr)) & ~7);
    const aspect = Math.min(21 / 9, Math.max(4 / 3, winW / winH));
    let h = Math.sqrt(pixels / aspect), w = h * aspect;
    if (w > nativeW) { w = nativeW; h = w / aspect; }
    if (h > nativeH) { h = nativeH; w = h * aspect; }
    return [Math.max(320, Math.round(w / 2) * 2), Math.max(200, Math.round(h / 2) * 2)];   // even sizes, like the port's own
  }

  function snapshot() {
    const M = window.Module;
    const canvas = M && (M.canvas || document.getElementById("canvas"));
    if (!M || !canvas || !Array.isArray(M.arguments)) return null;
    return { canvas, width: canvas.width, height: canvas.height, aspect: canvas.style.aspectRatio, args: M.arguments.slice() };
  }

  function applyResolution(tier) {
    const M = window.Module, t = TIERS[tier];
    if (!M) return;
    if (started() || sizeLockedByUser) { state.appliedRes = null; return; }
    if (!state.original) state.original = snapshot();
    const o = state.original;
    if (!o) return;
    // Always start from the port's own values, so switching tiers (or to "high") is exact.
    o.canvas.width = o.width; o.canvas.height = o.height; o.canvas.style.aspectRatio = o.aspect;
    M.arguments.length = 0; M.arguments.push(...o.args);
    state.appliedRes = null;
    if (!t.pixels) return;
    const [w, h] = sizeFor(t.pixels);
    o.canvas.width = w; o.canvas.height = h; o.canvas.style.aspectRatio = `${w} / ${h}`;
    for (let i = M.arguments.length - 1; i >= 0; i--)
      if (/^-res[xy](=|$)/i.test(String(M.arguments[i]))) M.arguments.splice(i, 1);
    M.arguments.push(`-ResX=${w}`, `-ResY=${h}`);
    M.uewAutoSize = false;   // keep the fixed render size even if the window changes
    state.appliedRes = [w, h];
  }

  /* ------------------------------------------------------------------ quality seed */

  const iniValue = v => (typeof v === "boolean" ? (v ? "True" : "False") : String(v));

  // The port writes Module.uewSeed[<path under the save folder>] to the end of that file on every start, between
  // "; UEWASM begin" and "; UEWASM end". A repeated key's last value wins, so it overrides what the game saved.
  const tunedBefore = () => { try { return !!localStorage.getItem(TUNED_KEY); } catch (_) { return false; } };
  const markTuned = () => { try { localStorage.setItem(TUNED_KEY, "1"); } catch (_) {} };

  // A complete block: all stock keys, overridden by a tuned tier's values (none for the stock block of "high").
  function seedFor(tier) {
    const t = TIERS[tier];
    if (!t.settings) {
      if (tier !== "high" || !tunedBefore()) return null;
      const lines = ["; perf-boost.js - stock quality settings", "[SystemSettings]"];
      for (const [key, value] of Object.entries(STOCK)) lines.push(`${key}=${iniValue(value)}`);
      for (const group of TEXTURE_GROUPS) lines.push(`TEXTUREGROUP_${group}=${TG_STOCK_SPECIAL[group] || TG_STOCK}`);
      return lines.join("\n") + "\n";
    }
    const lines = [`; perf-boost.js - ${tier} tier`, "[SystemSettings]"];
    for (const [key, value] of Object.entries({ ...STOCK, ...t.settings })) lines.push(`${key}=${iniValue(value)}`);
    for (const group of TEXTURE_GROUPS)
      lines.push(t.textures ? `TEXTUREGROUP_${group}=(MinLODSize=1,MaxLODSize=${t.textures},LODBias=0)`
        : `TEXTUREGROUP_${group}=${TG_STOCK_SPECIAL[group] || TG_STOCK}`);
    return lines.join("\n") + "\n";
  }

  function applySeed(tier) {
    const M = window.Module;
    if (!M || started()) return null;
    if (state.wroteSeed) {
      if (M.uewSeed) delete M.uewSeed[CONFIG_PATH];
      state.wroteSeed = false;
    }
    const text = seedFor(tier);
    if (!text) return null;
    if (TIERS[tier].settings) markTuned();   // the game keeps the values in its saved ini: high puts the stock ones back
    M.uewSeed = M.uewSeed || {};
    M.uewSeed[CONFIG_PATH] = text;
    state.wroteSeed = true;
    return text;
  }

  /* ------------------------------------------------------------------ frame cap */

  const nativeRaf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  const nativeCaf = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;
  const frames = new Map();        // our frame id -> cancel function
  let nextFrameId = 0x70000000;    // far away from browser rAF ids, so the two id spaces cannot collide
  let frameCapMs = 0;              // 0 = pass straight through
  let lastDelivered = -1e9;
  let refreshMs = 0;               // display frame interval from the probe; 0 = unknown
  let lastTickAt = 0;              // rAF timestamp of the previous display frame (aligned caps only)
  let timerLag = 0;                // smoothed lateness of setTimeout, subtracted when a cap uses a timer

  // Measure the display frame interval once on the start screen (12 frames, about 0.2 s at 60 Hz). A cap that is a
  // whole number of display frames (60 fps on 120 Hz, 30 fps on 60 Hz) then works by skipping display frames: no
  // timers, no extra delay, even pacing. Other caps (60 fps on 144 Hz) finish the wait with a timer instead.
  function probeRefresh() {
    if (!nativeRaf || refreshMs) return;
    let last = 0;
    const samples = [];
    const step = ts => {
      if (last && ts - last >= 0.5 && ts - last <= 50) samples.push(ts - last);
      last = ts;
      if (samples.length < 12) { nativeRaf(step); return; }
      samples.sort((a, b) => a - b);
      refreshMs = (samples[5] + samples[6]) / 2;   // median, so one odd frame does not set the pacing
    };
    nativeRaf(step);
  }

  // Ask the page's own requestAnimationFrame (which also drives hidden tabs from a Worker) for a display frame.
  function cappedRaf(cb) {
    if (!frameCapMs || typeof cb !== "function") return nativeRaf(cb);
    const id = nextFrameId++;
    let cancelled = false, done = false, timer = 0;
    const cancel = () => {
      if (done) return;
      cancelled = done = true;
      frames.delete(id);
      if (timer) { clearTimeout(timer); timer = 0; }
    };
    const deliver = ts => {
      if (cancelled || done) return;
      done = true;
      frames.delete(id);
      timer = 0;
      lastDelivered = performance.now();
      cb(ts);
    };
    const check = ts => {
      if (cancelled || done) return;
      if (document.visibilityState === "hidden") return deliver(ts);   // background: keep the game ticking at full rate
      const now = performance.now();
      const wait = frameCapMs - (now - lastDelivered);
      const n = refreshMs > 0 ? Math.round(frameCapMs / refreshMs) : 0;
      if (n >= 1 && Math.abs(frameCapMs / refreshMs - n) <= 0.08) {
        // Aligned cap: deliver on every n-th display frame.
        if (lastTickAt) {
          const d = ts - lastTickAt;
          // Follow a faster display; ignore missed frames (a delta near 2x) so alignment survives one janky frame.
          if (d >= 0.5 && d <= refreshMs * 1.35) refreshMs += (d - refreshMs) * 0.2;
        }
        lastTickAt = ts;
        if (wait > refreshMs * 0.6) { nativeRaf(check); return; }        // too early: skip this display frame
        return deliver(ts);
      }
      lastTickAt = 0;
      // Too soon for this display frame: finish the wait with a timer and call the game back directly. Timers fire
      // a little late; subtracting the smoothed lateness keeps the average frame interval on the cap.
      const delay = wait - timerLag;
      if (delay <= 2) return deliver(ts);
      const due = now + delay;
      timer = setTimeout(() => {
        timer = 0;
        const fired = performance.now();
        timerLag = Math.max(0, Math.min(frameCapMs * 0.25, timerLag + (fired - due - timerLag) * 0.25));
        deliver(fired);
      }, delay);
    };
    frames.set(id, cancel);
    nativeRaf(check);
    return id;
  }

  function cappedCaf(id) {
    const cancel = frames.get(id);
    if (cancel) cancel();
    else if (nativeCaf) nativeCaf(id);
  }

  function setCap(fps) {
    frameCapMs = fps > 0 ? 1000 / fps : 0;
    if (frameCapMs && nativeRaf) probeRefresh();
    if (frameCapMs && nativeRaf && window.requestAnimationFrame !== cappedRaf) {
      window.requestAnimationFrame = cappedRaf;
      if (nativeCaf) window.cancelAnimationFrame = cappedCaf;
    }
  }

  /* ------------------------------------------------------------------ adaptive auto */

  const storedAdapt = () => {
    try { return localStorage.getItem(ADAPT_KEY) === ADAPT.max ? ADAPT.max : null; } catch (_) { return null; }
  };

  // The online code (online.js) keeps its state on window.UEWOnline: an online match must never be reloaded away.
  const inOnlineMatch = () => {
    const s = window.UEWOnline && window.UEWOnline.state;
    return !!(s && (s.room || s.joined || s.matched || s.queueSocket));
  };

  function stopAdaptWatch() { if (adaptTimer) { clearInterval(adaptTimer); adaptTimer = 0; } }

  // Frames the game presented in the last step, from the game's own present counter (Module.uewPresents, increased
  // once per presented frame on the WebGPU build). The page's own loading animations never touch it, so they cannot
  // be counted as game frames. Before the first presented frame the count is 0: a step with no frames is a loading
  // pause, not lag. Two such steps in a row reset the window; one alone is a real 0-fps second (a game that renders
  // less than one frame per second still has to reach the switch).
  function sampleFrames() {
    const M = window.Module;
    const presents = M ? M.uewPresents | 0 : 0;
    if (presents <= 0) { lastPresents = -1; return 0; }
    const frames = lastPresents < 0 ? 0 : presents - lastPresents;
    lastPresents = presents;
    return frames > 0 ? frames : 0;
  }

  // One step per second: read the frame rate; while watching, collect it and, when it is incredibly low for the whole
  // window, go to max. On the remembered max preset the step only feeds uewPerf.fps (nothing switches any more).
  function watchFrames() {
    if (adaptState === "off") return;
    if (window.Module && window.Module.uewWebGL) {         // the WebGL 2 build keeps no present counter: nothing to watch
      adaptState = "off";
      stopAdaptWatch();
      return;
    }
    const frames = sampleFrames();                          // the counters stay current even when this step is ignored
    if (document.visibilityState === "hidden" || inOnlineMatch()) {
      // not lag: a hidden tab is throttled by the browser, and an online match must not be reloaded away
      fpsSamples.length = 0; zeroSteps = 0;
      skipSamples = Math.max(skipSamples, ADAPT.afterGap);
      return;
    }
    if (!frames) {
      if (++zeroSteps >= 2) {                               // loading pause (map loads keep the counter frozen)
        fpsSamples.length = 0; zeroSteps = 0;
        skipSamples = Math.max(skipSamples, ADAPT.afterGap);
        return;
      }
    } else zeroSteps = 0;
    fpsSample = frames;
    if (adaptState !== "watching") return;
    if (skipSamples > 0) {                                 // compile and load hitches: measure only steady rendering
      if (frames) skipSamples--;                           // (an empty step does not use up the warm-up)
      return;
    }
    fpsSamples.push(frames);
    if (fpsSamples.length > ADAPT.window) fpsSamples.shift();
    if (fpsSamples.length < ADAPT.window) return;
    const mean = fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length;
    if (mean < ADAPT.lowFps && frames < ADAPT.lowFps) switchToMax(mean);   // still slow now, and slow the whole window
  }

  // The preset can only be applied when the game starts (canvas size and TASystemSettings.ini), so the page reloads
  // itself into it. The player name is already saved, so the start screen can be started again without the player.
  // The choice is stored first and read back: if the browser keeps nothing (site data off), a reload would come back
  // on balanced and switch again and again. Then only the frame cap changes, which works in the running page.
  function switchToMax(mean) {
    if (adaptState !== "watching") return;
    const what = `[perf] adaptive: very low frames: ${mean.toFixed(1)} fps on average over ${ADAPT.window} s on the ` +
      `"${state.tier}" tier`;
    let stored = false;
    try { localStorage.setItem(ADAPT_KEY, ADAPT.max); stored = storedAdapt() === ADAPT.max; } catch (_) {}
    adaptState = "max";
    if (!stored) {
      const cap = maxfps !== null ? maxfps : TIERS[ADAPT.max].fps;
      setCap(cap);
      console.info(`${what} -> browser storage is off, so the preset cannot be remembered: frame cap ${cap} fps now, no reload`);
      return;
    }
    stopAdaptWatch();
    try { sessionStorage.setItem(RESUME_KEY, "1"); } catch (_) {}
    console.info(`${what} -> going to max performance ("${ADAPT.max}"); the page reloads`);
    try { location.reload(); } catch (_) {}
  }

  // The start screen after an adaptive reload: press Play again (the name is already filled in from the last start).
  function resumeAfterAdapt() {
    let resume = false;
    try { resume = sessionStorage.getItem(RESUME_KEY) === "1"; if (resume) sessionStorage.removeItem(RESUME_KEY); } catch (_) {}
    if (!resume) return;
    let tries = 0;
    const click = () => {
      const button = typeof document.querySelector === "function" ? document.querySelector("#account [data-play]") : null;
      if (button && !button.disabled) {
        console.info(`[perf] adaptive: starting the game again in max performance ("${state.tier}")`);
        button.click();
      } else if (++tries < 150) setTimeout(click, 200);
    };
    setTimeout(click, 100);
  }

  // What the adaptive monitor should do now: watch (auto starting on balanced), stop (a fixed tier), or resume the
  // start screen (auto on the remembered max preset, right after an adaptive reload). This is the one place that sets
  // adaptState, so the [perf] line and uewPerf.adaptive always agree.
  function updateAdapt() {
    if (state.tier === "off" || state.manual || (maxfps !== null && maxfps > 0 && maxfps <= ADAPT.lowFps)) {
      // a tier named by the player, ?perf=off, or a frame cap the player chose at or below the lag threshold
      adaptState = "off";
      stopAdaptWatch();
      return;
    }
    if (state.tier !== ADAPT.start) {               // the remembered max-performance preset
      adaptState = "max";
      if (!adaptTimer) {
        fpsSamples.length = 0; fpsSample = 0; zeroSteps = 0; lastPresents = -1;
        adaptTimer = setInterval(watchFrames, ADAPT.stepMs);   // frame-rate meter only
      }
      if (!resumeDone) { resumeDone = true; resumeAfterAdapt(); }
      return;
    }
    adaptState = "watching";
    if (!adaptTimer) {
      fpsSamples.length = 0; fpsSample = 0; zeroSteps = 0;
      skipSamples = ADAPT.warmup; lastPresents = -1;
      adaptTimer = setInterval(watchFrames, ADAPT.stepMs);
    }
  }

  /* ------------------------------------------------------------------ apply */

  function apply() {
    const M = window.Module;
    if (!M || state.tier === "off") return;
    const t = TIERS[state.tier];
    applyResolution(state.tier);
    const seedText = applySeed(state.tier);
    const cap = maxfps !== null ? maxfps : t.fps;
    setCap(cap);

    const what = [];
    if (state.appliedRes) {
      what.push(`canvas ${state.appliedRes[0]}x${state.appliedRes[1]}`, `scene at ${t.settings.ScreenPercentage}%`, `textures <= ${t.textures} px`);
    } else if (sizeLockedByUser && t.pixels) {
      what.push("resolution left to ?res=/-ResX");
    }
    if (cap) what.push(`frame cap ${cap} fps`);
    if (t.settings) what.push("TASystemSettings.ini overrides");
    else if (seedText) what.push("stock TASystemSettings.ini values put back");
    const mode = state.manual ? "set by ?perf= or setTier"
      : adaptState === "watching" ? `auto: adaptive, watching the frame rate (under ${ADAPT.lowFps} fps on average for ${ADAPT.window} s goes to ${ADAPT.max})`
      : adaptState === "max" ? "auto: max performance, remembered after very low frames"
      : `auto: not adapting (?maxfps=${maxfps} is at or below the ${ADAPT.lowFps} fps lag threshold)`;
    console.info(`[perf] tier "${state.tier}" (${mode})` + (what.length ? ` -> ${what.join(", ")}` : " -> port defaults, nothing changed"));
    if (debug && seedText) console.info(`[perf] seeded ${CONFIG_PATH}:\n${seedText}`);
  }

  /* ------------------------------------------------------------------ start-up */

  function setTier(name) {
    name = String(name || "").trim().toLowerCase();
    name = ALIASES[name] || name;
    if (name === "off") return false;
    const prev = state.tier;
    if (name === "auto") {
      state.manual = false;
      resumeDone = true;                               // only a reload made by the adaptive switch presses Play again
      state.tier = storedAdapt() || ADAPT.start;
    } else if (TIERS[name]) {
      state.manual = true;
      state.tier = name;
    } else return false;
    updateAdapt();
    if (state.tier !== prev) apply();
    return true;
  }

  window.uewPerf = {
    version: VERSION,
    get tier() { return state.tier; },
    get cap() { return frameCapMs > 0 ? Math.round(1000 / frameCapMs) : 0; },
    get fps() { return fpsSample; },                   // frames presented in the last second (0 = none seen yet)
    get adaptive() { return adaptState; },             // "watching" | "max" | "off"
    tiers: Object.keys(TIERS),
    setTier,
  };

  if (requested === "off") {
    state.tier = "off";
    adaptState = "off";
    if (debug) console.info("[perf] off (?perf=off)");
    return;
  }
  state.manual = requested !== "auto";
  if (state.manual) {
    state.tier = requested;
  } else {
    if (retestRequested) { try { localStorage.removeItem(ADAPT_KEY); } catch (_) {} }   // ?perf=auto: test balanced again
    state.tier = storedAdapt() || ADAPT.start;
  }

  updateAdapt();                                     // first: apply() prints the mode adaptState settled on
  const firstApply = () => {
    if (window.Module) apply();
    else if (debug) console.warn("[perf] window.Module not found; nothing applied");
  };
  if (window.Module) firstApply();
  else document.addEventListener("DOMContentLoaded", firstApply, { once: true });
})();
