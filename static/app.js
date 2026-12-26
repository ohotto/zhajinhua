(() => {
  "use strict";

  // ==================== 音频引擎（均衡器 + 6首 BGM + 拟真分层 SFX） ====================
  const BGM_TRACKS = [
    {
      id: "dealer",
      title: "Dealer's Choice",
      url: "/bgm/Dealer_s_Choice.mp3",
      tailTrimSec: 2.7,
      gainTrim: 1.0, // -12.1 LUFS
    },
    {
      id: "midnight",
      title: "Midnight Menu",
      url: "/bgm/Midnight_Menu.mp3",
      tailTrimSec: 2.7,
      gainTrim: 1.084, // -12.8 LUFS -> aligned to -12.1 LUFS
    },
    {
      id: "shuffle",
      title: "The Dealer's Shuffle",
      url: "/bgm/The_Dealer_s_Shuffle.mp3",
      tailTrimSec: 2.7,
      gainTrim: 1.023, // -12.3 LUFS -> aligned to -12.1 LUFS
    },
    {
      id: "velvet",
      title: "Ace of Velvet",
      url: "/bgm/Ace_of_Velvet.mp3",
      tailTrimSec: 2.7,
      gainTrim: 1.072, // -12.7 LUFS -> aligned to -12.1 LUFS
    },
    {
      id: "coffee",
      title: "Coffee and Controllers",
      url: "/bgm/Coffee_and_Controllers.mp3",
      tailTrimSec: 2.6,
      gainTrim: 1.072, // -12.7 LUFS -> aligned to -12.1 LUFS
    },
    {
      id: "steady",
      title: "The Steady Hand",
      url: "/bgm/The_Steady_Hand.mp3",
      tailTrimSec: 2.7,
      gainTrim: 1.072, // -12.7 LUFS -> aligned to -12.1 LUFS
    },
  ];

  const PLAY_MODE_LABELS = {
    sequential: "顺序",
    shuffle: "随机",
    single: "单曲",
  };
  const PLAY_MODES = ["sequential", "shuffle", "single"];

  function readAudioPref(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function writeAudioPref(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch {}
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  }

  function formatSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  class SoundFX {
    constructor() {
      this.ctx = null;
      this.masterGain = null;
      this.masterLimiter = null;
      this.sfxGain = null;
      this.sfxDry = null;
      this.sfxWet = null;
      this.sfxCompressor = null;
      this.bgmGain = null;
      this.bgmDuckGain = null;
      this.bgmMediaSource = null;
      this.bgmRoutedViaWebAudio = false;
      this.noiseCache = new Map();

      // 持久化偏好（默认随机播放、BGM 55%、SFX 100%）
      this.bgmEnabled = readAudioPref("zjh_bgm_enabled", "1") !== "0";
      this.sfxEnabled = readAudioPref("zjh_sfx_enabled", "1") !== "0";
      this.bgmVolume = Math.max(0, Math.min(100, Number(readAudioPref("zjh_bgm_vol", "55")) || 0));
      this.sfxVolume = Math.max(0, Math.min(100, Number(readAudioPref("zjh_sfx_vol", "100")) || 0));
      const savedSelection = readAudioPref("zjh_bgm_choice", "shuffle");
      const isValidTrackChoice = /^\d+$/.test(savedSelection) && Number(savedSelection) < BGM_TRACKS.length;
      this.bgmChoice = (savedSelection === "shuffle" || isValidTrackChoice) ? savedSelection : "shuffle";
      if (this.bgmChoice === "shuffle") {
        this.playMode = "shuffle";
        this.trackIndex = Math.floor(Math.random() * BGM_TRACKS.length);
      } else {
        this.playMode = "single";
        this.trackIndex = Number(this.bgmChoice);
      }

      // 播放状态
      this.userUnlocked = false;
      this.userPaused = false;
      this.isAdvancing = false;
      this.duckHoldTimer = null;
      this.isDucked = false;
      this.onStateChange = null;

      // HTMLAudioElement 用于流式播放 BGM MP3（配合服务端 HTTP 206 Range）
      this.bgmEl = new Audio();
      this.bgmEl.preload = "metadata";
      this.bgmEl.loop = false;
      this.bgmEl.src = BGM_TRACKS[this.trackIndex].url;
      this.bgmEl.volume = this._computeBgmTargetGain();
      this._bindBgmEvents();
    }

    get enabled() {
      return this.sfxEnabled;
    }
    set enabled(val) {
      this.setSfxEnabled(Boolean(val));
    }

    // 感知音量映射：BGM 经 gainTrim 对齐后均为 -12.1 LUFS，因此用 0.50 系数限制上限在 -18 LUFS，默认 55% ≈ -27.5 LUFS
    _computeBgmTargetGain() {
      if (!this.bgmEnabled || this.bgmVolume <= 0) return 0;
      const track = BGM_TRACKS[this.trackIndex] || BGM_TRACKS[0];
      const norm = clamp01(this.bgmVolume / 100);
      return Math.pow(norm, 1.8) * 0.5 * (track.gainTrim || 1.0);
    }

    _computeSfxTargetGain() {
      if (!this.sfxEnabled || this.sfxVolume <= 0) return 0;
      const norm = clamp01(this.sfxVolume / 100);
      return Math.pow(norm, 1.4) * 1.12;
    }

    _notify() {
      if (typeof this.onStateChange === "function") this.onStateChange();
    }

    _bindBgmEvents() {
      this.bgmEl.addEventListener("play", () => this._notify());
      this.bgmEl.addEventListener("pause", () => this._notify());
      this.bgmEl.addEventListener("loadedmetadata", () => this._notify());
      this.bgmEl.addEventListener("timeupdate", () => {
        const track = BGM_TRACKS[this.trackIndex];
        const dur = this.bgmEl.duration;
        const cur = this.bgmEl.currentTime;
        // 原曲结尾有 2.3s~2.7s 静音尾，提前柔和切歌避免冷场
        if (
          track &&
          Number.isFinite(dur) &&
          dur > 15 &&
          !this.isAdvancing &&
          this.bgmEnabled &&
          !this.userPaused &&
          dur - cur <= (track.tailTrimSec || 2.3)
        ) {
          this.isAdvancing = true;
          this._autoAdvanceTrack();
        }
        this._notify();
      });
      this.bgmEl.addEventListener("ended", () => {
        if (this.isAdvancing) return;
        this.isAdvancing = true;
        this._autoAdvanceTrack();
      });
      this.bgmEl.addEventListener("error", () => {
        this.isAdvancing = false;
        this._notify();
      });
    }

    _autoAdvanceTrack() {
      if (!this.bgmEnabled || this.userPaused) {
        this.isAdvancing = false;
        return;
      }
      if (this.playMode === "single") {
        this.bgmEl.currentTime = 0;
        this.bgmEl.play().catch(() => {});
        this._fadeBgmTo(this._computeBgmTargetGain(), 0.7);
        setTimeout(() => { this.isAdvancing = false; }, 600);
        return;
      }
      const nextIdx = this._pickNextIndex(1);
      this.selectTrack(nextIdx, true);
    }

    _pickNextIndex(dir = 1) {
      if (this.playMode === "shuffle" && BGM_TRACKS.length > 1) {
        let candidate = this.trackIndex;
        while (candidate === this.trackIndex) {
          candidate = Math.floor(Math.random() * BGM_TRACKS.length);
        }
        return candidate;
      }
      return (this.trackIndex + dir + BGM_TRACKS.length) % BGM_TRACKS.length;
    }

    _createFeltRoomImpulse(ctx, duration = 0.68, decay = 2.8) {
      const length = Math.floor(ctx.sampleRate * duration);
      const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const data = impulse.getChannelData(ch);
        let lp = 0;
        for (let i = 0; i < length; i++) {
          const t = i / length;
          // 轻微预延迟包络 + 暖色低通房间衰减（模拟绿毡包厢）
          const pre = t < 0.018 ? t / 0.018 : 1;
          const env = pre * Math.pow(1 - t, decay);
          const raw = (Math.random() * 2 - 1) * env;
          lp = lp * 0.72 + raw * 0.28;
          data[i] = lp * 0.9;
        }
      }
      return impulse;
    }

    _ensureGraph() {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();

        // 总线安全限幅器，避免大牌礼花+全压+BGM 叠加削波爆音
        this.masterLimiter = this.ctx.createDynamicsCompressor();
        this.masterLimiter.threshold.value = -2;
        this.masterLimiter.knee.value = 4;
        this.masterLimiter.ratio.value = 12;
        this.masterLimiter.attack.value = 0.002;
        this.masterLimiter.release.value = 0.08;

        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = 1.0;
        this.masterLimiter.connect(this.masterGain);
        this.masterGain.connect(this.ctx.destination);

        // ===== SFX 总线：温暖低架 + 柔和去刺 + 绿毡包厢混响 + 动态压缩 =====
        this.sfxGain = this.ctx.createGain();
        this.sfxGain.gain.value = this._computeSfxTargetGain();

        const sfxLowShelf = this.ctx.createBiquadFilter();
        sfxLowShelf.type = "lowshelf";
        sfxLowShelf.frequency.value = 180;
        sfxLowShelf.gain.value = 2.0;

        const sfxHighShelf = this.ctx.createBiquadFilter();
        sfxHighShelf.type = "highshelf";
        sfxHighShelf.frequency.value = 7800;
        sfxHighShelf.gain.value = -1.6;

        this.sfxDry = this.ctx.createGain();
        this.sfxDry.gain.value = 0.92;

        this.sfxWet = this.ctx.createGain();
        this.sfxWet.gain.value = 0.17;

        const convolver = this.ctx.createConvolver();
        convolver.buffer = this._createFeltRoomImpulse(this.ctx, 0.68, 2.8);

        this.sfxCompressor = this.ctx.createDynamicsCompressor();
        this.sfxCompressor.threshold.value = -14;
        this.sfxCompressor.knee.value = 12;
        this.sfxCompressor.ratio.value = 4;
        this.sfxCompressor.attack.value = 0.004;
        this.sfxCompressor.release.value = 0.18;

        this.sfxGain.connect(sfxLowShelf);
        sfxLowShelf.connect(sfxHighShelf);
        sfxHighShelf.connect(this.sfxDry);
        sfxHighShelf.connect(convolver);
        convolver.connect(this.sfxWet);
        this.sfxDry.connect(this.sfxCompressor);
        this.sfxWet.connect(this.sfxCompressor);
        this.sfxCompressor.connect(this.masterLimiter);

        // ===== BGM 总线：去超低频 + 2.4kHz 轻度避让凹槽（给筹码/纸牌/提示音留空间）+ 闪避控制 =====
        this.bgmGain = this.ctx.createGain();
        this.bgmGain.gain.value = 0;

        this.bgmDuckGain = this.ctx.createGain();
        this.bgmDuckGain.gain.value = 1.0;

        const bgmHighPass = this.ctx.createBiquadFilter();
        bgmHighPass.type = "highpass";
        bgmHighPass.frequency.value = 32;

        const bgmPocketEq = this.ctx.createBiquadFilter();
        bgmPocketEq.type = "peaking";
        bgmPocketEq.frequency.value = 2400;
        bgmPocketEq.Q.value = 0.85;
        bgmPocketEq.gain.value = -2.6;

        this.bgmGain.connect(this.bgmDuckGain);
        this.bgmDuckGain.connect(bgmHighPass);
        bgmHighPass.connect(bgmPocketEq);
        bgmPocketEq.connect(this.masterLimiter);

        try {
          this.bgmMediaSource = this.ctx.createMediaElementSource(this.bgmEl);
          this.bgmMediaSource.connect(this.bgmGain);
          this.bgmEl.volume = 1.0;
          this.bgmRoutedViaWebAudio = true;
        } catch {
          this.bgmRoutedViaWebAudio = false;
          this.bgmEl.volume = this._computeBgmTargetGain();
        }
      }
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    _ctx() {
      if (!this.sfxEnabled) return null;
      return this._ensureGraph();
    }

    _fadeBgmTo(targetGain, fadeSec = 0.45) {
      if (this.bgmRoutedViaWebAudio && this.ctx && this.bgmGain) {
        const now = this.ctx.currentTime;
        this.bgmGain.gain.cancelScheduledValues(now);
        this.bgmGain.gain.setValueAtTime(this.bgmGain.gain.value, now);
        this.bgmGain.gain.linearRampToValueAtTime(Math.max(0, targetGain), now + Math.max(0.02, fadeSec));
      } else {
        this.bgmEl.volume = clamp01(targetGain * (this.isDucked ? 0.52 : 1.0));
      }
    }

    // 大事件（全压 / 比牌 / 大牌礼花 / 结算）自动压低背景乐，让音效层次突出
    duckBgm(duckRatio = 0.5, holdMs = 950, releaseMs = 1150) {
      if (!this.bgmEnabled || this.bgmEl.paused) return;
      this.isDucked = true;
      if (this.duckHoldTimer) clearTimeout(this.duckHoldTimer);

      if (this.bgmRoutedViaWebAudio && this.ctx && this.bgmDuckGain) {
        const now = this.ctx.currentTime;
        this.bgmDuckGain.gain.cancelScheduledValues(now);
        this.bgmDuckGain.gain.setValueAtTime(this.bgmDuckGain.gain.value, now);
        this.bgmDuckGain.gain.linearRampToValueAtTime(clamp01(duckRatio), now + 0.11);
      } else {
        this.bgmEl.volume = clamp01(this._computeBgmTargetGain() * duckRatio);
      }
      this._notify();

      this.duckHoldTimer = setTimeout(() => {
        this.duckHoldTimer = null;
        this.isDucked = false;
        if (this.bgmRoutedViaWebAudio && this.ctx && this.bgmDuckGain) {
          const now = this.ctx.currentTime;
          this.bgmDuckGain.gain.cancelScheduledValues(now);
          this.bgmDuckGain.gain.setValueAtTime(this.bgmDuckGain.gain.value, now);
          this.bgmDuckGain.gain.linearRampToValueAtTime(1.0, now + releaseMs / 1000);
        } else {
          this.bgmEl.volume = this._computeBgmTargetGain();
        }
        this._notify();
      }, holdMs);
    }

    unlockAndAutoStart(isInitialLoad = false) {
      if (!this.bgmEnabled || this.userPaused) return Promise.resolve(false);
      if (this.userUnlocked && !this.bgmEl.paused) {
        if (this.ctx && this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
        return Promise.resolve(true);
      }
      if (!isInitialLoad) {
        this.userUnlocked = true;
      }
      this._ensureGraph();
      const target = this._computeBgmTargetGain();
      if (this.bgmRoutedViaWebAudio && this.bgmGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.bgmGain.gain.cancelScheduledValues(now);
        this.bgmGain.gain.setValueAtTime(0.0001, now);
      }
      return this.bgmEl.play().then(() => {
        this.userUnlocked = true;
        this._fadeBgmTo(target, isInitialLoad ? 0.9 : 1.1);
        this._notify();
        return true;
      }).catch(() => {
        this._notify();
        return false;
      });
    }

    startBgm(fadeSec = 0.85) {
      if (!this.bgmEnabled) return;
      this.userUnlocked = true;
      this.userPaused = false;
      this._ensureGraph();
      const target = this._computeBgmTargetGain();
      if (this.bgmRoutedViaWebAudio && this.bgmGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.bgmGain.gain.cancelScheduledValues(now);
        this.bgmGain.gain.setValueAtTime(0.0001, now);
      }
      this.bgmEl.play().then(() => {
        this._fadeBgmTo(target, fadeSec);
        this._notify();
      }).catch(() => {
        this._notify();
      });
    }

    pauseBgm(fadeSec = 0.3) {
      this.userPaused = true;
      this._fadeBgmTo(0, fadeSec);
      setTimeout(() => {
        if (this.userPaused || !this.bgmEnabled) {
          this.bgmEl.pause();
          this._notify();
        }
      }, Math.max(80, fadeSec * 1000));
    }

    togglePlayPause() {
      if (!this.bgmEnabled) {
        this.setBgmEnabled(true);
        return;
      }
      if (this.bgmEl.paused || this.userPaused) {
        this.startBgm(0.5);
      } else {
        this.pauseBgm(0.28);
      }
    }

    setBgmEnabled(on) {
      this.userUnlocked = true;
      this.bgmEnabled = Boolean(on);
      writeAudioPref("zjh_bgm_enabled", this.bgmEnabled ? "1" : "0");
      if (this.bgmEnabled) {
        this.userPaused = false;
        this.startBgm(0.6);
      } else {
        this._fadeBgmTo(0, 0.25);
        setTimeout(() => {
          if (!this.bgmEnabled) {
            this.bgmEl.pause();
            this._notify();
          }
        }, 260);
      }
      this._notify();
    }

    setSfxEnabled(on) {
      this.sfxEnabled = Boolean(on);
      writeAudioPref("zjh_sfx_enabled", this.sfxEnabled ? "1" : "0");
      if (this.sfxGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.sfxGain.gain.cancelScheduledValues(now);
        this.sfxGain.gain.setValueAtTime(this.sfxGain.gain.value, now);
        this.sfxGain.gain.linearRampToValueAtTime(this._computeSfxTargetGain(), now + 0.05);
      }
      this._notify();
    }

    setBgmVolume(pct) {
      this.bgmVolume = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      writeAudioPref("zjh_bgm_vol", this.bgmVolume);
      this._fadeBgmTo(this._computeBgmTargetGain(), 0.08);
      this._notify();
    }

    setSfxVolume(pct) {
      this.sfxVolume = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      writeAudioPref("zjh_sfx_vol", this.sfxVolume);
      if (this.sfxGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.sfxGain.gain.cancelScheduledValues(now);
        this.sfxGain.gain.setValueAtTime(this.sfxGain.gain.value, now);
        this.sfxGain.gain.linearRampToValueAtTime(this._computeSfxTargetGain(), now + 0.05);
      }
      this._notify();
    }

    cyclePlayMode() {
      const idx = PLAY_MODES.indexOf(this.playMode);
      this.playMode = PLAY_MODES[(idx + 1) % PLAY_MODES.length];
      writeAudioPref("zjh_bgm_mode", this.playMode);
      this._notify();
    }

    selectTrack(index, autoPlay = true) {
      const next = (index + BGM_TRACKS.length) % BGM_TRACKS.length;
      const changed = next !== this.trackIndex;
      this.trackIndex = next;
      writeAudioPref("zjh_bgm_track", this.trackIndex);
      const track = BGM_TRACKS[this.trackIndex];
      const shouldPlay = autoPlay && this.bgmEnabled && !this.userPaused;

      const swap = () => {
        if (changed || !this.bgmEl.src.endsWith(track.url)) {
          this.bgmEl.src = track.url;
          this.bgmEl.load();
        } else {
          this.bgmEl.currentTime = 0;
        }
        this.isAdvancing = false;
        if (shouldPlay) {
          this.startBgm(0.9);
        } else {
          this._notify();
        }
      };

      if (!this.bgmEl.paused && changed) {
        this._fadeBgmTo(0, 0.35);
        setTimeout(swap, 360);
      } else {
        swap();
      }
      this._notify();
    }

    prevTrack() {
      this.selectTrack(this._pickNextIndex(-1), true);
    }

    nextTrack() {
      this.selectTrack(this._pickNextIndex(1), true);
    }

    seekFraction(frac) {
      const dur = this.bgmEl.duration;
      if (!Number.isFinite(dur) || dur <= 0) return;
      this.bgmEl.currentTime = clamp01(frac) * dur;
      this._notify();
    }

    // ==================== 底层拟真物理合成组件 ====================
    _connectOut(node, pan = 0) {
      const ctx = this.ctx;
      if (!ctx || !this.sfxGain) return;
      if (pan !== 0 && typeof ctx.createStereoPanner === "function") {
        const panner = ctx.createStereoPanner();
        panner.pan.value = Math.max(-1, Math.min(1, pan));
        node.connect(panner);
        panner.connect(this.sfxGain);
      } else {
        node.connect(this.sfxGain);
      }
    }

    _getNoiseBuffer(kind = "white", dur = 0.5) {
      const ctx = this.ctx;
      const key = `${kind}_${Math.round(dur * 1000)}`;
      if (this.noiseCache.has(key)) return this.noiseCache.get(key);
      const len = Math.max(64, Math.floor(ctx.sampleRate * dur));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      if (kind === "pink") {
        let b0 = 0, b1 = 0, b2 = 0;
        for (let i = 0; i < len; i++) {
          const w = Math.random() * 2 - 1;
          b0 = 0.997 * b0 + w * 0.029;
          b1 = 0.985 * b1 + w * 0.032;
          b2 = 0.950 * b2 + w * 0.048;
          data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + w * 0.18) * 1.4));
        }
      } else {
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      }
      this.noiseCache.set(key, buf);
      return buf;
    }

    _playTone({
      freq,
      endFreq = null,
      dur = 0.14,
      type = "triangle",
      gain = 0.12,
      delay = 0,
      attack = 0.008,
      filterFreq = null,
      endFilterFreq = null,
      filterQ = 1.0,
      pan = 0,
      detune = 0,
    }) {
      const ctx = this._ctx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, freq), now);
      if (endFreq !== null) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + dur);
      }
      if (detune) osc.detune.value = detune;

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(Math.max(0.0005, gain), now + Math.min(attack, dur * 0.4));
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      let out = osc;
      if (filterFreq !== null) {
        const filt = ctx.createBiquadFilter();
        filt.type = "lowpass";
        filt.Q.value = filterQ;
        filt.frequency.setValueAtTime(filterFreq, now);
        if (endFilterFreq !== null) {
          filt.frequency.exponentialRampToValueAtTime(Math.max(60, endFilterFreq), now + dur);
        }
        osc.connect(filt);
        out = filt;
      }
      out.connect(env);
      this._connectOut(env, pan);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    }

    _playNoise({
      dur = 0.1,
      kind = "white",
      filterType = "bandpass",
      startFreq = 2000,
      endFreq = null,
      Q = 1.4,
      gain = 0.08,
      delay = 0,
      attack = 0.006,
      pan = 0,
    }) {
      const ctx = this._ctx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const src = ctx.createBufferSource();
      src.buffer = this._getNoiseBuffer(kind, Math.min(1.2, Math.max(0.08, dur)));
      src.loop = dur > 1.2;

      const filt = ctx.createBiquadFilter();
      filt.type = filterType;
      filt.Q.value = Q;
      filt.frequency.setValueAtTime(Math.max(60, startFreq), now);
      if (endFreq !== null) {
        filt.frequency.exponentialRampToValueAtTime(Math.max(60, endFreq), now + dur);
      }

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(Math.max(0.0005, gain), now + Math.min(attack, dur * 0.4));
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      src.connect(filt);
      filt.connect(env);
      this._connectOut(env, pan);
      src.start(now);
      src.stop(now + dur + 0.02);
    }

    // 拟真陶瓷/粘土筹码碰撞（三组非谐泛音 + 瞬态撞击 + 木质桌垫共振）
    _playChipClink(pitchBase = 2400, gain = 0.11, delay = 0, pan = 0, brightness = 1.0) {
      const jitter = 0.96 + Math.random() * 0.08;
      const f = pitchBase * jitter;
      this._playTone({ freq: f, dur: 0.052, type: "sine", gain: gain * 0.72, delay, attack: 0.002, pan });
      this._playTone({ freq: f * 1.58, dur: 0.036, type: "sine", gain: gain * 0.42 * brightness, delay, attack: 0.002, pan });
      this._playTone({ freq: f * 2.43, dur: 0.024, type: "triangle", gain: gain * 0.24 * brightness, delay, attack: 0.001, pan });
      this._playTone({ freq: 380 * jitter, endFreq: 210, dur: 0.045, type: "triangle", gain: gain * 0.35, delay, attack: 0.002, pan });
      this._playNoise({
        dur: 0.014,
        kind: "white",
        filterType: "bandpass",
        startFreq: Math.min(7200, f * 1.7),
        Q: 2.2,
        gain: gain * 0.48 * brightness,
        delay,
        attack: 0.001,
        pan,
      });
    }

    // 绿毡滑牌摩擦 + 柔和落桌轻敲
    _playCardSlide(dur = 0.11, startFreq = 1900, endFreq = 3200, gain = 0.12, delay = 0, pan = 0) {
      this._playNoise({
        dur,
        kind: "pink",
        filterType: "bandpass",
        startFreq,
        endFreq,
        Q: 1.5,
        gain,
        delay,
        attack: 0.012,
        pan,
      });
      // 牌角轻触绿毡的小闷声
      this._playTone({ freq: 185, endFreq: 95, dur: 0.04, type: "sine", gain: gain * 0.35, delay: delay + dur * 0.65, attack: 0.004, pan });
    }

    // 弹指掀牌清脆 Snap
    _playCardSnap(gain = 0.13, delay = 0, pan = 0, bright = 1.0) {
      this._playNoise({
        dur: 0.042,
        kind: "white",
        filterType: "bandpass",
        startFreq: 2400 * bright,
        endFreq: 4200 * bright,
        Q: 1.9,
        gain,
        delay,
        attack: 0.002,
        pan,
      });
      this._playTone({ freq: 340 * bright, endFreq: 160, dur: 0.048, type: "triangle", gain: gain * 0.52, delay, attack: 0.002, pan });
    }

    // 温暖电钢琴/颤音琴泛音钟音
    _playBell(freq, dur = 0.36, gain = 0.11, delay = 0, pan = 0) {
      this._playTone({ freq, dur, type: "sine", gain, delay, attack: 0.008, pan });
      this._playTone({ freq: freq * 2, dur: dur * 0.62, type: "sine", gain: gain * 0.28, delay, attack: 0.006, pan });
      this._playTone({ freq: freq * 3, dur: dur * 0.32, type: "sine", gain: gain * 0.11, delay, attack: 0.004, pan });
    }

    // 爵士铜管齐奏（加注/比牌/大牌）
    _playBrassStab(freqs, dur = 0.34, gain = 0.075, delay = 0, cutStart = 2800, cutEnd = 680) {
      freqs.forEach((f, idx) => {
        const pan = freqs.length > 1 ? ((idx / (freqs.length - 1)) * 0.7 - 0.35) : 0;
        this._playTone({
          freq: f,
          dur,
          type: "sawtooth",
          gain,
          delay,
          attack: 0.018,
          filterFreq: cutStart,
          endFilterFreq: cutEnd,
          filterQ: 1.6,
          pan,
          detune: (idx % 2 === 0 ? -5 : 5),
        });
      });
    }

    _playSubBoom(startFreq = 135, endFreq = 46, dur = 0.26, gain = 0.26, delay = 0) {
      this._playTone({ freq: startFreq, endFreq, dur, type: "sine", gain, delay, attack: 0.005 });
      this._playTone({ freq: startFreq * 1.5, endFreq: endFreq * 1.2, dur: dur * 0.65, type: "triangle", gain: gain * 0.28, delay, attack: 0.004 });
    }

    // ==================== 业务音效设计（与 -27.5 LUFS BGM 精准均衡） ====================

    // 发牌：洗牌前奏 + 三连立体声滑牌发到桌前
    deal() {
      for (let i = 0; i < 4; i++) {
        this._playNoise({ dur: 0.022, kind: "white", filterType: "bandpass", startFreq: 2100 + i * 260, Q: 2.2, gain: 0.09, delay: i * 0.026, pan: (i - 1.5) * 0.12 });
      }
      const pans = [-0.36, 0, 0.36];
      pans.forEach((pan, i) => {
        this._playCardSlide(0.115, 1750 + i * 200, 3100 + i * 280, 0.15, 0.12 + i * 0.11, pan);
      });
      this._playChipClink(2050, 0.075, 0.44, 0, 0.8);
    }

    // 闷跟：低调沉稳、克制神秘的暗敲筹码双响
    blindCall() {
      this._playChipClink(1720, 0.12, 0, -0.08, 0.72);
      this._playChipClink(1980, 0.11, 0.075, 0.08, 0.76);
      this._playTone({ freq: 140, endFreq: 78, dur: 0.09, type: "sine", gain: 0.1, delay: 0.01 });
    }

    // 跟注：清脆饱满、自信明快的陶瓷筹码三连落
    seenCall() {
      this._playChipClink(2250, 0.13, 0, -0.15, 1.05);
      this._playChipClink(2680, 0.14, 0.055, 0.05, 1.1);
      this._playChipClink(2420, 0.11, 0.125, 0.18, 0.98);
      this._playBell(523.25, 0.18, 0.055, 0.04, 0.12);
    }

    // 看牌：细腻两段式搓牌翻角 + 轻灵微光和弦（Fmaj9 气息）
    look() {
      this._playCardSlide(0.13, 1800, 3600, 0.13, 0, -0.18);
      this._playCardSnap(0.11, 0.1, 0.05, 1.05);
      this._playBell(587.33, 0.28, 0.09, 0.11, -0.12);
      this._playBell(880.0, 0.36, 0.085, 0.18, 0.14);
      this._playBell(1046.5, 0.38, 0.06, 0.24, 0.22);
    }

    // 闷加 / 加注：厚重筹码重砸桌面 + 气势上扬铜管爵士和弦
    raise() {
      this._playSubBoom(145, 52, 0.22, 0.24, 0);
      this._playChipClink(2200, 0.14, 0.01, -0.25, 1.1);
      this._playChipClink(2650, 0.14, 0.05, 0.22, 1.15);
      this._playChipClink(3050, 0.12, 0.095, -0.08, 1.18);
      this._playChipClink(2480, 0.11, 0.14, 0.12, 1.02);
      // Dm9 -> C/F 紧张上扬铜管乐句
      this._playBrassStab([293.66, 440.0], 0.13, 0.068, 0.05, 2100, 900);
      this._playBrassStab([349.23, 523.25], 0.14, 0.072, 0.14, 2400, 1000);
      this._playBrassStab([440.0, 587.33, 880.0], 0.36, 0.078, 0.23, 3000, 720);
      this._playBell(1174.66, 0.42, 0.07, 0.25, 0.18);
    }

    // 全压 ALL-IN：双低音重锤 + 10枚立体声筹码瀑布 + 震撼史诗铜管 + 闪亮余韵
    allIn() {
      this.duckBgm(0.42, 1250, 1250);
      this._playSubBoom(125, 38, 0.38, 0.32, 0);
      this._playSubBoom(155, 44, 0.3, 0.22, 0.26);
      this._playNoise({ dur: 0.42, kind: "white", filterType: "highpass", startFreq: 3800, gain: 0.06, delay: 0.02 });
      for (let i = 0; i < 10; i++) {
        const pan = -0.7 + (i / 9) * 1.4;
        this._playChipClink(2100 + i * 115, 0.105, 0.04 + i * 0.045, pan, 1.15);
      }
      this._playBrassStab([220.0, 293.66, 440.0], 0.28, 0.075, 0.16, 2600, 800);
      this._playBrassStab([261.63, 349.23, 523.25, 659.25], 0.72, 0.082, 0.38, 3600, 750);
      this._playBell(1046.5, 0.68, 0.095, 0.42, -0.2);
      this._playBell(1318.5, 0.74, 0.09, 0.48, 0.2);
    }

    // 弃牌：甩牌掠过绿毡 + 低沉叹息下行双音
    fold() {
      this._playCardSlide(0.18, 2200, 680, 0.14, 0, -0.1);
      this._playCardSlide(0.14, 1500, 520, 0.1, 0.07, 0.14);
      this._playTone({ freq: 329.63, endFreq: 220.0, dur: 0.22, type: "triangle", gain: 0.095, delay: 0.04, filterFreq: 1200, endFilterFreq: 420 });
      this._playBell(261.63, 0.24, 0.07, 0.14, 0);
    }

    // 逐张翻牌：step 0..5 音高逐级抬升，营造比牌悬念！
    flip(step = 0) {
      const pitchMul = 1 + Math.min(6, Math.max(0, step)) * 0.075;
      this._playCardSnap(0.14, 0, (step % 2 === 0 ? -0.25 : 0.25), pitchMul);
      const scale = [392.0, 440.0, 493.88, 523.25, 587.33, 659.25];
      this._playBell(scale[step % scale.length], 0.16, 0.068, 0.015, step % 2 === 0 ? -0.2 : 0.2);
    }

    // 轮到你行动：温暖清澈的颤音琴三连提醒音（在 BGM 中穿透力强且悦耳）
    yourTurn() {
      this._playBell(523.25, 0.28, 0.12, 0, -0.15);
      this._playBell(659.25, 0.3, 0.12, 0.09, 0.05);
      this._playBell(783.99, 0.42, 0.135, 0.18, 0.2);
    }

    // 倒计时最后 3 秒：逐秒升级紧张木鱼/金属滴答
    countdownTick(sec = 3) {
      if (sec <= 1) {
        this._playTone({ freq: 1180, dur: 0.065, type: "triangle", gain: 0.15, delay: 0 });
        this._playTone({ freq: 1568, dur: 0.09, type: "sine", gain: 0.14, delay: 0.08 });
      } else if (sec === 2) {
        this._playTone({ freq: 980, dur: 0.075, type: "triangle", gain: 0.135, delay: 0 });
        this._playBell(1318.5, 0.1, 0.05, 0.02);
      } else {
        this._playTone({ freq: 820, dur: 0.08, type: "triangle", gain: 0.115, delay: 0 });
      }
    }

    // 比牌光束锁定：蓄力上升扫频 + 利剑出鞘金属鸣响 + 战鼓滚奏
    pkBeam() {
      this.duckBgm(0.46, 1100, 900);
      // 剑鸣金属泛音 + 气流扫频
      this._playNoise({ dur: 0.55, kind: "white", filterType: "bandpass", startFreq: 650, endFreq: 5200, Q: 4.5, gain: 0.13, delay: 0 });
      this._playTone({ freq: 196, endFreq: 587.33, dur: 0.62, type: "sawtooth", gain: 0.075, delay: 0, filterFreq: 420, endFilterFreq: 2600, filterQ: 2.2 });
      this._playBell(1760, 0.55, 0.075, 0.18, 0.25);
      this._playBell(2349.3, 0.45, 0.055, 0.22, -0.25);
      // 蓄力定音鼓滚击
      for (let i = 0; i < 4; i++) {
        this._playSubBoom(110 + i * 10, 58, 0.12, 0.12 + i * 0.025, 0.45 + i * 0.1);
      }
    }

    // 比牌判胜负盖章：重砸冲击 + 胜/负情绪和弦
    pkStamp(isParticipant = false, iWon = true) {
      this._playSubBoom(150, 46, 0.3, 0.28, 0);
      this._playChipClink(1600, 0.15, 0.01, 0, 0.85);
      if (isParticipant && !iWon) {
        // 自己比牌落败：戏剧性小调下行
        this._playBrassStab([329.63, 392.0], 0.24, 0.07, 0.06, 1600, 460);
        this._playBrassStab([261.63, 311.13], 0.55, 0.075, 0.22, 1400, 380);
      } else {
        // 胜出 / 旁观：明朗凯旋五度
        this._playBrassStab([349.23, 523.25], 0.22, 0.072, 0.05, 2400, 900);
        this._playBrassStab([440.0, 659.25, 880.0], 0.52, 0.078, 0.16, 3000, 760);
        this._playBell(1318.5, 0.55, 0.08, 0.18, 0.15);
      }
    }

    // 赢家收筹码 + 凯旋和弦
    sweepWin() {
      this.duckBgm(0.45, 1600, 1200);
      // 大把筹码扫回牌桌的沙沙宽声场
      this._playNoise({ dur: 0.42, kind: "pink", filterType: "bandpass", startFreq: 1200, endFreq: 2800, Q: 1.2, gain: 0.14, delay: 0, pan: -0.3 });
      for (let i = 0; i < 11; i++) {
        const pan = -0.6 + (i / 10) * 1.2;
        this._playChipClink(2000 + i * 125, 0.1, i * 0.042, pan, 1.12);
      }
      // 温暖凯旋爵士乐句 (F major 9 跑动 + 延音)
      const notes = [523.25, 659.25, 783.99, 880.0, 1046.5];
      notes.forEach((f, idx) => {
        this._playBell(f, 0.34, 0.115, 0.24 + idx * 0.08, (idx - 2) * 0.16);
      });
      this._playBrassStab([349.23, 440.0, 523.25, 659.25], 0.85, 0.068, 0.58, 2800, 720);
      this._playBell(1318.5, 0.85, 0.085, 0.62, 0.22);
      this._playBell(1567.98, 0.9, 0.065, 0.68, -0.22);
    }

    // 大牌礼花分级音效（3=顺子, 4=金花, 5=顺金, 6=豹子）
    bigHandFanfare(level) {
      const tier = Math.min(6, Math.max(3, Number(level) || 3));
      this.duckBgm(tier >= 5 ? 0.36 : 0.48, tier >= 6 ? 2400 : (tier === 5 ? 1800 : 1200), 1300);

      if (tier === 3) {
        // 顺子：轻快上行四音 + 礼花轻响
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
          this._playBell(f, 0.36, 0.115, i * 0.07, (i - 1.5) * 0.2);
        });
        this._playNoise({ dur: 0.18, kind: "white", filterType: "highpass", startFreq: 3200, gain: 0.08, delay: 0.12 });
      } else if (tier === 4) {
        // 金花：华丽六音琶音 + 暖金和弦 + 双响礼花
        [523.25, 659.25, 783.99, 987.77, 1046.5, 1318.5].forEach((f, i) => {
          this._playBell(f, 0.42, 0.12, i * 0.065, (i - 2.5) * 0.18);
        });
        this._playBrassStab([349.23, 523.25, 659.25], 0.65, 0.065, 0.28, 2900, 820);
        this._playNoise({ dur: 0.22, kind: "white", filterType: "bandpass", startFreq: 3600, Q: 1.0, gain: 0.095, delay: 0.14, pan: -0.35 });
        this._playNoise({ dur: 0.24, kind: "white", filterType: "bandpass", startFreq: 4200, Q: 1.0, gain: 0.095, delay: 0.36, pan: 0.35 });
      } else if (tier === 5) {
        // 顺金：史诗重击 + 璀璨七音滑奏 + 三重礼花
        this._playSubBoom(130, 42, 0.38, 0.28, 0);
        this._playBrassStab([261.63, 392.0, 523.25], 0.36, 0.075, 0.04, 2400, 900);
        [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98].forEach((f, i) => {
          this._playBell(f, 0.55, 0.125, 0.06 + i * 0.07, (i - 2.5) * 0.22);
        });
        this._playBrassStab([392.0, 523.25, 659.25, 783.99], 0.92, 0.078, 0.44, 3400, 800);
        [0.14, 0.4, 0.68].forEach((d, i) => {
          this._playNoise({ dur: 0.26, kind: "white", filterType: "bandpass", startFreq: 3400 + i * 480, Q: 0.9, gain: 0.11, delay: d, pan: (i - 1) * 0.45 });
        });
      } else {
        // 豹子 JACKPOT：定音鼓 + 盛大铜管凯旋 + 两八度黄金琶音 + 筹码雨 + 连续烟花
        this._playSubBoom(110, 36, 0.5, 0.34, 0);
        this._playSubBoom(146, 44, 0.34, 0.24, 0.22);
        this._playBrassStab([196.0, 293.66, 392.0], 0.32, 0.082, 0.04, 2800, 1000);
        [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98, 2093.0].forEach((f, i) => {
          this._playBell(f, 0.68, 0.13, 0.08 + i * 0.068, (i - 3) * 0.2);
        });
        this._playBrassStab([261.63, 329.63, 392.0, 523.25, 659.25], 1.25, 0.076, 0.52, 3800, 860);
        this._playBell(1046.5, 1.15, 0.11, 0.56, -0.35);
        this._playBell(1567.98, 1.2, 0.1, 0.62, 0.35);
        // 筹码金雨
        for (let i = 0; i < 10; i++) {
          this._playChipClink(2400 + i * 130, 0.085, 0.55 + i * 0.065, -0.65 + (i / 9) * 1.3, 1.2);
        }
        // 五段烟花爆裂
        [0.12, 0.36, 0.62, 0.9, 1.18].forEach((d, i) => {
          this._playNoise({ dur: 0.32, kind: "white", filterType: "bandpass", startFreq: 3200 + i * 380, Q: 0.85, gain: 0.12, delay: d, pan: ((i % 2 === 0 ? -1 : 1) * (0.2 + i * 0.1)) });
        });
      }
    }

    // ==================== 新增系统 / 社交 / 大厅细腻音效 ====================
    uiClick() {
      this._playTone({ freq: 620, endFreq: 420, dur: 0.036, type: "triangle", gain: 0.055, attack: 0.002 });
    }

    chatNotify() {
      this._playBell(784.0, 0.16, 0.075, 0, -0.1);
      this._playBell(1046.5, 0.22, 0.07, 0.06, 0.1);
    }

    readyToggle(isReady) {
      if (isReady) {
        this._playBell(587.33, 0.18, 0.09, 0);
        this._playBell(880.0, 0.24, 0.095, 0.065);
      } else {
        this._playBell(659.25, 0.14, 0.075, 0);
        this._playBell(493.88, 0.18, 0.07, 0.055);
      }
    }

    grantChips() {
      this.duckBgm(0.55, 850, 900);
      for (let i = 0; i < 8; i++) {
        this._playChipClink(2200 + i * 110, 0.095, i * 0.048, -0.5 + (i / 7) * 1.0, 1.15);
      }
      this._playBell(659.25, 0.3, 0.095, 0.18);
      this._playBell(987.77, 0.38, 0.095, 0.28);
    }

    loanRequest() {
      this._playBell(698.46, 0.26, 0.105, 0, -0.12);
      this._playBell(1046.5, 0.34, 0.1, 0.12, 0.12);
    }

    loanAccept() {
      this._playChipClink(2400, 0.11, 0, -0.18, 1.08);
      this._playChipClink(2850, 0.11, 0.07, 0.18, 1.12);
      this._playBell(783.99, 0.26, 0.095, 0.06);
      this._playBell(1174.66, 0.38, 0.095, 0.14);
    }

    loanReject() {
      this._playTone({ freq: 290, endFreq: 210, dur: 0.15, type: "triangle", gain: 0.085, delay: 0 });
      this._playTone({ freq: 220, endFreq: 165, dur: 0.2, type: "triangle", gain: 0.075, delay: 0.1 });
    }

    error() {
      this._playTone({ freq: 240, endFreq: 195, dur: 0.1, type: "sawtooth", gain: 0.055, delay: 0, filterFreq: 780 });
      this._playTone({ freq: 195, endFreq: 155, dur: 0.13, type: "sawtooth", gain: 0.055, delay: 0.11, filterFreq: 680 });
    }

    testBalance() {
      this.seenCall();
      setTimeout(() => this.yourTurn(), 240);
    }
  }

  const sfx = new SoundFX();

  // ==================== 状态与元素引用 ====================
  const state = {
    ws: null,
    connected: false,
    roomCode: sessionStorage.getItem("zjh_room_code") || "",
    playerId: sessionStorage.getItem("zjh_player_id") || "",
    playerName: localStorage.getItem("zjh_player_name") || "",
    room: null,
    lastHandNumber: 0,
    lastPkId: null,
    lastActionId: null,
    lastChatId: null,
    lastResultHand: null,
    shownSeatHandKeys: new Set(),
    wasMyTurn: false,
    myCardsRevealed: false,
    pkTimers: [],
    pkCountdownInterval: null,
    pkBeamNodes: [],
    pkRevealPending: false,
    latestRoomAfterPk: null,
    lastRenderedRoom: null,
    plaqueTimer: null,
    tableChipCount: 0,
    tableChipsHand: 0,
    turnDeadlineMs: null,
    turnTimerInterval: null,
    autoNextDeadlineMs: null,
    autoNextInterval: null,
    lastPauseReqId: null,
    lastTickSec: null,
    lastGrantCount: null,
    lastLedgerEventId: null,
    lastNotifiedLoanId: null,
    selectedLenderId: null,
    activeIncomingLoanId: null,
    repayDraft: null,
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    toastContainer: $("toast-container"),
    chipFxLayer: $("chip-fx-layer"),
    fxLayer: $("fx-layer"),
    screenVignette: $("screen-vignette"),
    actionCalloutLayer: $("action-callout-layer"),
    lobbyView: $("lobby-view"),
    tableView: $("table-view"),
    feltTable: $("felt-table"),
    nicknameInput: $("nickname-input"),
    btnRandomName: $("btn-random-name"),
    roomCodeInput: $("room-code-input"),
    btnToggleAdvanced: $("btn-toggle-advanced"),
    advChevron: $("adv-chevron"),
    lobbyAdvancedSettings: $("lobby-advanced-settings"),
    cfgAnte: $("cfg-ante"),
    cfgMaxBet: $("cfg-max-bet"),
    cfgChips: $("cfg-chips"),
    cfgRounds: $("cfg-rounds"),
    cfgTurnTimeout: $("cfg-turn-timeout"),
    cfgAutoNext: $("cfg-auto-next"),
    cfgAiSpeed: $("cfg-ai-speed"),
    cfg235: $("cfg-235"),
    btnCreateRoom: $("btn-create-room"),
    btnJoinRoom: $("btn-join-room"),
    btnLobbyRules: $("btn-lobby-rules"),
    connBadge: $("conn-badge"),

    displayRoomCode: $("display-room-code"),
    btnCopyCode: $("btn-copy-code"),
    btnCopyLink: $("btn-copy-link"),
    inGameAiSpeed: $("in-game-ai-speed"),
    btnLedger: $("btn-ledger"),
    btnEditRules: $("btn-edit-rules"),
    btnAutoPlay: $("btn-auto-play"),
    btnAutoPlayLabel: $("btn-auto-play-label"),
    btnBossKey: $("btn-boss-key"),
    btnToggleLog: $("btn-toggle-log"),
    btnCloseSide: $("btn-close-side"),
    btnSound: $("btn-sound"),
    btnSoundLabel: $("btn-sound-label"),
    btnLobbyAudio: $("btn-lobby-audio"),
    lobbyAudioLabel: $("lobby-audio-label"),
    btnRules: $("btn-rules"),
    btnLeave: $("btn-leave"),
    btnMobileMore: $("btn-mobile-more"),
    mobileMoreMenu: $("mobile-more-menu"),
    mBtnCopyLink: $("m-btn-copy-link"),
    mBtnLedger: $("m-btn-ledger"),
    mBtnEditRules: $("m-btn-edit-rules"),
    mBtnAutoPlay: $("m-btn-auto-play"),
    mBtnAutoPlayLabel: $("m-btn-auto-play-label"),
    mBtnBossKey: $("m-btn-boss-key"),
    mAiSpeed: $("m-ai-speed"),
    mBtnSound: $("m-btn-sound"),
    mBtnSoundLabel: $("m-btn-sound-label"),
    mBtnRules: $("m-btn-rules"),
    mBtnLeave: $("m-btn-leave"),

    audioModal: $("audio-modal"),
    btnCloseAudio: $("btn-close-audio"),
    btnBgmToggle: $("btn-bgm-toggle"),
    bgmTrackSelect: $("bgm-track-select"),
    bgmVolumeSlider: $("bgm-volume-slider"),
    bgmVolumeVal: $("bgm-volume-val"),
    btnSfxToggle: $("btn-sfx-toggle"),
    sfxVolumeSlider: $("sfx-volume-slider"),
    sfxVolumeVal: $("sfx-volume-val"),

    opponentsLayer: $("opponents-layer"),
    tableChipsArena: $("table-chips-arena"),
    tableBottomHud: $("table-bottom-hud"),
    potDisplay: $("pot-display"),
    potAmount: $("pot-amount"),
    sidePotsBar: $("side-pots-bar"),
    roundDisplay: $("round-display"),
    stakeBlind: $("stake-blind"),
    stakeSeen: $("stake-seen"),
    yourTurnPill: $("your-turn-pill"),
    resultBanner: $("result-banner"),

    mySeatArea: $("my-seat-area"),
    myInfoRow: $("my-info-row"),
    myBubbleSlot: $("my-bubble-slot"),
    myChatSlot: $("my-chat-slot"),
    myReadyBadge: $("my-ready-badge"),
    myRoundBubble: $("my-round-bubble"),
    myOrderBadge: $("my-order-badge"),
    myNextBadge: $("my-next-badge"),
    myDealerBadge: $("my-dealer-badge"),
    myHostBadge: $("my-host-badge"),
    myAutoBadge: $("my-auto-badge"),
    myName: $("my-name"),
    myPkWinBadge: $("my-pk-win-badge"),
    myCardState: $("my-card-state"),
    myChips: $("my-chips"),
    myBetTotal: $("my-bet-total"),
    myCards: $("my-cards"),
    myHandBadge: $("my-hand-badge"),

    dockLobby: $("dock-lobby"),
    dockPlaying: $("dock-playing"),
    btnStartHand: $("btn-start-hand"),
    btnPauseAuto: $("btn-pause-auto"),
    btnRequestPause: $("btn-request-pause"),
    btnReady: $("btn-ready"),
    btnAddBot: $("btn-add-bot"),
    btnGrantChips: $("btn-grant-chips"),
    btnBorrowChips: $("btn-borrow-chips"),
    btnShowLastReveal: $("btn-show-last-reveal"),
    waitingHint: $("waiting-hint"),
    tableCenterHint: $("table-center-hint"),

    btnLook: $("btn-look"),
    btnFold: $("btn-fold"),
    btnCall: $("btn-call"),
    btnRaise: $("btn-raise"),
    btnPk: $("btn-pk"),

    popoverPanel: $("popover-panel"),
    popoverTitle: $("popover-title"),
    popoverBody: $("popover-body"),
    popoverClose: $("popover-close"),

    sidePanel: $("side-panel"),
    logList: $("log-list"),
    chatForm: $("chat-form"),
    chatInput: $("chat-input"),

    pkModal: $("pk-modal"),
    pkModalTitle: $("pk-modal-title"),
    pkLeftBox: $("pk-left-box"),
    pkLeftName: $("pk-left-name"),
    pkLeftCards: $("pk-left-cards"),
    pkLeftHand: $("pk-left-hand"),
    pkLeftStamp: $("pk-left-stamp"),
    pkRightBox: $("pk-right-box"),
    pkRightName: $("pk-right-name"),
    pkRightCards: $("pk-right-cards"),
    pkRightHand: $("pk-right-hand"),
    pkRightStamp: $("pk-right-stamp"),
    pkTieNote: $("pk-tie-note"),
    pkResultLine: $("pk-result-line"),
    btnClosePk: $("btn-close-pk"),

    showdownModal: $("showdown-modal"),
    showdownTitle: $("showdown-title"),
    showdownSubtitle: $("showdown-subtitle"),
    showdownSidePots: $("showdown-side-pots"),
    showdownList: $("showdown-list"),
    btnShowdownNext: $("btn-showdown-next"),
    btnCloseShowdown: $("btn-close-showdown"),

    infoModal: $("info-modal"),
    infoModalTitle: $("info-modal-title"),
    infoModalBody: $("info-modal-body"),
    btnCloseInfo: $("btn-close-info"),

    leaveModal: $("leave-modal"),
    leaveModalMsg: $("leave-modal-msg"),
    btnCancelLeave: $("btn-cancel-leave"),
    btnCancelLeaveX: $("btn-cancel-leave-x"),
    btnConfirmLeave: $("btn-confirm-leave"),

    ledgerModal: $("ledger-modal"),
    btnCloseLedger: $("btn-close-ledger"),
    ledgerSummary: $("ledger-summary"),
    ledgerTableBody: $("ledger-table-body"),
    ledgerIousSection: $("ledger-ious-section"),
    ledgerIousList: $("ledger-ious-list"),
    ledgerEventsSection: $("ledger-events-section"),
    ledgerEventsList: $("ledger-events-list"),

    roomRulesModal: $("room-rules-modal"),
    btnCloseRoomRules: $("btn-close-room-rules"),
    btnCancelRoomRules: $("btn-cancel-room-rules"),
    btnSaveRoomRules: $("btn-save-room-rules"),
    editAnte: $("edit-ante"),
    editMaxBet: $("edit-max-bet"),
    editMaxRounds: $("edit-max-rounds"),
    editTurnTimeout: $("edit-turn-timeout"),
    editAutoNext: $("edit-auto-next"),
    editAiSpeed: $("edit-ai-speed"),
    edit235: $("edit-235"),

    bossOverlay: $("boss-overlay"),
    bossSheetBody: $("boss-sheet-body"),
    btnExitBoss: $("btn-exit-boss"),
    bossHostingHint: $("boss-hosting-hint"),

    grantModal: $("grant-modal"),
    btnCloseGrant: $("btn-close-grant"),
    grantAmountInput: $("grant-amount-input"),
    btnCancelGrant: $("btn-cancel-grant"),
    btnConfirmGrant: $("btn-confirm-grant"),

    loanModal: $("loan-modal"),
    btnCloseLoan: $("btn-close-loan"),
    loanLendersList: $("loan-lenders-list"),
    loanAmountInput: $("loan-amount-input"),
    btnCancelLoan: $("btn-cancel-loan"),
    btnConfirmLoan: $("btn-confirm-loan"),

    loanIncomingModal: $("loan-incoming-modal"),
    loanIncomingMsg: $("loan-incoming-msg"),
    btnRejectLoan: $("btn-reject-loan"),
    btnAcceptLoan: $("btn-accept-loan"),

    rulesModal: $("rules-modal"),
    btnCloseRules: $("btn-close-rules"),
  };

  // ==================== 内置自定义下拉框 / 分段胶囊 UI ====================
  const customSelects = new Map();

  function closeAllCustomSelects(exceptWrap = null) {
    document.querySelectorAll(".cs-wrap.open").forEach((w) => {
      if (w === exceptWrap) return;
      w.classList.remove("open");
      const menu = w.querySelector(".cs-menu");
      if (menu) menu.classList.add("hidden");
      const trig = w.querySelector(".cs-trigger");
      if (trig) trig.setAttribute("aria-expanded", "false");
    });
  }

  function enhanceCustomSelect(selectEl, opts = {}) {
    if (!selectEl || customSelects.has(selectEl)) return;
    selectEl.classList.add("cs-native-hidden");

    if (opts.pills) {
      const pillsWrap = document.createElement("div");
      pillsWrap.className = "cs-pills";
      const buttons = [];
      Array.from(selectEl.options).forEach((opt) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cs-pill-btn";
        btn.textContent = opt.textContent;
        btn.dataset.value = opt.value;
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (selectEl.disabled) return;
          if (selectEl.value !== opt.value) {
            selectEl.value = opt.value;
            sync();
            selectEl.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
        pillsWrap.appendChild(btn);
        buttons.push(btn);
      });
      selectEl.insertAdjacentElement("afterend", pillsWrap);
      function sync() {
        buttons.forEach((b) => {
          b.classList.toggle("selected", b.dataset.value === selectEl.value);
          b.disabled = selectEl.disabled;
        });
      }
      customSelects.set(selectEl, sync);
      sync();
      return;
    }

    const wrap = document.createElement("div");
    wrap.className = "cs-wrap"
      + (opts.compact ? " cs-compact" : "")
      + (opts.openUp ? " cs-up" : "")
      + (opts.alignRight ? " cs-align-right" : "");

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "cs-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = `<span class="cs-value"></span><span class="cs-arrow">▾</span>`;

    const menu = document.createElement("div");
    menu.className = "cs-menu hidden";
    menu.setAttribute("role", "listbox");

    const optButtons = [];
    Array.from(selectEl.options).forEach((opt) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "cs-option";
      item.setAttribute("role", "option");
      item.dataset.value = opt.value;
      item.innerHTML = `<span>${escapeHtml(opt.textContent)}</span><span class="cs-check">✓</span>`;
      item.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (selectEl.disabled) return;
        const changed = selectEl.value !== opt.value;
        selectEl.value = opt.value;
        wrap.classList.remove("open");
        menu.classList.add("hidden");
        trigger.setAttribute("aria-expanded", "false");
        sync();
        if (changed) selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      });
      menu.appendChild(item);
      optButtons.push(item);
    });

    trigger.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (selectEl.disabled) return;
      const willOpen = !wrap.classList.contains("open");
      closeAllCustomSelects(wrap);
      wrap.classList.toggle("open", willOpen);
      menu.classList.toggle("hidden", !willOpen);
      trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });

    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    selectEl.insertAdjacentElement("afterend", wrap);

    function sync() {
      const selOpt = selectEl.options[selectEl.selectedIndex] || selectEl.options[0];
      const valSpan = trigger.querySelector(".cs-value");
      if (valSpan && selOpt) valSpan.textContent = selOpt.textContent;
      trigger.disabled = selectEl.disabled;
      if (selectEl.disabled && wrap.classList.contains("open")) {
        wrap.classList.remove("open");
        menu.classList.add("hidden");
        trigger.setAttribute("aria-expanded", "false");
      }
      optButtons.forEach((b) => {
        const isSel = b.dataset.value === selectEl.value;
        b.classList.toggle("selected", isSel);
        b.setAttribute("aria-selected", isSel ? "true" : "false");
      });
    }

    customSelects.set(selectEl, sync);
    sync();
  }

  function syncCustomSelect(selectEl) {
    const fn = customSelects.get(selectEl);
    if (fn) fn();
  }

  function initCustomSelects() {
    enhanceCustomSelect(els.cfgAnte);
    enhanceCustomSelect(els.cfgMaxBet, { alignRight: true });
    enhanceCustomSelect(els.cfgChips);
    enhanceCustomSelect(els.cfgRounds, { alignRight: true });
    enhanceCustomSelect(els.cfgTurnTimeout);
    enhanceCustomSelect(els.cfgAutoNext);
    enhanceCustomSelect(els.cfgAiSpeed);
    enhanceCustomSelect(els.inGameAiSpeed, { compact: true });
    enhanceCustomSelect(els.mAiSpeed, { pills: true });
    enhanceCustomSelect(els.bgmTrackSelect);

    document.addEventListener("click", () => closeAllCustomSelects());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeAllCustomSelects();
    });
  }

  // ==================== 真实筹码拆分与牌桌堆叠引擎 ====================
  const DENOMS = [200, 100, 50, 20, 10, 5];

  function splitAmountToChips(amount, maxTokens = 6) {
    const out = [];
    let rem = Math.max(0, Math.floor(amount));
    for (const d of DENOMS) {
      while (rem >= d && out.length < maxTokens) {
        out.push(d);
        rem -= d;
      }
    }
    if (out.length === 0 && amount > 0) out.push(5);
    return out;
  }

  function createChipDom(denom, extraClass = "") {
    const el = document.createElement("div");
    el.className = `casino-chip chip-${denom} ${extraClass}`.trim();
    el.textContent = denom;
    return el;
  }

  function clearTableChips() {
    els.tableChipsArena.innerHTML = "";
    state.tableChipCount = 0;
    state.tableChipsHand = 0;
  }

  function addChipToTablePile(denom, coords = null) {
    // 超过 44 枚时移除最早的一枚，保持桌面上厚实又不卡顿
    if (els.tableChipsArena.children.length >= 44) {
      els.tableChipsArena.firstElementChild.remove();
    }
    const chip = createChipDom(denom, "table-chip-token");
    const leftPct = coords ? coords.leftPct : (20 + Math.random() * 60);
    const topPct = coords ? coords.topPct : (20 + Math.random() * 60);
    const rot = coords ? coords.rot : Math.round((Math.random() - 0.5) * 44);
    chip.style.left = `${leftPct}%`;
    chip.style.top = `${topPct}%`;
    chip.style.setProperty("--rot", `${rot}deg`);
    els.tableChipsArena.appendChild(chip);
    state.tableChipCount += 1;
  }

  // 将玩家投入的筹码从其座位真实抛入桌中央筹码池，精确落点无缝衔接（零闪烁）
  function tossChipsToTable(playerId, amount, maxTokens = 5) {
    const denoms = splitAmountToChips(amount, maxTokens);
    const srcEl = findSeatElement(playerId);
    const dstRect = els.tableChipsArena.getBoundingClientRect();

    if (!srcEl || !dstRect.width) {
      denoms.forEach((d) => addChipToTablePile(d));
      return;
    }

    const sRect = srcEl.getBoundingClientRect();
    const startX = sRect.left + sRect.width / 2;
    const startY = sRect.top + sRect.height / 2;

    denoms.forEach((denom, i) => {
      const leftPct = 20 + Math.random() * 60;
      const topPct = 20 + Math.random() * 60;
      const finalRot = Math.round((Math.random() - 0.5) * 44);
      const landX = dstRect.left + dstRect.width * (leftPct / 100);
      const landY = dstRect.top + dstRect.height * (topPct / 100);

      const chip = createChipDom(denom, "flying-chip");
      chip.style.left = `${startX + (Math.random() - 0.5) * 16}px`;
      chip.style.top = `${startY + (Math.random() - 0.5) * 12}px`;
      (els.chipFxLayer || els.fxLayer).appendChild(chip);

      setTimeout(() => {
        chip.style.left = `${landX}px`;
        chip.style.top = `${landY}px`;
        chip.style.transform = `translate(-50%, -50%) scale(1) rotate(${finalRot + 360}deg)`;
      }, 24 + i * 55);

      setTimeout(() => {
        addChipToTablePile(denom, { leftPct, topPct, rot: finalRot });
        chip.remove();
      }, 555 + i * 55);
    });

    els.potDisplay.classList.remove("pot-bump");
    void els.potDisplay.offsetWidth;
    els.potDisplay.classList.add("pot-bump");
  }

  // 局末结算：将牌桌上所有筹码集体飞向赢家座位！
  function sweepTableChipsToWinners(winners) {
    if (!winners || !winners.length) return;
    const existing = Array.from(els.tableChipsArena.children);
    const arenaRect = els.tableChipsArena.getBoundingClientRect();

    // 若因断线重连桌上没筹码，补生成一批用于收米动画
    const flyingList = existing.length
      ? existing.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            denom: Number(el.textContent) || 10,
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
          };
        })
      : splitAmountToChips(winners[0].won || 50, 12).map((d) => ({
          denom: d,
          x: arenaRect.left + arenaRect.width * (0.3 + Math.random() * 0.4),
          y: arenaRect.top + arenaRect.height * (0.3 + Math.random() * 0.4),
        }));

    clearTableChips();

    flyingList.forEach((item, idx) => {
      const targetWinner = winners[idx % winners.length];
      const dstEl = findSeatElement(targetWinner.player_id);
      if (!dstEl) return;
      const dRect = dstEl.getBoundingClientRect();
      const chip = createChipDom(item.denom, "flying-chip sweep-win");
      chip.style.left = `${item.x}px`;
      chip.style.top = `${item.y}px`;
      (els.chipFxLayer || els.fxLayer).appendChild(chip);

      setTimeout(() => {
        chip.style.left = `${dRect.left + dRect.width / 2 + (Math.random() - 0.5) * 24}px`;
        chip.style.top = `${dRect.top + dRect.height / 2 + (Math.random() - 0.5) * 14}px`;
        chip.style.transform = "translate(-50%, -50%) scale(0.6)";
        chip.style.opacity = "0.25";
      }, 30 + idx * 22);

      setTimeout(() => chip.remove(), 780 + idx * 22);
    });

    // 赢家座位金光爆发 + 浮动加分
    winners.forEach((w) => {
      const dstEl = findSeatElement(w.player_id);
      if (!dstEl) return;
      dstEl.classList.add("seat-win-glow");
      setTimeout(() => dstEl.classList.remove("seat-win-glow"), 1700);
      const r = dstEl.getBoundingClientRect();
      const gainEl = document.createElement("div");
      gainEl.className = "win-gain-float";
      gainEl.textContent = `+${w.won}`;
      gainEl.style.left = `${r.left + r.width / 2}px`;
      gainEl.style.top = `${r.top + 16}px`;
      els.fxLayer.appendChild(gainEl);
      setTimeout(() => gainEl.remove(), 1550);
    });
  }

  // ==================== 工具与分级特效函数 ====================
  function showToast(msg, isError = false) {
    if (isError) sfx.error();
    const div = document.createElement("div");
    div.className = "toast" + (isError ? " error" : "");
    div.textContent = msg;
    els.toastContainer.appendChild(div);
    setTimeout(() => div.remove(), 2600);
  }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast(okMsg)).catch(() => fallbackCopy(text, okMsg));
    } else {
      fallbackCopy(text, okMsg);
    }
  }

  function fallbackCopy(text, okMsg) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast(okMsg);
    } catch {
      showToast("复制失败，请手动复制：" + text, true);
    }
    ta.remove();
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function findSeatElement(playerId) {
    if (state.room && playerId === state.room.me) return els.mySeatArea;
    return els.opponentsLayer.querySelector(`[data-player-id="${playerId}"]`);
  }

  function spawnSeatShockwave(playerId, waveClass) {
    const seat = findSeatElement(playerId);
    if (!seat) return;
    const r = seat.getBoundingClientRect();
    const ring = document.createElement("div");
    ring.className = `seat-shockwave ${waveClass}`;
    ring.style.left = `${r.left + r.width / 2}px`;
    ring.style.top = `${r.top + r.height / 2}px`;
    els.fxLayer.appendChild(ring);
    setTimeout(() => ring.remove(), 700);
  }

  function playFoldCardsToss(playerId) {
    const seat = findSeatElement(playerId);
    if (!seat) return;
    const r = seat.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    for (let i = 0; i < 3; i++) {
      const c = document.createElement("div");
      c.className = "fold-flying-card";
      c.style.left = `${cx + (i - 1) * 10}px`;
      c.style.top = `${cy}px`;
      els.fxLayer.appendChild(c);
      setTimeout(() => {
        c.style.left = `${cx + (i - 1) * 28}px`;
        c.style.top = `${cy + (playerId === state.room?.me ? -65 : 65)}px`;
        c.style.transform = `translate(-50%, -50%) rotate(${(i - 1) * 24 + 18}deg) scale(0.7)`;
        c.style.opacity = "0";
      }, 20 + i * 45);
      setTimeout(() => c.remove(), 520 + i * 45);
    }
  }

  function flashScreenVignette(cls) {
    els.screenVignette.className = "screen-vignette";
    void els.screenVignette.offsetWidth;
    els.screenVignette.classList.add(cls);
  }

  function shakeTable() {
    els.feltTable.classList.remove("table-shake");
    void els.feltTable.offsetWidth;
    els.feltTable.classList.add("table-shake");
  }

  function showActionPlaque(actorName, mainText, styleClass, durationMs = 2250) {
    if (state.plaqueTimer) {
      clearTimeout(state.plaqueTimer);
      state.plaqueTimer = null;
    }
    els.actionCalloutLayer.innerHTML = "";
    const div = document.createElement("div");
    div.className = `action-plaque ${styleClass}`;
    div.innerHTML = `
      <span class="plaque-actor">${escapeHtml(actorName)}</span>
      <span class="plaque-main">${escapeHtml(mainText)}</span>
    `;
    els.actionCalloutLayer.appendChild(div);
    state.plaqueTimer = setTimeout(() => {
      div.remove();
      state.plaqueTimer = null;
    }, durationMs);
  }

  function pulseSeat(playerId) {
    const seat = findSeatElement(playerId);
    if (!seat) return;
    seat.classList.remove("seat-act-pop");
    void seat.offsetWidth;
    seat.classList.add("seat-act-pop");
  }

  // 分层级动作编排（每个操作有截然不同的动画、量级、停留时长与音效；角色上方常驻本回合行动小气泡）
  function playTieredActionFX(ev) {
    const { player_id: pid, player_name: name, action_type: type, label, amount } = ev;
    const seat = findSeatElement(pid);
    pulseSeat(pid);

    if (type === "blind_call") {
      showActionPlaque(name, label, "plaque-blind-call", 2200);
      spawnSeatShockwave(pid, "wave-cyan");
      sfx.blindCall();
      if (amount > 0) tossChipsToTable(pid, amount, 3);
    } else if (type === "seen_call" || type === "call") {
      showActionPlaque(name, label, "plaque-seen-call", 2250);
      spawnSeatShockwave(pid, "wave-green");
      sfx.seenCall();
      if (amount > 0) tossChipsToTable(pid, amount, 4);
    } else if (type === "look") {
      showActionPlaque(name, "👀 看牌", "plaque-look", 2150);
      if (seat) {
        seat.classList.add("seat-look-glow");
        setTimeout(() => seat.classList.remove("seat-look-glow"), 950);
      }
      sfx.look();
    } else if (type === "raise" || type === "blind_raise") {
      const icon = type === "blind_raise" ? "⚡ " : "🔥 ";
      showActionPlaque(name, icon + label + "！", "plaque-raise", 2500);
      spawnSeatShockwave(pid, "wave-gold");
      flashScreenVignette("flash-raise");
      sfx.raise();
      if (amount > 0) tossChipsToTable(pid, amount, 6);
    } else if (type === "all_in") {
      showActionPlaque(name, `💥 全压 ${amount}！`, "plaque-allin", 2800);
      spawnSeatShockwave(pid, "wave-fire");
      flashScreenVignette("flash-allin");
      shakeTable();
      sfx.allIn();
      if (amount > 0) tossChipsToTable(pid, amount, 10);
    } else if (type === "fold") {
      showActionPlaque(name, "弃牌 ✕", "plaque-fold", 2100);
      playFoldCardsToss(pid);
      sfx.fold();
    } else if (type === "pk") {
      if (amount > 0) tossChipsToTable(pid, amount, 4);
    }
  }

  function clearPkBeamNodes() {
    state.pkBeamNodes.forEach((n) => { try { n.remove(); } catch {} });
    state.pkBeamNodes = [];
    els.fxLayer.querySelectorAll(".pk-beam-svg, .pk-flying-sword, .pk-lock-ring").forEach((n) => n.remove());
  }

  // 比牌指向光束动画（确保无论如何都会自动清理，绝不残留）
  function playPkTargetingBeam(initiatorId, targetId, initiatorName, targetName, onDone) {
    clearPkBeamNodes();
    const srcEl = findSeatElement(initiatorId);
    const dstEl = findSeatElement(targetId);
    showActionPlaque(`${initiatorName} ➔ ${targetName}`, "⚔️ 发起比牌！", "plaque-pk", 2350);
    sfx.pkBeam();

    if (srcEl && dstEl) {
      const sRect = srcEl.getBoundingClientRect();
      const dRect = dstEl.getBoundingClientRect();
      const x1 = sRect.left + sRect.width / 2;
      const y1 = sRect.top + sRect.height / 2;
      const x2 = dRect.left + dRect.width / 2;
      const y2 = dRect.top + dRect.height / 2;

      const svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("class", "pk-beam-svg");
      svg.innerHTML = `
        <defs>
          <linearGradient id="pkBeamGrad" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#f4c954" />
            <stop offset="50%" stop-color="#c864ff" />
            <stop offset="100%" stop-color="#ff5e7e" />
          </linearGradient>
        </defs>
        <line class="pk-beam-line" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" />
      `;
      els.fxLayer.appendChild(svg);

      const sword = document.createElement("div");
      sword.className = "pk-flying-sword";
      sword.textContent = "⚔️";
      sword.style.left = `${x1}px`;
      sword.style.top = `${y1}px`;
      els.fxLayer.appendChild(sword);

      const ring1 = document.createElement("div");
      ring1.className = "pk-lock-ring";
      ring1.style.left = `${x1}px`;
      ring1.style.top = `${y1}px`;
      els.fxLayer.appendChild(ring1);

      const ring2 = document.createElement("div");
      ring2.className = "pk-lock-ring";
      ring2.style.left = `${x2}px`;
      ring2.style.top = `${y2}px`;
      ring2.style.animationDelay = "0.22s";
      els.fxLayer.appendChild(ring2);

      const nodes = [svg, sword, ring1, ring2];
      state.pkBeamNodes.push(...nodes);
      // 独立兜底清理：即使定时器被中途取消，1.4秒后也强制销毁，杜绝连线残留
      setTimeout(() => nodes.forEach((n) => n.remove()), 1400);

      requestAnimationFrame(() => {
        sword.style.left = `${x2}px`;
        sword.style.top = `${y2}px`;
        sword.style.transform = "translate(-50%, -50%) scale(1.35) rotate(18deg)";
      });

      const t = setTimeout(() => {
        clearPkBeamNodes();
        onDone();
      }, 900);
      state.pkTimers.push(t);
    } else {
      const t = setTimeout(() => {
        clearPkBeamNodes();
        onDone();
      }, 500);
      state.pkTimers.push(t);
    }
  }

  function spawnConfetti(count = 42, originX = null, originY = null, spreadX = 460) {
    const colors = ["#f4c954", "#ff5e7e", "#3ba3e8", "#2ecc71", "#c864ff", "#fff2b2"];
    const cx = originX ?? window.innerWidth / 2;
    const cy = originY ?? window.innerHeight * 0.34;
    for (let i = 0; i < count; i++) {
      const el = document.createElement("div");
      el.className = "confetti-piece";
      el.style.left = `${cx + (Math.random() - 0.5) * 120}px`;
      el.style.top = `${cy + (Math.random() - 0.5) * 40}px`;
      el.style.background = colors[i % colors.length];
      el.style.setProperty("--dx", `${(Math.random() - 0.5) * spreadX}px`);
      el.style.setProperty("--dy", `${120 + Math.random() * 360}px`);
      el.style.setProperty("--rot", `${(Math.random() - 0.5) * 980}deg`);
      el.style.setProperty("--dur", `${1.2 + Math.random() * 1.0}s`);
      els.fxLayer.appendChild(el);
      setTimeout(() => el.remove(), 2400);
    }
  }

  function spawnFireworkBurst(cx, cy, colors, sparkCount = 26, radius = 150) {
    const ring = document.createElement("div");
    ring.className = "fw-ring";
    ring.style.left = `${cx}px`;
    ring.style.top = `${cy}px`;
    ring.style.setProperty("--ring-color", colors[0]);
    els.fxLayer.appendChild(ring);
    setTimeout(() => ring.remove(), 920);

    for (let i = 0; i < sparkCount; i++) {
      const angle = (Math.PI * 2 * i) / sparkCount + (Math.random() - 0.5) * 0.18;
      const dist = radius * (0.45 + Math.random() * 0.65);
      const sp = document.createElement("div");
      sp.className = "fw-spark";
      const c = colors[i % colors.length];
      sp.style.left = `${cx}px`;
      sp.style.top = `${cy}px`;
      sp.style.color = c;
      sp.style.background = c;
      sp.style.setProperty("--dx", `${Math.cos(angle) * dist}px`);
      sp.style.setProperty("--dy", `${Math.sin(angle) * dist + 28}px`);
      sp.style.setProperty("--dur", `${0.85 + Math.random() * 0.5}s`);
      els.fxLayer.appendChild(sp);
      setTimeout(() => sp.remove(), 1450);
    }
  }

  function spawnStarShower(count = 16, icons = ["✨", "⭐", "🌟"]) {
    const w = window.innerWidth;
    const h = window.innerHeight;
    for (let i = 0; i < count; i++) {
      const el = document.createElement("div");
      el.className = "fw-star";
      el.textContent = icons[i % icons.length];
      el.style.left = `${w * (0.08 + Math.random() * 0.84)}px`;
      el.style.top = `${Math.random() * 60}px`;
      el.style.setProperty("--sz", `${15 + Math.round(Math.random() * 14)}px`);
      el.style.setProperty("--dx1", `${(Math.random() - 0.5) * 60}px`);
      el.style.setProperty("--dx2", `${(Math.random() - 0.5) * 180}px`);
      el.style.setProperty("--dy", `${h * (0.58 + Math.random() * 0.32)}px`);
      el.style.setProperty("--dur", `${1.7 + Math.random() * 1.1}s`);
      setTimeout(() => {
        els.fxLayer.appendChild(el);
        setTimeout(() => el.remove(), 2900);
      }, i * 55);
    }
  }

  // 顺子及以上大牌分级礼花特效（3=顺子, 4=金花, 5=顺金, 6=豹子）
  function triggerBigHandCelebration(level, handName, anchorEl = null) {
    if (!level || level < 3) return;
    const tier = Math.min(6, Math.max(3, Number(level)));
    const w = window.innerWidth;
    const h = window.innerHeight;

    // 计算特效基准点：自己看牌时以手牌正上方居中为锚点；比牌弹窗时以弹窗中上方为锚点
    let cx = w * 0.5;
    let bannerY = h * 0.22;
    let burstY = h * 0.30;
    if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
      const rect = anchorEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        cx = Math.max(116, Math.min(w - 116, rect.left + rect.width / 2));
        bannerY = Math.max(76, Math.min(h - 140, rect.top - 48));
        burstY = Math.max(96, Math.min(h - 110, rect.top - 10));
      }
    }
    const spreadL = Math.max(56, cx - Math.min(180, w * 0.22));
    const spreadR = Math.min(w - 56, cx + Math.min(180, w * 0.22));

    const presets = {
      3: { kicker: "GOOD HAND", title: `✨ ${handName || "顺子"}！`, dur: 2300, img: null },
      4: { kicker: "FLUSH", title: `💐 ${handName || "金花"}！`, dur: 2650, img: "/assets/banners/jinhua.png" },
      5: { kicker: "STRAIGHT FLUSH", title: `🌟 ${handName || "顺金"}降临！`, dur: 3000, img: "/assets/banners/shunjin.png" },
      6: { kicker: "JACKPOT · THREE OF A KIND", title: `👑 惊天${handName || "豹子"}！`, dur: 3400, img: "/assets/banners/baozi.png" },
      235: { kicker: "UPSET", title: "🔥 235 杀豹子！", dur: 3300, img: "/assets/banners/kill235.png" },
    };
    const isKill235 = Number(level) === 235;
    const cfg = isKill235 ? presets[235] : presets[tier];

    els.fxLayer.querySelectorAll(".big-hand-banner").forEach((n) => n.remove());
    const banner = document.createElement("div");
    banner.className = `big-hand-banner tier-${isKill235 ? 6 : tier}${cfg.img ? " has-banner-img" : ""}`;
    banner.style.left = `${cx}px`;
    banner.style.top = `${bannerY}px`;
    banner.style.setProperty("--banner-dur", `${cfg.dur}ms`);
    banner.innerHTML = cfg.img
      ? `<img class="big-hand-banner-img" src="${cfg.img}" alt="${escapeHtml(handName || cfg.title)}" draggable="false" />`
      : `<span class="bh-kicker">${cfg.kicker}</span><span class="bh-title">${escapeHtml(cfg.title)}</span>`;
    els.fxLayer.appendChild(banner);
    setTimeout(() => banner.remove(), cfg.dur + 80);

    sfx.bigHandFanfare(tier);

    if (tier === 3) {
      spawnFireworkBurst(cx, burstY, ["#4be1ec", "#f4c954", "#a7f3ff", "#ffffff"], 44, 175);
      setTimeout(() => spawnFireworkBurst(spreadL, Math.max(84, burstY - 26), ["#f4c954", "#4be1ec", "#fff2b2"], 32, 145), 160);
      setTimeout(() => spawnFireworkBurst(spreadR, Math.max(84, burstY - 26), ["#a7f3ff", "#f4c954", "#4be1ec"], 32, 145), 280);
      spawnConfetti(56, cx, bannerY, 520);
      setTimeout(() => spawnConfetti(36, cx, burstY, 460), 220);
    } else if (tier === 4) {
      flashScreenVignette("flash-bighand-4");
      spawnFireworkBurst(cx, burstY, ["#2ecc71", "#f4c954", "#a8ffce", "#fff2b2"], 48, 190);
      setTimeout(() => spawnFireworkBurst(spreadL, Math.max(80, burstY - 30), ["#2ecc71", "#f4c954", "#a8ffce"], 42, 175), 150);
      setTimeout(() => spawnFireworkBurst(spreadR, Math.max(80, burstY - 30), ["#f4c954", "#4be1ec", "#fff2b2"], 42, 175), 300);
      setTimeout(() => spawnFireworkBurst(cx, Math.max(72, burstY - 60), ["#ffe680", "#2ecc71", "#ffffff"], 44, 185), 480);
      spawnConfetti(68, spreadL, bannerY, 520);
      setTimeout(() => spawnConfetti(68, spreadR, bannerY, 520), 180);
      spawnStarShower(16, ["✨", "🌟", "💐"]);
    } else if (tier === 5) {
      flashScreenVignette("flash-bighand-5");
      spawnFireworkBurst(cx, burstY, ["#f4c954", "#c864ff", "#ff6b9d", "#ffffff"], 56, 210);
      setTimeout(() => spawnFireworkBurst(spreadL, Math.max(80, burstY - 24), ["#c864ff", "#4be1ec", "#fff2b2"], 46, 185), 180);
      setTimeout(() => spawnFireworkBurst(spreadR, Math.max(80, burstY - 24), ["#ff6b9d", "#f4c954", "#e2b4ff"], 46, 185), 340);
      setTimeout(() => spawnFireworkBurst(cx, Math.max(70, burstY - 68), ["#ffe680", "#c864ff", "#ff6b9d"], 52, 200), 540);
      setTimeout(() => spawnFireworkBurst(spreadL, Math.max(96, burstY + 12), ["#4be1ec", "#f4c954", "#ffffff"], 42, 170), 720);
      spawnConfetti(84, cx, bannerY, 640);
      setTimeout(() => spawnConfetti(76, cx, burstY, 600), 300);
      spawnStarShower(26, ["✨", "🌟", "💎"]);
    } else {
      flashScreenVignette("flash-bighand-6");
      shakeTable();
      const bursts = [
        { x: cx, y: burstY, delay: 0, colors: ["#ffe680", "#ff5e7e", "#f4c954", "#ffffff"], n: 64, r: 230 },
        { x: spreadL, y: Math.max(84, burstY - 20), delay: 160, colors: ["#c864ff", "#ffe680", "#4be1ec"], n: 54, r: 205 },
        { x: spreadR, y: Math.max(84, burstY - 20), delay: 320, colors: ["#ff5e7e", "#2ecc71", "#ffe680"], n: 54, r: 205 },
        { x: cx, y: Math.max(68, burstY - 72), delay: 500, colors: ["#f4c954", "#fff7cc", "#ff8f3f"], n: 58, r: 215 },
        { x: w * 0.22, y: h * 0.28, delay: 680, colors: ["#ffe680", "#ff5e7e", "#c864ff"], n: 52, r: 200 },
        { x: w * 0.78, y: h * 0.28, delay: 840, colors: ["#4be1ec", "#ffe680", "#ff5e7e"], n: 52, r: 200 },
        { x: cx, y: burstY, delay: 1020, colors: ["#fff7cc", "#f4c954", "#ff5e7e"], n: 60, r: 225 },
      ];
      bursts.forEach((b) => {
        setTimeout(() => spawnFireworkBurst(b.x, b.y, b.colors, b.n, b.r), b.delay);
      });
      spawnConfetti(90, cx, bannerY, 740);
      setTimeout(() => spawnConfetti(70, spreadL, burstY, 620), 260);
      setTimeout(() => spawnConfetti(70, spreadR, burstY, 620), 540);
      spawnStarShower(36, ["👑", "✨", "🌟", "🎆"]);
    }
  }

  const RANDOM_NICKNAMES = [
    "摸鱼发哥", "带薪赌神", "工位阿星", "茶水间十三妹", "会议室老千",
    "准点下班侠", "午休炸王", "全押小天才", "带薪憋大招", "顺子收割机",
    "暗注摸鱼王", "咖啡续命局", "周五快乐人", "豹子绝缘体", "工牌战神",
    "偷闲赌圣", "摸鱼小财神", "加注不眨眼", "闷牌老司机", "下班倒计时",
    "薪水保卫战", "金花锦鲤", "丝滑弃牌王", "摸鱼首席官", "工位大赢家",
    "PPT赌侠", "带薪冲浪手", "稳健小富豪", "发牌手克星", "划水高进"
  ];

  function rollRandomNickname() {
    const current = els.nicknameInput.value.trim();
    const pool = RANDOM_NICKNAMES.filter((n) => n !== current);
    const picked = pool[Math.floor(Math.random() * pool.length)] || RANDOM_NICKNAMES[0];
    els.nicknameInput.value = picked;
    state.playerName = picked;
    localStorage.setItem("zjh_player_name", picked);
    sfx.uiClick();
    if (els.btnRandomName) {
      els.btnRandomName.classList.remove("rolling");
      void els.btnRandomName.offsetWidth;
      els.btnRandomName.classList.add("rolling");
    }
  }

  function showSeatBubble(playerId, text, variant = "") {
    const isMe = Boolean(state.room && playerId === state.room.me);
    const seat = isMe ? els.mySeatArea : findSeatElement(playerId);
    pulseSeat(playerId);

    // 使用全局最顶层 fxLayer 固定定位渲染，避免被顶栏遮挡或被牌桌区域裁切
    if (els.fxLayer && seat) {
      const rect = seat.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const div = document.createElement("div");
        div.className = "float-bubble floating-fixed" + (variant ? " " + variant : "");
        div.dataset.playerId = String(playerId);
        div.textContent = text;
        div.style.left = `${rect.left + rect.width / 2}px`;
        div.style.top = "-9999px";
        els.fxLayer.appendChild(div);

        const bw = div.offsetWidth || 120;
        const bh = div.offsetHeight || 28;
        const minCx = bw / 2 + 8;
        const maxCx = Math.max(minCx, window.innerWidth - bw / 2 - 8);
        const cx = Math.min(maxCx, Math.max(minCx, rect.left + rect.width / 2));
        const topY = Math.max(8, rect.top - bh - 6);

        // 若同一玩家已有展示中的气泡，旧气泡轻微上移避免重叠
        els.fxLayer.querySelectorAll(`.float-bubble.floating-fixed[data-player-id="${CSS.escape(String(playerId))}"]`).forEach((old) => {
          if (old === div) return;
          const prevTop = parseFloat(old.style.top) || topY;
          old.style.top = `${Math.max(4, prevTop - bh - 6)}px`;
        });

        div.style.left = `${cx}px`;
        div.style.top = `${topY}px`;
        setTimeout(() => div.remove(), variant === "chat-bubble" ? 3300 : 2200);
        return;
      }
    }

    // 兜底：若座位尚未测量出尺寸，回退到槽位内渲染
    let slot = null;
    if (isMe) {
      slot = els.myChatSlot || els.myBubbleSlot;
    } else if (seat) {
      slot = seat.querySelector(".seat-chat-slot") || seat.querySelector(".seat-bubble-slot");
    }
    if (!slot) return;
    const div = document.createElement("div");
    div.className = "float-bubble" + (variant ? " " + variant : "");
    div.textContent = text;
    slot.appendChild(div);
    setTimeout(() => div.remove(), variant === "chat-bubble" ? 3300 : 2200);
  }

  function switchTab(tabName) {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("panel-create").classList.toggle("active", tabName === "create");
    $("panel-join").classList.toggle("active", tabName === "join");
  }

  function getNickname() {
    const name = els.nicknameInput.value.trim();
    if (!name) {
      showToast("请先输入你的昵称", true);
      els.nicknameInput.focus();
      return null;
    }
    state.playerName = name;
    localStorage.setItem("zjh_player_name", name);
    return name;
  }

  // ==================== WebSocket 连接 ====================
  let reconnectTimer = null;

  function connectWS() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onopen = () => {
      state.connected = true;
      els.connBadge.textContent = "已连接";
      els.connBadge.className = "conn-badge online";

      if (state.roomCode && state.playerId) {
        sendWS({
          type: "join_room",
          room_code: state.roomCode,
          player_id: state.playerId,
          name: state.playerName || "玩家",
        });
      }
    };

    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      handleServerMessage(msg);
    };

    ws.onclose = () => {
      state.connected = false;
      els.connBadge.textContent = "连接断开，正在重连...";
      els.connBadge.className = "conn-badge offline";
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectWS, 1800);
    };

    ws.onerror = () => ws.close();
  }

  function sendWS(payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showToast("尚未连接到服务器，请稍候...", true);
      return false;
    }
    state.ws.send(JSON.stringify(payload));
    return true;
  }

  function handleServerMessage(msg) {
    if (msg.type === "error") {
      showToast(msg.message || "操作失败", true);
      if (msg.message && msg.message.includes("未找到房间")) clearRoomSession();
      return;
    }

    if (msg.type === "joined") {
      state.roomCode = msg.room_code;
      state.playerId = msg.player_id;
      sessionStorage.setItem("zjh_room_code", state.roomCode);
      sessionStorage.setItem("zjh_player_id", state.playerId);
      const url = new URL(location.href);
      url.searchParams.set("room", state.roomCode);
      history.replaceState({}, "", url.toString());
      els.lobbyView.classList.add("hidden");
      els.tableView.classList.remove("hidden");
      return;
    }

    if (msg.type === "left") {
      clearRoomSession();
      clearTableChips();
      stopTurnCountdown();
      state.lastChatId = null;
      state.lastGrantCount = null;
      state.lastLedgerEventId = null;
      state.lastNotifiedLoanId = null;
      state.lastPkId = null;
      state.pkRevealPending = false;
      state.latestRoomAfterPk = null;
      state.lastRenderedRoom = null;
      els.tableView.classList.add("hidden");
      els.lobbyView.classList.remove("hidden");
      closePopover();
      closePkModal();
      closeShowdownModal();
      closeInfoModal();
      closeLeaveModal();
      closeLedgerModal();
      closeGrantModal();
      closeLoanModal();
      closeLoanIncomingModal();
      return;
    }

    if (msg.type === "state") {
      state.room = msg.data;
      renderRoom(state.room);
    }
  }

  function clearRoomSession() {
    state.roomCode = "";
    state.room = null;
    sessionStorage.removeItem("zjh_room_code");
    const url = new URL(location.href);
    url.searchParams.delete("room");
    history.replaceState({}, "", url.toString());
  }

  // ==================== 扑克牌渲染 ====================
  function createCardEl(card, animMode = "", idx = 0) {
    const div = document.createElement("div");
    if (!card) {
      div.className = "playing-card back" + (animMode === "deal" ? " anim-deal" : "");
      if (animMode === "deal") div.style.setProperty("--deal-delay", `${idx * 75}ms`);
      return div;
    }
    const isRed = card.suit === "hearts" || card.suit === "diamonds";
    const color = isRed ? "red" : "black";
    const rankSrc = `/assets/ranks/${color}_${encodeURIComponent(card.label)}.png`;
    const suitSrc = `/assets/suits/${color}_${card.suit}.png`;
    div.className = "playing-card" + (isRed ? " red" : "") + (animMode === "flip" ? " anim-flip" : (animMode === "deal" ? " anim-deal" : ""));
    if (animMode === "flip") div.style.setProperty("--flip-delay", `${idx * 110}ms`);
    if (animMode === "deal") div.style.setProperty("--deal-delay", `${idx * 75}ms`);
    div.innerHTML = `
      <div class="card-corner">
        <img class="card-rank-img" src="${rankSrc}" alt="${escapeHtml(card.label)}" draggable="false" />
        <img class="card-suit-img" src="${suitSrc}" alt="${escapeHtml(card.symbol)}" draggable="false" />
      </div>
      <div class="card-center-suit">
        <img class="card-center-suit-img" src="${suitSrc}" alt="" aria-hidden="true" draggable="false" />
      </div>
    `;
    return div;
  }

  function renderCards(container, cards, { mini = false, animMode = "" } = {}) {
    container.innerHTML = "";
    container.classList.add("cards-hand");
    container.classList.toggle("mini", !!mini);
    container.classList.toggle("my-hand", !mini);
    if (!cards || !cards.length) return;
    cards.forEach((c, idx) => container.appendChild(createCardEl(c, animMode, idx)));
  }

  function getStatusInfo(p, roomStatus, handNumber = 0) {
    if (roomStatus !== "playing") {
      if (p.is_busted) return { text: "筹码不足 · 观战", cls: "is-busted", overlay: false };
      if (handNumber > 0) return { text: "等待下一局", cls: "waiting", overlay: false };
      if (p.is_host) return { text: "房主就绪", cls: "is-ready", overlay: false };
      if (p.ready) return { text: "✓ 已准备", cls: "is-ready", overlay: false };
      return { text: "未准备", cls: "waiting", overlay: false };
    }
    if (!p.in_hand) return { text: p.is_busted ? "筹码不足 · 观战" : "观战中", cls: p.is_busted ? "is-busted" : "waiting", overlay: false };
    if (p.folded) return { text: "✕ 已弃牌", cls: "folded", overlay: true };
    if (p.eliminated) return { text: "⚔️ 出局", cls: "folded", overlay: true };
    if (p.all_in) return { text: "🔥 全压", cls: "allin", overlay: true };
    if (p.has_seen) return { text: "👀 已看牌", cls: "seen", overlay: true };
    return { text: "🙈 闷牌中", cls: "blind", overlay: true };
  }

  function getLobbyReadyBadge(p, roomStatus, handNumber = 0, isSelf = false) {
    if (roomStatus === "playing") return null;
    if (handNumber > 0) {
      return p.is_busted ? { text: "💸 筹码不足", cls: "is-busted" } : null;
    }
    if (!isSelf) return null;
    if (p.is_busted) return { text: "💸 筹码不足", cls: "is-busted" };
    if (p.is_host) return null;
    if (p.ready) return { text: "✓ 已准备", cls: "is-ready" };
    return { text: "⏳ 未准备", cls: "is-unready" };
  }

  function getRoundBubbleClass(text) {
    if (!text) return "";
    if (/全压|加注|闷加/.test(text)) return "act-raise";
    if (/弃牌|淘汰|超时/.test(text)) return "act-fold";
    if (/比牌/.test(text)) return "act-pk";
    if (/看牌/.test(text)) return "act-look";
    return "";
  }

  // ==================== ⚔️ PK 生死对决弹窗（逐张亮牌） ====================
  function clearPkTimers() {
    state.pkTimers.forEach((t) => clearTimeout(t));
    state.pkTimers = [];
    if (state.pkCountdownInterval) {
      clearInterval(state.pkCountdownInterval);
      state.pkCountdownInterval = null;
    }
    if (els.btnClosePk) els.btnClosePk.textContent = "知道了";
    clearPkBeamNodes();
  }

  function maskFreshPkFromRoom(room, pk) {
    // 断线刷新恰好处于比牌动画中且没有比牌前快照时，临时隐藏胜负/出局/结算态
    const cloned = JSON.parse(JSON.stringify(room));
    cloned.status = "playing";
    cloned.last_result = null;
    cloned.players = (cloned.players || []).map((p) => {
      if (p.player_id === pk.loser_id) {
        p.eliminated = false;
        p.round_action = "";
        if (p.player_id === cloned.me && !p.has_seen) {
          p.cards = [null, null, null];
          p.hand_name = "";
          p.hand_level = 0;
        }
      }
      if (p.player_id === pk.winner_id && Array.isArray(p.pk_wins) && p.pk_wins.length) {
        p.pk_wins = p.pk_wins.slice(0, -1);
      }
      if (p.player_id === pk.initiator_id && typeof p.round_action === "string" && p.round_action.includes("比牌")) {
        p.round_action = `⚔️ 比牌 ${pk.target_name}`;
      }
      if (p.player_id !== cloned.me && !p.has_seen) {
        p.hand_name = "";
      }
      return p;
    });
    if (Array.isArray(cloned.logs)) {
      const cut = cloned.logs.slice();
      while (cut.length && (cut[cut.length - 1].kind === "win" || cut[cut.length - 1].kind === "pk")) {
        cut.pop();
      }
      cloned.logs = cut;
    }
    return cloned;
  }

  function finishPkRevealAndFlush() {
    closePkModal();
    if (!state.pkRevealPending) return;
    state.pkRevealPending = false;
    const nextRoom = state.latestRoomAfterPk || state.room;
    state.latestRoomAfterPk = null;
    if (nextRoom) {
      renderRoom(nextRoom);
    }
  }

  function openPkModalSequential(pk, roomStatus) {
    clearPkTimers();

    const isSelfInPk = Boolean(pk.is_participant);
    const showInit = typeof pk.show_initiator_cards === "boolean"
      ? pk.show_initiator_cards
      : Boolean(pk.can_reveal_cards);
    const showTarget = typeof pk.show_target_cards === "boolean"
      ? pk.show_target_cards
      : Boolean(pk.can_reveal_cards);
    const anyReveal = showInit || showTarget;
    const isBlindSecret = !anyReveal;

    playPkTargetingBeam(pk.initiator_id, pk.target_id, pk.initiator_name, pk.target_name, () => {
      els.pkModalTitle.textContent = "⚔️ 生死比牌";

      els.pkLeftName.textContent = pk.initiator_name;
      els.pkRightName.textContent = pk.target_name;

      renderCards(els.pkLeftCards, [null, null, null], { animMode: "deal" });
      renderCards(els.pkRightCards, [null, null, null], { animMode: "deal" });

      els.pkLeftBox.className = "pk-fighter" + (isBlindSecret ? " pk-blind-pulse" : "");
      els.pkRightBox.className = "pk-fighter" + (isBlindSecret ? " pk-blind-pulse" : "");
      els.pkLeftStamp.className = "pk-stamp hidden";
      els.pkRightStamp.className = "pk-stamp hidden";
      els.pkTieNote.classList.add("hidden");
      els.pkLeftHand.textContent = showInit ? "等待开牌..." : "未公开";
      els.pkRightHand.textContent = showTarget ? "等待开牌..." : "未公开";
      els.pkResultLine.textContent = isBlindSecret ? "荷官正在核验双方底牌..." : "正在亮牌...";

      els.pkModal.classList.remove("hidden");

      const leftWon = pk.winner_id === pk.initiator_id;

      // 仅翻开服务端允许本视角可见的一方（闷牌玩家双方都不翻，已看牌玩家仅翻自己）
      const schedule = [];
      let stepCounter = 0;
      for (let i = 0; i < 3; i++) {
        if (showInit && pk.initiator_cards && pk.initiator_cards[i]) {
          schedule.push({ side: "left", idx: i, delay: 320 + stepCounter * 340, step: stepCounter });
          stepCounter += 1;
        }
        if (showTarget && pk.target_cards && pk.target_cards[i]) {
          schedule.push({ side: "right", idx: i, delay: 320 + stepCounter * 340, step: stepCounter });
          stepCounter += 1;
        }
      }
      schedule.forEach(({ side, idx, delay, step }) => {
        const t = setTimeout(() => {
          const box = side === "left" ? els.pkLeftCards : els.pkRightCards;
          const cardObj = side === "left" ? pk.initiator_cards[idx] : pk.target_cards[idx];
          if (box.children[idx] && cardObj) {
            box.replaceChild(createCardEl(cardObj, "flip", 0), box.children[idx]);
            sfx.flip(step);
          }
        }, delay);
        state.pkTimers.push(t);
      });

      const verdictDelay = schedule.length > 0
        ? (schedule[schedule.length - 1].delay + 460)
        : 1200;
      const tVerdict = setTimeout(() => {
        els.pkLeftHand.textContent = showInit ? pk.initiator_hand_name : "未公开";
        els.pkRightHand.textContent = showTarget ? pk.target_hand_name : "未公开";
        els.pkLeftBox.className = "pk-fighter " + (leftWon ? "pk-winner" : "pk-loser");
        els.pkRightBox.className = "pk-fighter " + (leftWon ? "pk-loser" : "pk-winner");

        els.pkLeftStamp.className = "pk-stamp " + (leftWon ? "win" : "lose");
        els.pkLeftStamp.textContent = leftWon ? "胜出" : "出局";
        els.pkRightStamp.className = "pk-stamp " + (leftWon ? "lose" : "win");
        els.pkRightStamp.textContent = leftWon ? "出局" : "胜出";

        els.pkTieNote.classList.toggle("hidden", !pk.is_tie);
        els.pkResultLine.textContent = `🏆 ${pk.winner_name} 胜出！${pk.loser_name} 出局`;
        const iWonPk = Boolean(state.room && pk.winner_id === state.room.me);
        sfx.pkStamp(isSelfInPk, iWonPk);

        const initLv = showInit ? Number(pk.initiator_hand_level || 0) : 0;
        const tgtLv = showTarget ? Number(pk.target_hand_level || 0) : 0;
        const bestLv = Math.max(initLv, tgtLv);
        if (bestLv >= 3) {
          const bestName = initLv > tgtLv
            ? pk.initiator_hand_name
            : (tgtLv > initLv ? pk.target_hand_name : (leftWon ? pk.initiator_hand_name : pk.target_hand_name));
          triggerBigHandCelebration(bestLv, bestName);
        }
      }, verdictDelay);
      state.pkTimers.push(tVerdict);

      const closeDelay = verdictDelay + (roomStatus === "showdown" ? 2100 : 2800);
      const closeAt = Date.now() + closeDelay;
      const updatePkBtnCountdown = () => {
        const sec = Math.max(1, Math.ceil((closeAt - Date.now()) / 1000));
        els.btnClosePk.textContent = `知道了 (${sec}s)`;
      };
      updatePkBtnCountdown();
      state.pkCountdownInterval = setInterval(updatePkBtnCountdown, 250);

      const tClose = setTimeout(() => {
        finishPkRevealAndFlush();
      }, closeDelay);
      state.pkTimers.push(tClose);
    });
  }

  function closePkModal() {
    clearPkTimers();
    els.pkModal.classList.add("hidden");
  }

  // ==================== 玩家行动历史 & 比牌胜绩弹窗 ====================
  function openPlayerHistoryModal(player) {
    els.infoModalTitle.textContent = `${player.name} · 本局行动历史`;
    els.infoModalBody.innerHTML = "";

    const history = player.action_history || [];
    if (!history.length) {
      els.infoModalBody.innerHTML = `<div class="empty-hint">本局暂无行动记录</div>`;
    } else {
      const grouped = new Map();
      history.forEach((h) => {
        const r = h.round || 1;
        if (!grouped.has(r)) grouped.set(r, []);
        grouped.get(r).push(h);
      });
      grouped.forEach((items, roundNum) => {
        const box = document.createElement("div");
        box.className = "history-round-group";
        box.innerHTML = `
          <div class="history-round-title">第 ${roundNum} 轮</div>
          <div class="history-items">
            ${items.map((it) => `<span class="history-chip">${escapeHtml(it.label)}</span>`).join("")}
          </div>
        `;
        els.infoModalBody.appendChild(box);
      });
    }

    if (player.pk_wins && player.pk_wins.length) {
      const pkSection = document.createElement("div");
      pkSection.className = "history-round-group";
      pkSection.innerHTML = `
        <div class="history-round-title">⚔️ 本局比牌胜绩（${player.pk_wins.length} 胜）</div>
        <div class="history-items">
          ${player.pk_wins.map((w) => `<span class="history-chip">第${w.round}轮 击败 ${escapeHtml(w.opponent_name)}</span>`).join("")}
        </div>
      `;
      els.infoModalBody.appendChild(pkSection);
    }

    // 房主操作：转让房主 / 移出房间（离线玩家对局中也可踢）
    const room = state.room;
    if (room && room.host_id === room.me && player.player_id !== room.me) {
      const hostBox = document.createElement("div");
      hostBox.className = "info-host-actions";
      if (!player.is_bot) {
        const transferBtn = document.createElement("button");
        transferBtn.type = "button";
        transferBtn.className = "btn btn-secondary btn-sm";
        transferBtn.textContent = "👑 转让房主";
        transferBtn.addEventListener("click", () => {
          sendWS({ type: "transfer_host", target_id: player.player_id });
          closeInfoModal();
        });
        hostBox.appendChild(transferBtn);
      }
      const canKick = player.is_bot
        ? room.status !== "playing"
        : (room.status !== "playing" || !player.connected);
      if (canKick) {
        const kickBtn = document.createElement("button");
        kickBtn.type = "button";
        kickBtn.className = "btn btn-danger btn-sm";
        kickBtn.textContent = player.is_bot ? "移除机器人" : (player.connected ? "移出房间" : "踢出离线玩家");
        kickBtn.addEventListener("click", () => {
          sendWS({ type: "kick_player", target_id: player.player_id });
          closeInfoModal();
        });
        hostBox.appendChild(kickBtn);
      }
      if (hostBox.children.length > 0) {
        els.infoModalBody.appendChild(hostBox);
      }
    }

    els.infoModal.classList.remove("hidden");
  }

  function openPkWinsModal(player) {
    els.infoModalTitle.textContent = `⚔️ ${player.name} 的比牌胜绩`;
    els.infoModalBody.innerHTML = "";
    const wins = player.pk_wins || [];
    if (!wins.length) {
      els.infoModalBody.innerHTML = `<div class="empty-hint">暂无比牌胜利记录</div>`;
    } else {
      wins.forEach((w) => {
        const row = document.createElement("div");
        row.className = "pk-win-row";
        const roleTxt = w.as_initiator ? "主动挑战获胜" : "迎战防守获胜";
        const tieTxt = w.is_tie ? "（同牌型防守胜）" : "";
        row.innerHTML = `
          <div>
            <strong>第 ${w.round} 轮 · 击败「${escapeHtml(w.opponent_name)}」</strong>
            <div style="font-size:12px;color:#b8d0c5;margin-top:2px;">${roleTxt}${tieTxt}</div>
          </div>
          <span class="badge badge-dealer">胜出</span>
        `;
        els.infoModalBody.appendChild(row);
      });
    }
    els.infoModal.classList.remove("hidden");
  }

  function closeInfoModal() {
    els.infoModal.classList.add("hidden");
  }

  // ==================== 退出房间确认弹窗 ====================
  function openLeaveModal() {
    const inProgress = state.room && state.room.status === "playing";
    els.leaveModalMsg.textContent = inProgress
      ? "对局进行中，退出将视为弃牌。"
      : "确定退出房间并返回大厅吗？";
    els.leaveModal.classList.remove("hidden");
  }

  function closeLeaveModal() {
    els.leaveModal.classList.add("hidden");
  }

  // ==================== 📊 全局战绩与账单弹窗 ====================
  function renderLedger(room) {
    if (!room || !room.ledger) return;
    const ledger = room.ledger;
    const totalHands = ledger.hand_number || 0;
    const grantNote = ledger.grant_count > 0
      ? `房主发放 ${ledger.grant_count} 次（每人 +${ledger.grant_total_per_player}）`
      : "未发放筹码";
    els.ledgerSummary.innerHTML = `
      <span class="ledger-stat-pill">局数<strong>${totalHands}</strong></span>
      <span class="ledger-stat-pill">初始筹码<strong>${room.config.starting_chips}</strong></span>
      <span class="ledger-stat-pill">${grantNote}</span>
    `;

    const titlesByPid = new Map();
    (ledger.titles || []).forEach((t) => {
      const key = t.player_id || t.name;
      if (!titlesByPid.has(key)) titlesByPid.set(key, []);
      titlesByPid.get(key).push(t);
    });

    els.ledgerTableBody.innerHTML = "";
    (ledger.players || []).forEach((r) => {
      const tr = document.createElement("tr");
      if (r.is_left) tr.className = "is-left";
      const netCls = r.net > 0 ? "ledger-net-pos" : (r.net < 0 ? "ledger-net-neg" : "ledger-net-zero");
      const netStr = r.net > 0 ? `+${r.net}` : `${r.net}`;
      const tag = r.is_left ? " (已离场)" : (r.is_bot ? " [AI]" : "");
      const myTitles = titlesByPid.get(r.player_id) || titlesByPid.get(r.name) || [];
      const titlesHtml = myTitles.map((t) => (
        `<span class="ledger-name-title" title="${escapeHtml(t.detail || "")}">${escapeHtml(t.badge)}</span>`
      )).join("");
      const loanCell = (r.borrowed_total || r.lent_total)
        ? `借入${r.borrowed_total} / 借出${r.lent_total}`
        : "-";
      tr.innerHTML = `
        <td class="ledger-name-cell"><strong>${escapeHtml(r.name)}</strong><span style="color:#96b2a6;font-size:11px;">${tag}</span>${titlesHtml ? `<span class="ledger-name-titles">${titlesHtml}</span>` : ""}</td>
        <td>${r.chips}</td>
        <td>${r.total_in}</td>
        <td>${loanCell}</td>
        <td class="${netCls}">${netStr}</td>
        <td>${r.hands_won}/${r.hands_played}</td>
      `;
      els.ledgerTableBody.appendChild(tr);
    });

    const prevInput = els.ledgerIousList.querySelector(".iou-repay-input");
    const hadRepayFocus = Boolean(prevInput && prevInput === document.activeElement);
    const ious = ledger.ious || [];
    els.ledgerIousSection.classList.toggle("hidden", ious.length === 0);
    els.ledgerIousList.innerHTML = "";
    const meId = room.me;
    const meRow = (room.players || []).find((p) => p.player_id === meId);
    ious.forEach((iou) => {
      const row = document.createElement("div");
      row.className = "iou-row";
      const left = document.createElement("span");
      left.innerHTML = `<strong>${escapeHtml(iou.from_name)}</strong> 欠 <strong>${escapeHtml(iou.to_name)}</strong>`;
      const right = document.createElement("div");
      right.className = "iou-actions";
      const amtSpan = document.createElement("span");
      amtSpan.className = "iou-amount";
      amtSpan.textContent = `${iou.amount} 筹码`;
      right.appendChild(amtSpan);

      // 借款人用筹码还款（非对局中）：支持自定义具体还款金额
      if (meId === iou.from_id && room.status !== "playing" && meRow && meRow.chips > 0) {
        const key = `${iou.from_id}:${iou.to_id}`;
        const maxPay = Math.min(meRow.chips, iou.amount);
        const isEditing = Boolean(state.repayDraft && state.repayDraft.key === key);
        const repayBtn = document.createElement("button");
        repayBtn.type = "button";
        repayBtn.className = "iou-btn primary";
        repayBtn.textContent = isEditing ? "收起" : "💰 还钱";
        repayBtn.addEventListener("click", () => {
          if (state.repayDraft && state.repayDraft.key === key) {
            state.repayDraft = null;
          } else {
            state.repayDraft = { key, value: String(maxPay), focus: true };
          }
          renderLedger(state.room || room);
        });
        right.appendChild(repayBtn);
      }
      row.appendChild(left);
      row.appendChild(right);

      if (meId === iou.from_id && room.status !== "playing" && meRow && meRow.chips > 0) {
        const key = `${iou.from_id}:${iou.to_id}`;
        if (state.repayDraft && state.repayDraft.key === key) {
          const maxPay = Math.min(meRow.chips, iou.amount);
          const curRaw = Number(state.repayDraft.value);
          const initVal = Number.isFinite(curRaw) && curRaw >= 1 ? Math.min(maxPay, Math.round(curRaw)) : maxPay;
          state.repayDraft.value = String(initVal);

          const panel = document.createElement("div");
          panel.className = "iou-repay-panel";
          const meta = document.createElement("div");
          meta.className = "iou-repay-meta";
          meta.textContent = `输入还款金额（1 ~ ${maxPay}，欠款 ${iou.amount}，持有 ${meRow.chips}）`;

          const presets = document.createElement("div");
          presets.className = "iou-repay-presets";
          const seen = new Set();
          const presetItems = [
            { label: "¼", val: Math.max(1, Math.round(maxPay * 0.25)) },
            { label: "½", val: Math.max(1, Math.round(maxPay * 0.5)) },
            { label: maxPay >= iou.amount ? "还清" : "全部筹码", val: maxPay },
          ];

          const controls = document.createElement("div");
          controls.className = "iou-repay-controls";
          const input = document.createElement("input");
          input.type = "number";
          input.className = "iou-repay-input";
          input.min = "1";
          input.max = String(maxPay);
          input.step = "1";
          input.value = String(initVal);

          const confirmBtn = document.createElement("button");
          confirmBtn.type = "button";
          confirmBtn.className = "iou-btn primary";
          const syncConfirm = () => {
            const v = Math.round(Number(input.value) || 0);
            confirmBtn.textContent = v >= 1 && v <= maxPay
              ? (v >= iou.amount ? `确认还清 ${v}` : `确认还款 ${v}`)
              : "确认还款";
          };
          syncConfirm();

          presetItems.forEach((it) => {
            if (it.val < 1 || it.val > maxPay || seen.has(it.val)) return;
            seen.add(it.val);
            const pb = document.createElement("button");
            pb.type = "button";
            pb.className = "iou-repay-preset";
            pb.textContent = `${it.label} ${it.val}`;
            pb.addEventListener("click", () => {
              input.value = String(it.val);
              state.repayDraft.value = String(it.val);
              syncConfirm();
            });
            presets.appendChild(pb);
          });

          input.addEventListener("input", () => {
            state.repayDraft.value = input.value;
            syncConfirm();
          });

          const submit = () => {
            const v = Math.round(Number(input.value));
            if (!Number.isFinite(v) || v < 1 || v > maxPay) {
              showToast(`请输入 1 ~ ${maxPay} 之间的还款金额`, true);
              input.focus();
              return;
            }
            state.repayDraft = null;
            sendWS({ type: "settle_iou", from_id: iou.from_id, to_id: iou.to_id, amount: v, mark_only: false });
          };
          input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
          confirmBtn.addEventListener("click", submit);

          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "iou-btn";
          cancelBtn.textContent = "取消";
          cancelBtn.addEventListener("click", () => {
            state.repayDraft = null;
            renderLedger(state.room || room);
          });

          controls.appendChild(input);
          controls.appendChild(confirmBtn);
          controls.appendChild(cancelBtn);
          panel.appendChild(meta);
          if (presets.children.length) panel.appendChild(presets);
          panel.appendChild(controls);
          row.appendChild(panel);

          if (state.repayDraft.focus) {
            state.repayDraft.focus = false;
            setTimeout(() => { input.focus(); input.select(); }, 0);
          } else if (hadRepayFocus) {
            input.focus();
          }
        }
      }
      els.ledgerIousList.appendChild(row);
    });

    const events = ledger.events || [];
    els.ledgerEventsSection.classList.toggle("hidden", events.length === 0);
    els.ledgerEventsList.innerHTML = "";
    events.forEach((ev) => {
      const row = document.createElement("div");
      row.className = "ledger-event-row";
      if (ev.kind === "grant") {
        row.textContent = `💰 房主 ${ev.actor_name} 给全体 ${ev.recipients} 人每人发放 ${ev.amount} 筹码`;
      } else if (ev.kind === "repay") {
        row.textContent = ev.mark_only
          ? `✅ ${ev.actor_name} 标记已结清：${ev.from_name} → ${ev.to_name} ${ev.amount} 筹码`
          : `✅ ${ev.from_name} 用筹码归还 ${ev.to_name} ${ev.amount} 筹码`;
      } else {
        row.textContent = `💸 ${ev.lender_name} 借给 ${ev.borrower_name} ${ev.amount} 筹码`;
      }
      els.ledgerEventsList.appendChild(row);
    });
  }

  function openLedgerModal() {
    if (!state.room) return;
    renderLedger(state.room);
    els.ledgerModal.classList.remove("hidden");
  }

  function closeLedgerModal() {
    state.repayDraft = null;
    els.ledgerModal.classList.add("hidden");
  }

  // ==================== 💰 房主全体发筹码弹窗 ====================
  function openGrantModal() {
    els.grantModal.classList.remove("hidden");
  }

  function closeGrantModal() {
    els.grantModal.classList.add("hidden");
  }

  // ==================== 🤝 向真人玩家借款弹窗 ====================
  function openLoanModal() {
    if (!state.room) return;
    const lenders = state.room.my_actions.loan_lenders || [];
    if (!lenders.length) {
      showToast("当前没有筹码充足的真人玩家可借款", true);
      return;
    }
    state.selectedLenderId = lenders[0].player_id;
    els.loanLendersList.innerHTML = "";
    lenders.forEach((l) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lender-option" + (l.player_id === state.selectedLenderId ? " selected" : "");
      btn.dataset.lenderId = l.player_id;
      btn.innerHTML = `<span>${escapeHtml(l.name)}</span><span class="lender-chips">● ${l.chips}</span>`;
      btn.addEventListener("click", () => {
        state.selectedLenderId = l.player_id;
        els.loanLendersList.querySelectorAll(".lender-option").forEach((el) => {
          el.classList.toggle("selected", el.dataset.lenderId === l.player_id);
        });
      });
      els.loanLendersList.appendChild(btn);
    });
    els.loanAmountInput.min = String(state.room.config.ante || 10);
    els.loanModal.classList.remove("hidden");
  }

  function closeLoanModal() {
    els.loanModal.classList.add("hidden");
  }

  // ==================== 💸 收到借款请求确认弹窗 ====================
  function syncIncomingLoanModal(room) {
    const list = room.pending_loans_for_me || [];
    if (!list.length || room.status === "playing") {
      closeLoanIncomingModal();
      return;
    }
    const loan = list[0];
    if (state.lastNotifiedLoanId !== loan.id) {
      state.lastNotifiedLoanId = loan.id;
      sfx.loanRequest();
    }
    state.activeIncomingLoanId = loan.id;
    els.loanIncomingMsg.textContent = `「${loan.borrower_name}」向你借款 ${loan.amount} 筹码，是否同意？`;
    els.loanIncomingModal.classList.remove("hidden");
  }

  function closeLoanIncomingModal() {
    state.activeIncomingLoanId = null;
    els.loanIncomingModal.classList.add("hidden");
  }

  // ==================== 🏆 局末收筹码 + 全员亮牌结算弹窗 ====================
  function triggerWinnerSweepAndShowdown(room) {
    if (!room.last_result) return;
    sfx.sweepWin();
    sweepTableChipsToWinners(room.last_result.winners);
    spawnConfetti();
    setTimeout(() => openShowdownModal(room), 950);
  }

  function openShowdownModal(room) {
    const res = room.last_result;
    if (!res) return;
    const wNames = res.winners.map((w) => `${w.name}（${w.hand_name}）`).join("、");
    els.showdownTitle.textContent = `第 ${res.hand_number || room.hand_number} 局 · 全员亮牌结算`;
    els.showdownSubtitle.textContent = `${wNames} 赢得底池 ${res.pot} 筹码 · ${res.reason}`;
    if (els.showdownSidePots) {
      const sps = res.side_pots || [];
      els.showdownSidePots.classList.toggle("hidden", sps.length <= 1);
      els.showdownSidePots.innerHTML = sps.map((sp) => (
        `<span class="side-pot-pill">${escapeHtml(sp.label)} ${sp.amount} → ${escapeHtml((sp.winners || []).join("/"))}</span>`
      )).join("");
    }

    els.showdownList.innerHTML = "";
    const hands = res.showdown_hands || [];
    const hasKill235 = hands.some((row) => row.is_winner && typeof row.comment_tag === "string" && row.comment_tag.includes("235"));
    if (hasKill235) {
      setTimeout(() => triggerBigHandCelebration(235, "235杀豹子"), 260);
    }
    hands.forEach((row) => {
      const item = document.createElement("div");
      item.className = "showdown-row" + (row.is_winner ? " is-winner" : "");
      const netStr = row.net >= 0 ? `+${row.net}` : `${row.net}`;
      const netCls = row.net >= 0 ? "pos" : "neg";
      const rankLabel = row.is_biggest_hand ? "全场最大" : `牌力第${row.hand_rank}`;
      const rankCls = row.is_biggest_hand ? "sd-rank-tag is-top" : "sd-rank-tag";
      const commentHtml = row.comment_tag
        ? `<span class="sd-comment-tag tone-${row.comment_tone || "muted"}">${escapeHtml(row.comment_tag)}</span>`
        : "";
      item.innerHTML = `
        <div class="sd-left">
          <div class="sd-name">
            ${row.is_winner ? "👑" : ""}
            <span>${escapeHtml(row.name)}</span>
          </div>
          <div class="sd-status">${row.status_label} · 投入 ${row.bet_total}</div>
        </div>
        <div class="sd-cards"></div>
        <div class="sd-right">
          <div class="sd-hand-line">
            <span class="sd-hand">${row.hand_name}</span>
            <span class="${rankCls}">${rankLabel}</span>
          </div>
          ${commentHtml}
          <span class="sd-net ${netCls}">${netStr}</span>
        </div>
      `;
      renderCards(item.querySelector(".sd-cards"), row.cards, { animMode: "flip" });
      els.showdownList.appendChild(item);
    });

    const amHost = room.host_id === room.me;
    els.btnShowdownNext.classList.toggle("hidden", !amHost);
    els.btnShowdownNext.disabled = !room.my_actions.can_start;
    els.showdownModal.classList.remove("hidden");
  }

  function closeShowdownModal() {
    els.showdownModal.classList.add("hidden");
  }

  // ==================== 实时行动倒计时引擎 ====================
  function stopTurnCountdown() {
    if (state.turnTimerInterval) {
      clearInterval(state.turnTimerInterval);
      state.turnTimerInterval = null;
    }
    state.turnDeadlineMs = null;
    state.lastTickSec = null;
  }

  function updateCountdownDisplay() {
    const room = state.room;
    if (!room || room.status !== "playing" || !room.current_turn_id || !room.turn_timeout || state.turnDeadlineMs === null) {
      if (els.yourTurnPill) {
        els.yourTurnPill.textContent = "⚡ 轮到你行动！";
        els.yourTurnPill.classList.remove("is-urgent");
      }
      return;
    }

    const remMs = Math.max(0, state.turnDeadlineMs - Date.now());
    const sec = Math.ceil(remMs / 1000);
    const urgent = sec <= 5;
    const isMyTurn = room.current_turn_id === room.me;

    if (isMyTurn) {
      els.yourTurnPill.textContent = `⚡ 轮到你行动 · ${sec}s`;
      els.yourTurnPill.classList.toggle("is-urgent", urgent);
      if (sec > 0 && sec <= 3 && state.lastTickSec !== sec) {
        state.lastTickSec = sec;
        sfx.countdownTick(sec);
      }
    } else {
      const pill = els.opponentsLayer.querySelector(`[data-countdown-pid="${room.current_turn_id}"]`);
      if (pill) {
        pill.textContent = `⏱ ${sec}s`;
        pill.classList.toggle("is-urgent", urgent);
      }
    }
  }

  function syncTurnCountdown(room) {
    if (
      room.status === "playing"
      && room.current_turn_id
      && room.turn_timeout > 0
      && typeof room.turn_remaining_ms === "number"
    ) {
      state.turnDeadlineMs = Date.now() + room.turn_remaining_ms;
      state.lastTickSec = null;
      if (!state.turnTimerInterval) {
        state.turnTimerInterval = setInterval(updateCountdownDisplay, 150);
      }
      updateCountdownDisplay();
    } else {
      stopTurnCountdown();
      updateCountdownDisplay();
    }
  }

  function stopAutoNextCountdown() {
    if (state.autoNextInterval) {
      clearInterval(state.autoNextInterval);
      state.autoNextInterval = null;
    }
    state.autoNextDeadlineMs = null;
  }

  function updateAutoNextDisplay() {
    const room = state.room;
    if (!room || room.status !== "showdown" || state.autoNextDeadlineMs === null) return;
    const sec = Math.max(0, Math.ceil((state.autoNextDeadlineMs - Date.now()) / 1000));
    const amHost = room.host_id === room.me;
    if (amHost && els.btnStartHand && !els.btnStartHand.classList.contains("hidden")) {
      els.btnStartHand.textContent = sec > 0 ? `下一局 (${sec}s)` : "正在开始...";
    }
    if (!amHost && els.btnRequestPause && !els.btnRequestPause.classList.contains("hidden")) {
      els.btnRequestPause.textContent = sec > 0 ? `✋ 请求暂停 (${sec}s)` : "✋ 请求暂停";
    }
  }

  function syncAutoNextCountdown(room) {
    if (
      room.status === "showdown"
      && room.hand_number > 0
      && typeof room.auto_next_remaining_ms === "number"
    ) {
      state.autoNextDeadlineMs = Date.now() + room.auto_next_remaining_ms;
      if (!state.autoNextInterval) {
        state.autoNextInterval = setInterval(updateAutoNextDisplay, 250);
      }
      updateAutoNextDisplay();
    } else {
      stopAutoNextCountdown();
    }
  }

  // ==================== 主渲染函数 ====================
  function renderRoom(room) {
    const isNewHand = room.hand_number !== state.lastHandNumber && room.status === "playing";

    if (isNewHand) {
      state.shownSeatHandKeys.clear();
    }
    // 若新一局已开始，清理残留比牌动画锁定
    if (isNewHand && state.pkRevealPending) {
      state.pkRevealPending = false;
      state.latestRoomAfterPk = null;
      closePkModal();
    }

    // 比牌动画进行中：暂存最新服务端状态，暂不更新角色卡/胜负徽章/日志/结算横幅，防止剧透
    if (state.pkRevealPending) {
      if (room.last_pk_event && room.last_pk_event.id !== state.lastPkId) {
        // 极端情况下又来了新的比牌事件，先结束上一段再播放下一段
        closePkModal();
        state.pkRevealPending = false;
        state.latestRoomAfterPk = null;
      } else {
        state.latestRoomAfterPk = room;
        // 聊天气泡照常弹出
        if (room.last_chat_event && room.last_chat_event.id !== state.lastChatId) {
          const isInitialSync = state.lastChatId === null;
          state.lastChatId = room.last_chat_event.id;
          showSeatBubble(room.last_chat_event.player_id, room.last_chat_event.text, "chat-bubble");
          if (!isInitialSync) sfx.chatNotify();
        }
        return;
      }
    }

    // 检测到新的比牌事件：先冻结比牌前的桌面状态，仅抛出比牌筹码并播放光束+逐张亮牌弹窗
    const hasNewPk = Boolean(room.last_pk_event && room.last_pk_event.id !== state.lastPkId);
    const isFreshPk = hasNewPk && (
      Boolean(state.lastRenderedRoom)
      || (room.status === "playing" && (Date.now() - (room.last_pk_event.ts || 0)) < 6000)
    );
    if (isFreshPk) {
      const pk = room.last_pk_event;
      state.lastPkId = pk.id;
      state.pkRevealPending = true;
      state.latestRoomAfterPk = room;

      // 保持桌面角色卡处于比牌前状态，等比牌弹窗结束后再统一更新
      const heldRoom = state.lastRenderedRoom || maskFreshPkFromRoom(room, pk);
      if (room.last_action_event && room.last_action_event.id !== state.lastActionId) {
        state.lastActionId = room.last_action_event.id;
        playTieredActionFX(room.last_action_event);
      }
      renderRoomVisuals(heldRoom, false, true);
      openPkModalSequential(pk, room.status);
      return;
    }

    if (hasNewPk) {
      state.lastPkId = room.last_pk_event.id;
    }

    state.lastRenderedRoom = room;
    renderRoomVisuals(room, isNewHand, false);
  }

  // 对手座位卡自适应：PC 端需要两行时自动缩小座位卡与己方座位，避免出现三行挤压筹码区
  function layoutOpponentSeats() {
    const layer = els.opponentsLayer;
    if (!layer) return;
    const arena = layer.closest(".arena-wrap");
    if (!arena) return;
    const seats = layer.querySelectorAll(".seat-card");
    const n = seats.length;

    if (window.innerWidth <= 860) {
      arena.classList.remove("seats-two-rows");
      arena.style.removeProperty("--pc-seat-w");
      return;
    }

    // 先恢复默认尺寸再测量
    arena.classList.remove("seats-two-rows");
    arena.style.removeProperty("--pc-seat-w");
    if (n < 2) return;

    const gapX = parseFloat(getComputedStyle(layer).columnGap) || 10;
    const layerWidth = layer.clientWidth;
    const fullSeatW = parseFloat(getComputedStyle(seats[0]).width) || 192;
    if (n * fullSeatW + (n - 1) * gapX <= layerWidth) return; // 一行能放下，不需要压缩

    // 差得不多时优先小幅缩小座位卡，尽量维持单行；缩得过小才换两行
    const oneRowW = Math.floor((layerWidth - (n - 1) * gapX) / n);
    const minOneRowW = Math.max(150, fullSeatW * 0.8);
    if (oneRowW >= minOneRowW) {
      arena.style.setProperty("--pc-seat-w", `${oneRowW}px`);
      return;
    }

    // 需要两行：按每行最多 ceil(n/2) 个反推座位卡宽度，确保不出现第三行
    const cols = Math.ceil(n / 2);
    const fittedW = Math.max(140, Math.min(fullSeatW, Math.floor((layerWidth - (cols - 1) * gapX) / cols)));
    arena.style.setProperty("--pc-seat-w", `${fittedW}px`);
    arena.classList.add("seats-two-rows");
  }

  function renderRoomVisuals(room, isNewHand, isHeldForPk) {
    if (isNewHand) {
      state.lastHandNumber = room.hand_number;
      state.myCardsRevealed = false;
      clearTableChips();
      closeShowdownModal();
      closePkModal();
      closeInfoModal();
      closeGrantModal();
      closeLoanModal();
      closeLoanIncomingModal();
      sfx.deal();
      showActionPlaque(`第 ${room.hand_number} 局`, "🃏 发牌 · 下底注！", "plaque-look");
    }

    els.displayRoomCode.textContent = room.room_code;
    els.potAmount.textContent = room.pot;
    els.roundDisplay.textContent = `${room.round_num}/${room.config.max_rounds}`;
    els.stakeBlind.textContent = room.current_stake;
    els.stakeSeen.textContent = room.current_stake * 2;

    const me = room.players.find((p) => p.player_id === room.me);
    const amHost = room.host_id === room.me;

    const curSpeed = room.config.ai_speed || "normal";
    els.inGameAiSpeed.value = curSpeed;
    els.inGameAiSpeed.disabled = !amHost;
    syncCustomSelect(els.inGameAiSpeed);
    if (els.mAiSpeed) {
      els.mAiSpeed.value = curSpeed;
      els.mAiSpeed.disabled = !amHost;
      syncCustomSelect(els.mAiSpeed);
    }
    // 顺时针排列对手
    const mySeat = me ? me.seat : 0;
    const maxSeats = room.config.max_players || 6;
    const others = room.players
      .filter((p) => p.player_id !== room.me)
      .sort((a, b) => ((a.seat - mySeat + maxSeats) % maxSeats) - ((b.seat - mySeat + maxSeats) % maxSeats));

    // 渲染对手座位（上方状态/行动气泡 + 三行定高结构：身份 / 牌面与看牌标签 / 总筹码·比牌·已下）
    els.opponentsLayer.dataset.count = String(others.length);
    els.opponentsLayer.innerHTML = "";
    others.forEach((p) => {
      const card = document.createElement("div");
      const isOut = p.in_hand && (p.folded || p.eliminated);
      const isActed = Boolean(p.acted_this_round) && !isOut && !p.is_turn;
      card.dataset.playerId = p.player_id;
      card.title = "点击查看该玩家的本局行动历史";
      card.className = "seat-card"
        + (p.is_turn ? " is-turn" : "")
        + (p.is_next_turn ? " is-next-turn" : "")
        + (isActed ? " is-acted" : "")
        + (isOut ? " is-out" : "")
        + (!p.connected && !p.is_bot ? " is-offline" : "");

      const st = getStatusInfo(p, room.status, room.hand_number);
      const orderHtml = p.turn_order > 0
        ? `<span class="order-badge ${p.is_first_actor ? "first-actor" : ""}">${p.is_first_actor ? "1·先手" : `#${p.turn_order}`}</span>`
        : "";
      const nextHtml = p.is_next_turn ? '<span class="next-badge">下一位</span>' : "";
      const countdownHtml = (p.is_turn && room.turn_timeout > 0)
        ? `<span class="turn-countdown-pill" data-countdown-pid="${p.player_id}">⏱ ${Math.ceil((room.turn_remaining_ms || 0) / 1000)}s</span>`
        : (p.is_turn ? '<span class="turn-countdown-pill">⚡ 思考中</span>' : "");
      const pkWinHtml = (p.pk_wins && p.pk_wins.length)
        ? `<button type="button" class="pk-win-badge" data-pk-win-pid="${p.player_id}" title="点击查看比牌胜绩">⚔️×${p.pk_wins.length}</button>`
        : "";
      const badges = [
        orderHtml,
        p.is_dealer ? '<span class="badge badge-dealer">庄</span>' : "",
        p.is_host ? '<span class="badge badge-host">房主</span>' : "",
        p.is_bot ? '<span class="badge badge-bot">AI</span>' : "",
        (!p.is_bot && p.auto_play) ? '<span class="badge badge-auto">托管</span>' : "",
      ].join("");

      const kickHtml = (amHost && p.is_bot && room.status !== "playing")
        ? `<button class="btn-kick-bot" data-bot-id="${p.player_id}" title="移除机器人">✕</button>`
        : "";

      const readyBadge = getLobbyReadyBadge(p, room.status, room.hand_number, false);
      const readyBadgeHtml = readyBadge
        ? `<span class="ready-badge ${readyBadge.cls}">${readyBadge.text}</span>`
        : "";
      const roundBubbleHtml = (room.status === "playing" && p.round_action)
        ? `<div class="round-action-bubble ${getRoundBubbleClass(p.round_action)}">${escapeHtml(p.round_action)}</div>`
        : "";
      const topStatusRowHtml = (readyBadgeHtml || countdownHtml || nextHtml || roundBubbleHtml)
        ? `<div class="seat-status-bubbles">${readyBadgeHtml}${countdownHtml}${nextHtml}${roundBubbleHtml}</div>`
        : "";

      let cardsRowHtml = "";
      if (p.cards && p.cards.length) {
        const overlayHtml = (!p.hand_name && st.overlay)
          ? `<span class="card-state-overlay ${st.cls}">${st.text}</span>`
          : "";
        let handBadgeHtml = "";
        if (p.hand_name) {
          const hbKey = `${room.hand_number}:${p.player_id}`;
          const isFirstReveal = !state.shownSeatHandKeys.has(hbKey);
          if (isFirstReveal) state.shownSeatHandKeys.add(hbKey);
          handBadgeHtml = `<span class="hand-type-badge seat-hand-badge${isFirstReveal ? " anim-pop" : ""}">${escapeHtml(p.hand_name)}</span>`;
        }
        cardsRowHtml = `<div class="cards-stage"><div class="cards-slot"></div>${overlayHtml}</div>${handBadgeHtml}`;
      } else {
        const waitText = !p.connected && !p.is_bot ? "离线" : st.text;
        const waitCls = (!p.connected && !p.is_bot) ? "" : ` ${st.cls}`;
        cardsRowHtml = `<span class="seat-waiting-pill${waitCls}">${waitText}</span>`;
      }

      card.innerHTML = `
        <div class="seat-bubble-slot">
          <div class="seat-chat-slot"></div>
          ${topStatusRowHtml}
        </div>
        <div class="seat-top">
          <div class="seat-name-wrap">
            ${badges}
            <span class="seat-name">${escapeHtml(p.name)}</span>
          </div>
          ${kickHtml}
        </div>
        <div class="seat-cards-row">
          ${cardsRowHtml}
        </div>
        <div class="seat-meta">
          <span class="seat-chips">● ${p.chips}</span>
          <span class="seat-pk-center">${pkWinHtml}</span>
          <span class="seat-bet">${p.bet_total ? `<span class="bet-long">已下 </span><span class="bet-short">下</span>${p.bet_total}` : ""}</span>
        </div>
      `;

      const cardsSlot = card.querySelector(".cards-slot");
      if (cardsSlot) {
        renderCards(cardsSlot, p.cards, {
          mini: true,
          animMode: isNewHand ? "deal" : "",
        });
      }

      card.addEventListener("click", () => openPlayerHistoryModal(p));

      const winBtn = card.querySelector(".pk-win-badge");
      if (winBtn) {
        winBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openPkWinsModal(p);
        });
      }

      const kickBtn = card.querySelector(".btn-kick-bot");
      if (kickBtn) {
        kickBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          sendWS({ type: "remove_bot", bot_id: p.player_id });
        });
      }

      els.opponentsLayer.appendChild(card);
    });
    layoutOpponentSeats();

    // 渲染自己区域（与对手一致的三行结构 + 上方常驻本回合气泡）
    if (me) {
      const myIsOut = me.in_hand && (me.folded || me.eliminated);
      const myIsActed = Boolean(me.acted_this_round) && !myIsOut && !me.is_turn;
      els.mySeatArea.classList.toggle("is-turn", me.is_turn);
      els.mySeatArea.classList.toggle("is-next-turn", me.is_next_turn);
      els.mySeatArea.classList.toggle("is-acted", myIsActed);
      els.mySeatArea.classList.toggle("is-out", myIsOut);
      els.yourTurnPill.classList.toggle("hidden", !me.is_turn);
    }
    if (isHeldForPk) {
      stopTurnCountdown();
    } else {
      syncTurnCountdown(room);
    }
    if (me) {
      if (!isHeldForPk && me.is_turn && !state.wasMyTurn) {
        sfx.yourTurn();
        if (navigator.vibrate && !me.auto_play) {
          try { navigator.vibrate([120, 60, 120]); } catch {}
        }
      }
      if (!isHeldForPk) state.wasMyTurn = me.is_turn;
      syncBackgroundTurnAlert(Boolean(!isHeldForPk && room.status === "playing" && me.is_turn && !me.auto_play));

      if (me.turn_order > 0) {
        els.myOrderBadge.textContent = me.is_first_actor ? "1·先手" : `#${me.turn_order}`;
        els.myOrderBadge.className = "order-badge" + (me.is_first_actor ? " first-actor" : "");
        els.myOrderBadge.classList.remove("hidden");
      } else {
        els.myOrderBadge.classList.add("hidden");
      }

      const myReady = getLobbyReadyBadge(me, room.status, room.hand_number, true);
      if (myReady) {
        els.myReadyBadge.textContent = myReady.text;
        els.myReadyBadge.className = `ready-badge ${myReady.cls}`;
      } else {
        els.myReadyBadge.className = "ready-badge hidden";
      }
      els.myNextBadge.classList.toggle("hidden", !me.is_next_turn || me.is_turn);
      els.myDealerBadge.classList.toggle("hidden", !me.is_dealer);
      els.myHostBadge.classList.toggle("hidden", !me.is_host);
      if (els.myAutoBadge) els.myAutoBadge.classList.toggle("hidden", !me.auto_play);
      if (els.btnAutoPlay) els.btnAutoPlay.classList.toggle("is-active", Boolean(me.auto_play));
      if (els.btnAutoPlayLabel) els.btnAutoPlayLabel.textContent = me.auto_play ? "托管中" : "托管";
      if (els.mBtnAutoPlayLabel) els.mBtnAutoPlayLabel.textContent = me.auto_play ? "取消 AI 托管" : "开启 AI 托管";
      els.myName.textContent = me.name;

      if (room.status === "playing" && me.round_action && !me.is_turn) {
        els.myRoundBubble.textContent = me.round_action;
        els.myRoundBubble.className = "round-action-bubble " + getRoundBubbleClass(me.round_action);
      } else {
        els.myRoundBubble.className = "round-action-bubble hidden";
      }

      if (me.pk_wins && me.pk_wins.length) {
        els.myPkWinBadge.textContent = `⚔️×${me.pk_wins.length}`;
        els.myPkWinBadge.classList.remove("hidden");
      } else {
        els.myPkWinBadge.classList.add("hidden");
      }

      els.myChips.textContent = me.chips;
      els.myBetTotal.textContent = me.bet_total ? `已下 ${me.bet_total}` : "";

      const hasRevealedNow = Boolean(me.cards && me.cards[0]);
      let myAnim = "";
      if (isNewHand) myAnim = "deal";
      else if (hasRevealedNow && !state.myCardsRevealed) {
        myAnim = "flip";
        state.myCardsRevealed = true;
        if (room.status === "playing" && me.has_seen && Number(me.hand_level || 0) >= 3) {
          const lv = Number(me.hand_level);
          const hName = me.hand_name;
          setTimeout(() => triggerBigHandCelebration(lv, hName, els.myCards), 420);
        }
      }
      renderCards(els.myCards, me.cards, { animMode: myAnim });

      const mySt = getStatusInfo(me, room.status, room.hand_number);
      if (me.cards && me.cards.length && mySt.overlay && !me.hand_name) {
        els.myCardState.textContent = mySt.text;
        els.myCardState.className = `card-state-overlay ${mySt.cls}${hasRevealedNow ? " on-faceup" : ""}`;
      } else {
        els.myCardState.className = "card-state-overlay hidden";
      }

      if (me.hand_name) {
        els.myHandBadge.textContent = me.hand_name;
        els.myHandBadge.classList.remove("hidden");
      } else {
        els.myHandBadge.classList.add("hidden");
      }
    }

    // 新局开始：全员同时向牌桌中央抛入底注筹码！
    const ante = room.config.ante || 10;
    if (isNewHand) {
      state.tableChipsHand = room.hand_number;
      room.players.filter((p) => p.in_hand).forEach((p, idx) => {
        setTimeout(() => tossChipsToTable(p.player_id, ante, 2), 90 + idx * 70);
      });
    } else if (room.status === "playing" && room.pot > 0 && state.tableChipCount === 0 && state.tableChipsHand !== room.hand_number) {
      // 刷新/中途加入同步桌面上现有筹码：按每位玩家自身投入（先放各自底注）还原，绝不把总底池合并成一枚50
      state.tableChipsHand = room.hand_number;
      let added = 0;
      room.players.forEach((p) => {
        if (!p.bet_total || added >= 40) return;
        const firstAnte = Math.min(ante, p.bet_total);
        splitAmountToChips(firstAnte, 2).forEach((d) => {
          if (added < 40) { addChipToTablePile(d); added += 1; }
        });
        const extra = p.bet_total - firstAnte;
        if (extra > 0) {
          splitAmountToChips(extra, 4).forEach((d) => {
            if (added < 40) { addChipToTablePile(d); added += 1; }
          });
        }
      });
    }

    // 触发分层级动作动画与音效（比牌冻结态跳过，避免重复触发）
    if (!isHeldForPk && room.last_action_event && room.last_action_event.id !== state.lastActionId) {
      state.lastActionId = room.last_action_event.id;
      playTieredActionFX(room.last_action_event);
    }

    // 桌面聊天气泡
    if (room.last_chat_event && room.last_chat_event.id !== state.lastChatId) {
      const isInitialSync = state.lastChatId === null;
      state.lastChatId = room.last_chat_event.id;
      showSeatBubble(room.last_chat_event.player_id, room.last_chat_event.text, "chat-bubble");
      if (!isInitialSync) sfx.chatNotify();
    }

    // 账单发放筹码 / 借款完成音效（避开首次进入房间回放旧事件）
    if (!isHeldForPk && room.ledger) {
      const gc = Number(room.ledger.grant_count || 0);
      const latestEv = (room.ledger.events && room.ledger.events[0]) || null;
      if (state.lastGrantCount === null) {
        state.lastGrantCount = gc;
        state.lastLedgerEventId = latestEv ? latestEv.id : "";
      } else {
        if (gc > state.lastGrantCount) {
          sfx.grantChips();
        } else if (latestEv && latestEv.id && latestEv.id !== state.lastLedgerEventId && latestEv.kind === "loan") {
          sfx.loanAccept();
        }
        state.lastGrantCount = gc;
        state.lastLedgerEventId = latestEv ? latestEv.id : "";
      }
    }

    // 结算时隐藏牌桌底池/轮次信息条，保持结算牌面清爽
    if (els.tableBottomHud) {
      els.tableBottomHud.classList.toggle("hidden", !isHeldForPk && room.status === "showdown");
    }
    if (els.sidePotsBar) {
      const activeSps = room.side_pots || [];
      els.sidePotsBar.classList.toggle("hidden", room.status !== "playing" || activeSps.length <= 1);
      els.sidePotsBar.innerHTML = activeSps.map((sp) => (
        `<span class="side-pot-pill">${escapeHtml(sp.label)} ${sp.amount}</span>`
      )).join("");
    }
    if (els.btnEditRules) els.btnEditRules.classList.toggle("hidden", !amHost || room.status === "playing");
    if (els.mBtnEditRules) els.mBtnEditRules.classList.toggle("hidden", !amHost || room.status === "playing");

    // 局末收筹码 + 亮牌结算（比牌冻结期间不展示结果横幅和结算弹窗）
    if (!isHeldForPk && room.status === "showdown" && room.last_result && room.last_result.winners.length) {
      const wNames = room.last_result.winners.map((w) => `${w.name}（${w.hand_name}）`).join("、");
      els.resultBanner.textContent = `🏆 ${wNames} 赢得 ${room.last_result.pot} 筹码`;
      els.resultBanner.classList.remove("hidden");

      if (room.hand_number !== state.lastResultHand) {
        state.lastResultHand = room.hand_number;
        setTimeout(() => triggerWinnerSweepAndShowdown(room), 360);
      }
    } else if (!isHeldForPk) {
      els.resultBanner.classList.add("hidden");
    }

    // 操作栏
    const act = room.my_actions;
    if (room.status === "playing") {
      els.dockLobby.classList.add("hidden");
      els.dockPlaying.classList.remove("hidden");
      els.tableCenterHint.classList.add("hidden");

      els.btnLook.disabled = !act.can_look;
      els.btnLook.textContent = me && me.has_seen ? "已看牌" : "看牌";
      els.btnFold.disabled = !act.can_fold;
      els.btnCall.disabled = !act.can_call;
      if (act.can_call) {
        const label = act.is_all_in_call ? "全压" : (me && me.has_seen ? "跟注" : "闷跟");
        els.btnCall.textContent = `${label} ${act.call_cost}`;
      } else {
        els.btnCall.textContent = "跟注";
      }

      els.btnRaise.disabled = !act.raise_options || act.raise_options.length === 0;
      els.btnPk.disabled = !act.can_pk;
      els.btnPk.textContent = act.can_pk ? `比牌 ${act.call_cost}` : (room.round_num < 2 ? "第2轮比牌" : "比牌");
      if (!act.can_call) closePopover();
    } else {
      els.dockPlaying.classList.add("hidden");
      els.dockLobby.classList.remove("hidden");
      closePopover();

      els.btnStartHand.classList.toggle("hidden", !amHost);
      els.btnStartHand.disabled = !act.can_start;
      els.btnStartHand.textContent = room.hand_number > 0 ? "下一局" : "开始游戏";

      if (els.btnPauseAuto) {
        const autoPaused = Boolean(
          amHost &&
          room.status === "showdown" &&
          room.hand_number > 0 &&
          room.auto_next_paused &&
          Number((room.config && room.config.auto_next_seconds) || 0) > 0
        );
        const showPause = act.can_pause_auto_next || autoPaused;
        els.btnPauseAuto.classList.toggle("hidden", !showPause);
        els.btnPauseAuto.disabled = autoPaused;
        els.btnPauseAuto.textContent = autoPaused ? "已暂停" : "⏸ 暂停";
      }
      if (els.btnRequestPause) {
        els.btnRequestPause.classList.toggle("hidden", !act.can_request_pause);
        if (act.can_request_pause && state.autoNextDeadlineMs === null) {
          els.btnRequestPause.textContent = "✋ 请求暂停";
        }
      }

      const showReadyBtn = !amHost && act.can_ready;
      els.btnReady.classList.toggle("hidden", !showReadyBtn);
      if (showReadyBtn) {
        els.btnReady.textContent = act.is_ready ? "取消准备" : "准备";
        els.btnReady.className = act.is_ready ? "btn btn-secondary" : "btn btn-primary";
      }

      const canAddBot = amHost && room.players.length < room.config.max_players;
      els.btnAddBot.classList.toggle("hidden", !canAddBot);
      els.btnGrantChips.classList.toggle("hidden", !act.can_grant);
      els.btnBorrowChips.classList.toggle("hidden", !act.can_borrow);
      els.btnShowLastReveal.classList.toggle("hidden", !room.last_result);

      const visibleLobbyBtns = els.dockLobby.querySelectorAll(".btn:not(.hidden)").length;
      els.dockLobby.classList.toggle("is-crowded", visibleLobbyBtns >= 5);

      // 收到其他玩家请求暂停时，弹窗提醒房主及全房
      const preq = room.pause_request_event;
      if (preq && preq.id !== state.lastPauseReqId) {
        state.lastPauseReqId = preq.id;
        if (preq.player_id !== room.me) {
          showToast(`✋ ${preq.player_name} 请求暂停下一局倒计时`);
        }
      }

      const myPending = room.my_pending_loans || [];
      let hintText = "";
      let centerHintText = "";
      if (myPending.length) {
        hintText = `已向 ${myPending[0].lender_name} 发起借款 ${myPending[0].amount}，等待确认`;
      } else if (act.is_busted) {
        hintText = "筹码不足底注，下一局将观战";
      } else if (room.players.length < 2) {
        centerHintText = `人数不足（${room.players.length}/${room.config.max_players}），请邀请好友或添加机器人`;
      } else if (room.hand_number > 0) {
        if (act.start_block_reason) hintText = act.start_block_reason;
        else hintText = "";
      } else if (amHost) {
        hintText = act.can_start ? "" : (act.start_block_reason || "等待玩家准备...");
      } else if (!act.is_ready) {
        hintText = "请点击准备";
      } else {
        hintText = "已准备，等待房主开始";
      }
      els.waitingHint.textContent = hintText;
      els.waitingHint.classList.toggle("hidden", !hintText);
      els.tableCenterHint.textContent = centerHintText;
      els.tableCenterHint.classList.toggle("hidden", !centerHintText);
    }

    if (isHeldForPk) {
      stopAutoNextCountdown();
    } else {
      syncAutoNextCountdown(room);
    }

    // 同步待确认借款弹窗 & 若账单弹窗已打开则实时刷新
    syncIncomingLoanModal(room);
    if (!els.ledgerModal.classList.contains("hidden")) {
      renderLedger(room);
    }

    // 日志
    els.logList.innerHTML = "";
    room.logs.forEach((item) => {
      const div = document.createElement("div");
      div.className = "log-item " + (item.kind || "info");
      div.textContent = item.text;
      els.logList.appendChild(div);
    });
    els.logList.scrollTop = els.logList.scrollHeight;
  }

  // ==================== 加注 / 比牌浮层 ====================
  function openRaisePopover() {
    if (!state.room) return;
    const opts = state.room.my_actions.raise_options || [];
    if (!opts.length) return;
    els.popoverTitle.textContent = "加注";
    els.popoverBody.innerHTML = "";
    const mePlayer = state.room.players.find((p) => p.player_id === state.room.me);
    const hasSeen = Boolean(mePlayer && mePlayer.has_seen);
    opts.forEach((o) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-gold btn-sm";
      btn.textContent = hasSeen ? `${o.cost}` : `闷${o.cost}`;
      btn.addEventListener("click", () => {
        sendWS({ type: "raise", stake: o.stake });
        closePopover();
      });
      els.popoverBody.appendChild(btn);
    });
    els.popoverPanel.classList.remove("hidden");
  }

  function openPkPopover() {
    if (!state.room) return;
    const targets = state.room.my_actions.pk_targets || [];
    if (!targets.length) return;
    if (targets.length === 1) {
      sendWS({ type: "pk", target_id: targets[0].player_id });
      return;
    }
    els.popoverTitle.textContent = "选择比牌对手";
    els.popoverBody.innerHTML = "";
    targets.forEach((t) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-pk btn-sm";
      btn.textContent = `⚔️ 挑战 ${t.name}`;
      btn.addEventListener("click", () => {
        sendWS({ type: "pk", target_id: t.player_id });
        closePopover();
      });
      els.popoverBody.appendChild(btn);
    });
    els.popoverPanel.classList.remove("hidden");
  }

  function closePopover() {
    els.popoverPanel.classList.add("hidden");
  }

  // ==================== 事件绑定 ====================
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  if (els.btnToggleAdvanced && els.lobbyAdvancedSettings) {
    els.btnToggleAdvanced.addEventListener("click", () => {
      const willShow = els.lobbyAdvancedSettings.classList.contains("hidden");
      els.lobbyAdvancedSettings.classList.toggle("hidden", !willShow);
      els.btnToggleAdvanced.setAttribute("aria-expanded", willShow ? "true" : "false");
      if (els.advChevron) els.advChevron.textContent = willShow ? "收起 ▴" : "展开 ▾";
    });
  }

  els.btnCreateRoom.addEventListener("click", () => {
    const name = getNickname();
    if (!name) return;
    sendWS({
      type: "create_room",
      name,
      player_id: state.playerId || undefined,
      config: {
        ante: Number(els.cfgAnte.value),
        max_bet: Number(els.cfgMaxBet.value),
        starting_chips: Number(els.cfgChips.value),
        max_rounds: Number(els.cfgRounds.value),
        turn_timeout: Number(els.cfgTurnTimeout ? els.cfgTurnTimeout.value : 30),
        auto_next_seconds: Number(els.cfgAutoNext ? els.cfgAutoNext.value : 30),
        ai_speed: els.cfgAiSpeed.value,
        rule_235_beats_leopard: els.cfg235.checked,
      },
    });
  });

  els.btnJoinRoom.addEventListener("click", () => {
    const name = getNickname();
    if (!name) return;
    const code = els.roomCodeInput.value.trim().toUpperCase();
    if (code.length < 4) {
      showToast("请输入正确的房间号", true);
      els.roomCodeInput.focus();
      return;
    }
    sendWS({
      type: "join_room",
      room_code: code,
      name,
      player_id: state.playerId || undefined,
    });
  });

  els.roomCodeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") els.btnJoinRoom.click();
  });

  els.btnCopyCode.addEventListener("click", () => {
    if (state.roomCode) copyText(state.roomCode, `已复制房间号：${state.roomCode}`);
  });

  els.btnCopyLink.addEventListener("click", () => {
    if (!state.roomCode) return;
    copyText(`${location.origin}/?room=${state.roomCode}`, "已复制邀请链接");
  });

  els.inGameAiSpeed.addEventListener("change", () => {
    sendWS({ type: "set_ai_speed", speed: els.inGameAiSpeed.value });
  });



  // ==================== 音乐与音效设置控制（精简版） ====================
  function syncAudioUI() {
    const track = BGM_TRACKS[sfx.trackIndex] || BGM_TRACKS[0];
    const isPlaying = sfx.bgmEnabled && !sfx.bgmEl.paused && !sfx.userPaused;

    if (els.btnSound) {
      els.btnSound.classList.toggle("is-music-playing", isPlaying);
    }
    if (els.btnSoundLabel) {
      els.btnSoundLabel.textContent = (!sfx.bgmEnabled && !sfx.sfxEnabled) ? "静音" : "音效";
    }
    if (els.btnLobbyAudio) {
      els.btnLobbyAudio.classList.toggle("is-music-playing", isPlaying);
    }
    if (els.lobbyAudioLabel) {
      els.lobbyAudioLabel.textContent = (!sfx.bgmEnabled && !sfx.sfxEnabled) ? "已静音" : (isPlaying ? track.title : "音乐 · 音效");
    }
    if (els.mBtnSoundLabel) {
      els.mBtnSoundLabel.textContent = (!sfx.bgmEnabled && !sfx.sfxEnabled) ? "音乐与音效（静音）" : "音乐与音效";
    }

    if (els.btnBgmToggle) {
      els.btnBgmToggle.textContent = sfx.bgmEnabled ? "开启" : "关闭";
      els.btnBgmToggle.classList.toggle("is-on", sfx.bgmEnabled);
    }
    if (els.btnSfxToggle) {
      els.btnSfxToggle.textContent = sfx.sfxEnabled ? "开启" : "关闭";
      els.btnSfxToggle.classList.toggle("is-on", sfx.sfxEnabled);
    }
    if (els.bgmTrackSelect) {
      els.bgmTrackSelect.value = sfx.bgmChoice;
      syncCustomSelect(els.bgmTrackSelect);
    }
    if (els.bgmVolumeSlider) els.bgmVolumeSlider.value = String(sfx.bgmVolume);
    if (els.bgmVolumeVal) els.bgmVolumeVal.textContent = `${sfx.bgmVolume}%`;
    if (els.sfxVolumeSlider) els.sfxVolumeSlider.value = String(sfx.sfxVolume);
    if (els.sfxVolumeVal) els.sfxVolumeVal.textContent = `${sfx.sfxVolume}%`;
  }

  sfx.onStateChange = syncAudioUI;

  function openAudioModal() {
    syncAudioUI();
    els.audioModal.classList.remove("hidden");
    if (els.btnSound) els.btnSound.setAttribute("aria-expanded", "true");
  }
  function closeAudioModal() {
    els.audioModal.classList.add("hidden");
    if (els.btnSound) els.btnSound.setAttribute("aria-expanded", "false");
  }

  if (els.btnSound) els.btnSound.addEventListener("click", openAudioModal);
  if (els.btnLobbyAudio) els.btnLobbyAudio.addEventListener("click", openAudioModal);
  if (els.btnCloseAudio) els.btnCloseAudio.addEventListener("click", closeAudioModal);
  if (els.audioModal) {
    els.audioModal.querySelector(".modal-backdrop").addEventListener("click", closeAudioModal);
  }
  if (els.btnBgmToggle) {
    els.btnBgmToggle.addEventListener("click", () => { sfx.setBgmEnabled(!sfx.bgmEnabled); });
  }
  if (els.btnSfxToggle) {
    els.btnSfxToggle.addEventListener("click", () => {
      sfx.setSfxEnabled(!sfx.sfxEnabled);
      if (sfx.sfxEnabled) sfx.uiClick();
    });
  }
  if (els.bgmTrackSelect) {
    els.bgmTrackSelect.addEventListener("change", () => {
      const val = els.bgmTrackSelect.value;
      sfx.bgmChoice = val;
      writeAudioPref("zjh_bgm_choice", val);
      if (!sfx.bgmEnabled) sfx.setBgmEnabled(true);
      sfx.userPaused = false;
      if (val === "shuffle") {
        sfx.playMode = "shuffle";
        const nextIdx = sfx._pickNextIndex(1);
        sfx.selectTrack(nextIdx, true);
      } else {
        sfx.playMode = "single";
        sfx.selectTrack(Number(val), true);
      }
    });
  }
  if (els.bgmVolumeSlider) {
    els.bgmVolumeSlider.addEventListener("input", () => sfx.setBgmVolume(els.bgmVolumeSlider.value));
  }
  if (els.sfxVolumeSlider) {
    els.sfxVolumeSlider.addEventListener("input", () => sfx.setSfxVolume(els.sfxVolumeSlider.value));
  }

  // 移动端折叠菜单
  function closeMobileMore() {
    if (!els.mobileMoreMenu) return;
    els.mobileMoreMenu.classList.add("hidden");
    if (els.btnMobileMore) els.btnMobileMore.setAttribute("aria-expanded", "false");
  }
  if (els.btnMobileMore) {
    els.btnMobileMore.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = els.mobileMoreMenu.classList.contains("hidden");
      els.mobileMoreMenu.classList.toggle("hidden", !willOpen);
      els.btnMobileMore.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    document.addEventListener("click", (e) => {
      if (!els.mobileMoreMenu.classList.contains("hidden") && !els.mobileMoreMenu.contains(e.target)) {
        closeMobileMore();
      }
    });
  }
  if (els.btnLedger) {
    els.btnLedger.addEventListener("click", openLedgerModal);
  }
  if (els.btnEditRules) {
    els.btnEditRules.addEventListener("click", openRoomRulesModal);
  }
  if (els.mBtnEditRules) {
    els.mBtnEditRules.addEventListener("click", () => { closeMobileMore(); openRoomRulesModal(); });
  }
  if (els.btnCloseRoomRules) els.btnCloseRoomRules.addEventListener("click", closeRoomRulesModal);
  if (els.btnCancelRoomRules) els.btnCancelRoomRules.addEventListener("click", closeRoomRulesModal);
  if (els.roomRulesModal) {
    els.roomRulesModal.querySelector(".modal-backdrop").addEventListener("click", closeRoomRulesModal);
  }
  if (els.btnSaveRoomRules) {
    els.btnSaveRoomRules.addEventListener("click", () => {
      sendWS({
        type: "update_rules",
        config: {
          ante: Number(els.editAnte.value),
          max_bet: Number(els.editMaxBet.value),
          max_rounds: Number(els.editMaxRounds.value),
          turn_timeout: Number(els.editTurnTimeout.value),
          auto_next_seconds: Number(els.editAutoNext.value),
          ai_speed: els.editAiSpeed.value,
          rule_235_beats_leopard: els.edit235.checked,
        },
      });
      closeRoomRulesModal();
    });
  }
  if (els.btnAutoPlay) {
    els.btnAutoPlay.addEventListener("click", () => sendWS({ type: "toggle_auto_play" }));
  }
  if (els.mBtnAutoPlay) {
    els.mBtnAutoPlay.addEventListener("click", () => { closeMobileMore(); sendWS({ type: "toggle_auto_play" }); });
  }
  if (els.btnBossKey) {
    els.btnBossKey.addEventListener("click", enterBossMode);
  }
  if (els.mBtnBossKey) {
    els.mBtnBossKey.addEventListener("click", () => { closeMobileMore(); enterBossMode(); });
  }
  if (els.btnExitBoss) {
    els.btnExitBoss.addEventListener("click", exitBossMode);
  }

  function openRoomRulesModal() {
    if (!state.room) return;
    const cfg = state.room.config || {};
    els.editAnte.value = cfg.ante || 10;
    els.editMaxBet.value = cfg.max_bet || 200;
    els.editMaxRounds.value = cfg.max_rounds || 15;
    els.editTurnTimeout.value = cfg.turn_timeout ?? 30;
    els.editAutoNext.value = cfg.auto_next_seconds ?? 30;
    els.editAiSpeed.value = cfg.ai_speed || "normal";
    els.edit235.checked = Boolean(cfg.rule_235_beats_leopard);
    els.roomRulesModal.classList.remove("hidden");
  }
  function closeRoomRulesModal() {
    if (els.roomRulesModal) els.roomRulesModal.classList.add("hidden");
  }

  // ==================== 后台标签页标题闪烁提醒 ====================
  const BASE_DOC_TITLE = document.title;
  let titleBlinkTimer = null;
  let titleBlinkFlag = false;
  let isMyTurnAlertPending = false;

  function stopTitleBlink() {
    if (titleBlinkTimer) {
      clearInterval(titleBlinkTimer);
      titleBlinkTimer = null;
    }
    titleBlinkFlag = false;
    if (!bossActive) document.title = BASE_DOC_TITLE;
  }

  function syncBackgroundTurnAlert(shouldAlert) {
    isMyTurnAlertPending = shouldAlert;
    if (shouldAlert && document.hidden && !bossActive) {
      if (!titleBlinkTimer) {
        titleBlinkTimer = setInterval(() => {
          titleBlinkFlag = !titleBlinkFlag;
          document.title = titleBlinkFlag ? "【轮到你！】摸鱼炸金花" : BASE_DOC_TITLE;
        }, 700);
      }
    } else {
      stopTitleBlink();
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) stopTitleBlink();
    else if (isMyTurnAlertPending && !bossActive) syncBackgroundTurnAlert(true);
  });

  // ==================== 摸鱼老板键（假 Excel + 自动静音 + 自动 AI 托管） ====================
  let bossActive = false;
  let bossAutoEnabledHosting = false;
  let bossPrevBgmPlaying = false;
  let bossPrevSfxEnabled = true;
  let lastEscTime = 0;

  function populateBossSheet() {
    if (!els.bossSheetBody || els.bossSheetBody.children.length > 0) return;
    const rows = [
      ["部门 / 区域", "Q3 实际(万)", "Q4 预算(万)", "差异(万)", "费用率", "环比", "状态"],
      ["华东大区", "1,284.5", "1,350.0", "65.5", "14.2%", "+5.1%", "正常"],
      ["华南大区", "962.8", "1,020.0", "57.2", "15.8%", "+6.0%", "正常"],
      ["华北大区", "845.2", "810.0", "-35.2", "17.4%", "-4.2%", "待复盘"],
      ["西南大区", "538.4", "560.0", "21.6", "13.9%", "+4.0%", "正常"],
      ["供应链物流", "412.0", "405.0", "-7.0", "9.6%", "-1.7%", "关注"],
      ["研发与运维", "620.3", "635.0", "14.7", "11.1%", "+2.4%", "正常"],
      ["市场与渠道", "318.9", "340.0", "21.1", "18.5%", "+6.6%", "正常"],
      ["客户成功部", "205.6", "210.0", "4.4", "8.4%", "+2.1%", "正常"],
      ["海外业务组", "189.4", "220.0", "30.6", "16.1%", "+16.2%", "推进中"],
      ["行政与人力", "142.8", "145.0", "2.2", "5.2%", "+1.5%", "正常"],
      ["合计", "5,519.9", "5,695.0", "175.1", "13.8%", "+3.2%", "已核对"],
    ];
    for (let r = 0; r < 22; r++) {
      const tr = document.createElement("tr");
      if (r === 0) tr.className = "is-head";
      if (r === rows.length - 1) tr.className = "is-total";
      const data = rows[r] || ["", "", "", "", "", "", ""];
      const numCell = document.createElement("td");
      numCell.className = "row-num";
      numCell.textContent = String(r + 1);
      tr.appendChild(numCell);
      data.forEach((val, c) => {
        const td = document.createElement("td");
        td.textContent = val;
        if (r > 0 && r < rows.length && c >= 1 && c <= 5) td.classList.add("num");
        if (r > 0 && c === 3 && String(val).startsWith("-")) td.classList.add("neg");
        else if (r > 0 && c === 3 && val) td.classList.add("pos");
        if (r === 5 && c === 3) td.classList.add("sel");
        tr.appendChild(td);
      });
      els.bossSheetBody.appendChild(tr);
    }
  }

  function enterBossMode() {
    if (bossActive || !els.bossOverlay) return;
    populateBossSheet();
    bossActive = true;
    stopTitleBlink();
    document.title = "2026_Q4_区域运营与成本核算表.xlsx - Excel";
    els.bossOverlay.classList.remove("hidden");
    els.bossOverlay.setAttribute("aria-hidden", "false");

    // 临时静音（不写入 localStorage 偏好）
    bossPrevBgmPlaying = sfx.bgmEnabled && !sfx.bgmEl.paused && !sfx.userPaused;
    bossPrevSfxEnabled = sfx.sfxEnabled;
    if (bossPrevBgmPlaying) {
      sfx._fadeBgmTo(0, 0.08);
      setTimeout(() => { if (bossActive) sfx.bgmEl.pause(); }, 90);
    }
    if (sfx.sfxGain && sfx.ctx) {
      const now = sfx.ctx.currentTime;
      sfx.sfxGain.gain.cancelScheduledValues(now);
      sfx.sfxGain.gain.setValueAtTime(0, now);
    }

    // 自动开启 AI 托管
    bossAutoEnabledHosting = false;
    if (state.room) {
      const me = state.room.players.find((p) => p.player_id === state.room.me);
      if (me && !me.auto_play) {
        bossAutoEnabledHosting = true;
        sendWS({ type: "toggle_auto_play", enabled: true });
      }
    }
    if (els.bossHostingHint) {
      els.bossHostingHint.textContent = bossAutoEnabledHosting
        ? "已自动开启托管 · 按 Esc 返回"
        : "按 Esc 返回";
    }
  }

  function exitBossMode() {
    if (!bossActive || !els.bossOverlay) return;
    bossActive = false;
    els.bossOverlay.classList.add("hidden");
    els.bossOverlay.setAttribute("aria-hidden", "true");
    document.title = BASE_DOC_TITLE;

    // 恢复音频
    if (sfx.sfxGain && sfx.ctx && bossPrevSfxEnabled) {
      const now = sfx.ctx.currentTime;
      sfx.sfxGain.gain.cancelScheduledValues(now);
      sfx.sfxGain.gain.setValueAtTime(sfx._computeSfxTargetGain(), now);
    }
    if (bossPrevBgmPlaying && sfx.bgmEnabled && !sfx.userPaused) {
      sfx.bgmEl.play().then(() => sfx._fadeBgmTo(sfx._computeBgmTargetGain(), 0.35)).catch(() => {});
    }

    // 若是老板键自动开启的托管，返回时自动解除
    if (bossAutoEnabledHosting) {
      bossAutoEnabledHosting = false;
      if (state.room) sendWS({ type: "toggle_auto_play", enabled: false });
    }
    if (isMyTurnAlertPending && document.hidden) syncBackgroundTurnAlert(true);
  }
  if (els.mBtnLedger) {
    els.mBtnLedger.addEventListener("click", () => { closeMobileMore(); openLedgerModal(); });
  }
  if (els.mBtnCopyLink) {
    els.mBtnCopyLink.addEventListener("click", () => { closeMobileMore(); els.btnCopyLink.click(); });
  }
  if (els.mAiSpeed) {
    els.mAiSpeed.addEventListener("change", () => {
      sendWS({ type: "set_ai_speed", speed: els.mAiSpeed.value });
      closeMobileMore();
    });
  }
  if (els.mBtnSound) {
    els.mBtnSound.addEventListener("click", () => { closeMobileMore(); openAudioModal(); });
  }
  if (els.mBtnRules) {
    els.mBtnRules.addEventListener("click", () => { closeMobileMore(); openRules(); });
  }
  if (els.mBtnLeave) {
    els.mBtnLeave.addEventListener("click", () => { closeMobileMore(); openLeaveModal(); });
  }

  els.btnToggleLog.addEventListener("click", () => { closeMobileMore(); els.sidePanel.classList.toggle("open"); });
  els.btnCloseSide.addEventListener("click", () => els.sidePanel.classList.remove("open"));

  els.btnLeave.addEventListener("click", openLeaveModal);
  els.btnCancelLeave.addEventListener("click", closeLeaveModal);
  els.btnCancelLeaveX.addEventListener("click", closeLeaveModal);
  els.leaveModal.querySelector(".modal-backdrop").addEventListener("click", closeLeaveModal);
  els.btnConfirmLeave.addEventListener("click", () => {
    closeLeaveModal();
    sendWS({ type: "leave_room" });
  });

  els.myInfoRow.addEventListener("click", () => {
    if (!state.room) return;
    const me = state.room.players.find((p) => p.player_id === state.room.me);
    if (me) openPlayerHistoryModal(me);
  });
  els.myPkWinBadge.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!state.room) return;
    const me = state.room.players.find((p) => p.player_id === state.room.me);
    if (me) openPkWinsModal(me);
  });

  els.btnCloseInfo.addEventListener("click", closeInfoModal);
  els.infoModal.querySelector(".modal-backdrop").addEventListener("click", closeInfoModal);

  els.btnStartHand.addEventListener("click", () => sendWS({ type: "start_hand" }));
  if (els.btnPauseAuto) {
    els.btnPauseAuto.addEventListener("click", () => sendWS({ type: "pause_auto_next" }));
  }
  if (els.btnRequestPause) {
    els.btnRequestPause.addEventListener("click", () => {
      sendWS({ type: "request_pause_auto_next" });
      showToast("已向房主发送暂停请求");
    });
  }
  els.btnReady.addEventListener("click", () => {
    const willReady = Boolean(state.room && state.room.my_actions && !state.room.my_actions.is_ready);
    sfx.readyToggle(willReady);
    sendWS({ type: "toggle_ready" });
  });
  els.btnAddBot.addEventListener("click", () => sendWS({ type: "add_bot" }));
  els.btnGrantChips.addEventListener("click", openGrantModal);
  els.btnBorrowChips.addEventListener("click", openLoanModal);
  els.btnShowLastReveal.addEventListener("click", () => {
    if (state.room && state.room.last_result) openShowdownModal(state.room);
  });

  // 全局账单弹窗事件
  els.btnCloseLedger.addEventListener("click", closeLedgerModal);
  els.ledgerModal.querySelector(".modal-backdrop").addEventListener("click", closeLedgerModal);

  // 房主发筹码弹窗事件
  els.btnCloseGrant.addEventListener("click", closeGrantModal);
  els.btnCancelGrant.addEventListener("click", closeGrantModal);
  els.grantModal.querySelector(".modal-backdrop").addEventListener("click", closeGrantModal);
  document.querySelectorAll(".grant-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => { els.grantAmountInput.value = btn.dataset.amount; });
  });
  els.btnConfirmGrant.addEventListener("click", () => {
    const amount = Number(els.grantAmountInput.value);
    if (!Number.isInteger(amount) || amount < 10 || amount > 50000) {
      showToast("请输入 10 ~ 50000 之间的整数筹码", true);
      return;
    }
    sendWS({ type: "host_grant_chips", amount });
    closeGrantModal();
  });

  // 向真人玩家借款弹窗事件
  els.btnCloseLoan.addEventListener("click", closeLoanModal);
  els.btnCancelLoan.addEventListener("click", closeLoanModal);
  els.loanModal.querySelector(".modal-backdrop").addEventListener("click", closeLoanModal);
  document.querySelectorAll(".loan-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => { els.loanAmountInput.value = btn.dataset.amount; });
  });
  els.btnConfirmLoan.addEventListener("click", () => {
    if (!state.selectedLenderId) {
      showToast("请先选择出借人", true);
      return;
    }
    const amount = Number(els.loanAmountInput.value);
    const minAnte = state.room ? state.room.config.ante : 10;
    if (!Number.isInteger(amount) || amount < minAnte || amount > 50000) {
      showToast(`请输入 ${minAnte} ~ 50000 之间的整数借款额`, true);
      return;
    }
    sendWS({ type: "request_loan", lender_id: state.selectedLenderId, amount });
    closeLoanModal();
  });

  // 收到借款请求确认弹窗事件
  els.btnRejectLoan.addEventListener("click", () => {
    sfx.loanReject();
    if (state.activeIncomingLoanId) {
      sendWS({ type: "respond_loan", loan_id: state.activeIncomingLoanId, accept: false });
    }
    closeLoanIncomingModal();
  });
  els.btnAcceptLoan.addEventListener("click", () => {
    if (state.activeIncomingLoanId) {
      sendWS({ type: "respond_loan", loan_id: state.activeIncomingLoanId, accept: true });
    }
    closeLoanIncomingModal();
  });
  els.resultBanner.addEventListener("click", () => {
    if (state.room && state.room.last_result) openShowdownModal(state.room);
  });

  els.btnLook.addEventListener("click", () => sendWS({ type: "look" }));
  els.btnFold.addEventListener("click", () => sendWS({ type: "fold" }));
  els.btnCall.addEventListener("click", () => sendWS({ type: "call" }));
  els.btnRaise.addEventListener("click", openRaisePopover);
  els.btnPk.addEventListener("click", openPkPopover);
  els.popoverClose.addEventListener("click", closePopover);

  els.btnClosePk.addEventListener("click", () => {
    finishPkRevealAndFlush();
  });
  els.pkModal.querySelector(".modal-backdrop").addEventListener("click", () => els.btnClosePk.click());

  els.btnShowdownNext.addEventListener("click", () => {
    closeShowdownModal();
    sendWS({ type: "start_hand" });
  });
  els.btnCloseShowdown.addEventListener("click", closeShowdownModal);
  els.showdownModal.querySelector(".modal-backdrop").addEventListener("click", closeShowdownModal);

  document.querySelectorAll(".quick-pill").forEach((pill) => {
    pill.addEventListener("click", () => sendWS({ type: "chat", text: pill.dataset.chat }));
  });

  els.chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    sendWS({ type: "chat", text });
    els.chatInput.value = "";
  });

  const openRules = () => els.rulesModal.classList.remove("hidden");
  const closeRules = () => els.rulesModal.classList.add("hidden");
  els.btnLobbyRules.addEventListener("click", openRules);
  els.btnRules.addEventListener("click", openRules);
  els.btnCloseRules.addEventListener("click", closeRules);
  els.rulesModal.querySelector(".modal-backdrop").addEventListener("click", closeRules);

  // ==================== 初始化 ====================
  if (els.btnRandomName) {
    els.btnRandomName.addEventListener("click", rollRandomNickname);
  }
  if (state.playerName) els.nicknameInput.value = state.playerName;
  const urlRoom = new URLSearchParams(location.search).get("room");
  if (urlRoom && !state.roomCode) {
    els.roomCodeInput.value = urlRoom.toUpperCase();
    switchTab("join");
  }

  // 大厅加载时立即尝试自动播放 BGM；若被浏览器策略拦截，则在首次有效交互时自动解锁并淡入
  const removeGestureUnlock = () => {
    document.removeEventListener("pointerdown", firstGestureUnlock, true);
    document.removeEventListener("touchend", firstGestureUnlock, true);
    document.removeEventListener("click", firstGestureUnlock, true);
    document.removeEventListener("keydown", firstGestureUnlock, true);
  };
  const firstGestureUnlock = (e) => {
    const tgt = e.target;
    if (tgt && typeof tgt.closest === "function" && tgt.closest("#btn-bgm-toggle")) {
      sfx.userUnlocked = true;
      removeGestureUnlock();
      return;
    }
    if (!sfx.bgmEnabled || sfx.userPaused) {
      removeGestureUnlock();
      return;
    }
    sfx.unlockAndAutoStart(false).then((started) => {
      if (started) removeGestureUnlock();
    });
  };
  document.addEventListener("pointerdown", firstGestureUnlock, true);
  document.addEventListener("touchend", firstGestureUnlock, true);
  document.addEventListener("click", firstGestureUnlock, true);
  document.addEventListener("keydown", firstGestureUnlock, true);
  sfx.unlockAndAutoStart(true).then((started) => {
    if (started) removeGestureUnlock();
  });

  document.addEventListener("keydown", (e) => {
    // 老板键状态下按 Esc 退出伪装
    if (bossActive) {
      if (e.key === "Escape") exitBossMode();
      return;
    }

    if (e.key === "Escape") {
      if (els.audioModal && !els.audioModal.classList.contains("hidden")) {
        closeAudioModal();
        return;
      }
      if (els.roomRulesModal && !els.roomRulesModal.classList.contains("hidden")) {
        closeRoomRulesModal();
        return;
      }
      if (els.ledgerModal && !els.ledgerModal.classList.contains("hidden")) {
        closeLedgerModal();
        return;
      }
      if (els.rulesModal && !els.rulesModal.classList.contains("hidden")) {
        closeRules();
        return;
      }
      if (els.infoModal && !els.infoModal.classList.contains("hidden")) {
        closeInfoModal();
        return;
      }
      // 无弹窗时连按两次 Esc 触发老板键
      const now = Date.now();
      if (now - lastEscTime < 450) {
        lastEscTime = 0;
        enterBossMode();
      } else {
        lastEscTime = now;
      }
      return;
    }

    // 输入框内不触发牌桌快捷键
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target && e.target.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!state.room || state.room.status !== "playing") return;

    const k = e.key.toLowerCase();
    if (k === "l" && !els.btnLook.disabled) {
      els.btnLook.click();
    } else if ((k === "c" || k === " ") && !els.btnCall.disabled) {
      e.preventDefault();
      els.btnCall.click();
    } else if (k === "f" && !els.btnFold.disabled) {
      els.btnFold.click();
    } else if (k === "r" && !els.btnRaise.disabled) {
      els.btnRaise.click();
    } else if (k === "p" && !els.btnPk.disabled) {
      els.btnPk.click();
    }
  });

  window.addEventListener("resize", () => {
    if (state.room) layoutOpponentSeats();
  });

  // 轻量化 UI 点击反馈（只针对常见切换按钮，不打扰牌局核心音效）
  document.querySelectorAll(".tab-btn, .quick-pill").forEach((btn) => {
    btn.addEventListener("click", () => sfx.uiClick());
  });

  // ==================== 手柄支持（动态监测 / 按键提示 / 鼠标点击退出） ====================
  const gp = {
    active: false,
    family: "xbox",
    rafId: null,
    prevButtons: new Map(),
    dirRepeatAt: 0,
    lastHintAt: 0,
    popFocusIdx: 0,
    lastPopVisible: false,
    hintEls: [],
  };

  const GP_GLYPHS = {
    xbox: {
      a: ["A", "a"], b: ["B", "b"], x: ["X", "x"], y: ["Y", "y"],
      lb: ["LB", "sys"], rb: ["RB", "sys"], lt: ["LT", "sys"], rt: ["RT", "sys"],
      view: ["View", "sys"], menu: ["Menu", "sys"],
    },
    ps: {
      a: ["×", "ps-a"], b: ["○", "ps-b"], x: ["□", "ps-x"], y: ["△", "ps-y"],
      lb: ["L1", "sys"], rb: ["R1", "sys"], lt: ["L2", "sys"], rt: ["R2", "sys"],
      view: ["Share", "sys"], menu: ["Opt", "sys"],
    },
  };

  function gpDetectFamily(id) {
    const s = id || "";
    if (/xbox|xinput|\b045e\b/i.test(s)) return "xbox";
    return /dualshock|dualsense|playstation|sony|\b054c\b/i.test(s) ? "ps" : "xbox";
  }

  function gpIsVisible(el) {
    return Boolean(el && !el.classList.contains("hidden") && el.getClientRects().length > 0);
  }

  function gpSafeClick(el) {
    if (!gpIsVisible(el) || el.disabled) return false;
    el.click();
    return true;
  }

  function gpClearHints() {
    gp.hintEls.forEach((el) => {
      el.removeAttribute("data-gp-hint");
      el.removeAttribute("data-gp-tone");
      el.removeAttribute("data-gp-pos");
      el.classList.remove("gp-focused");
    });
    gp.hintEls = [];
  }

  function gpMarkHint(el, key, { corner = false, focus = false } = {}) {
    if (!el || !gpIsVisible(el)) return;
    const [label, tone] = (GP_GLYPHS[gp.family] || GP_GLYPHS.xbox)[key] || [key.toUpperCase(), "sys"];
    el.setAttribute("data-gp-hint", label);
    el.setAttribute("data-gp-tone", tone);
    if (corner) el.setAttribute("data-gp-pos", "corner");
    else el.removeAttribute("data-gp-pos");
    if (focus) el.classList.add("gp-focused");
    else el.classList.remove("gp-focused");
    gp.hintEls.push(el);
  }

  function gpTopModal() {
    const list = [
      [els.leaveModal, closeLeaveModal],
      [els.loanIncomingModal, closeLoanIncomingModal],
      [els.pkModal, finishPkRevealAndFlush],
      [els.showdownModal, closeShowdownModal],
      [els.audioModal, closeAudioModal],
      [els.roomRulesModal, closeRoomRulesModal],
      [els.grantModal, closeGrantModal],
      [els.loanModal, closeLoanModal],
      [els.ledgerModal, closeLedgerModal],
      [els.rulesModal, closeRules],
      [els.infoModal, closeInfoModal],
    ];
    for (const [el, closer] of list) {
      if (el && !el.classList.contains("hidden")) return { el, closer };
    }
    return null;
  }

  function gpPopoverButtons() {
    return Array.from(els.popoverBody.querySelectorAll("button")).filter((b) => gpIsVisible(b) && !b.disabled);
  }

  function refreshGamepadHints() {
    gpClearHints();
    if (!gp.active) return;

    if (bossActive) {
      gpMarkHint(els.btnExitBoss, "b");
      return;
    }

    const modal = gpTopModal();
    if (modal) {
      const m = modal.el;
      if (m === els.leaveModal) {
        gpMarkHint(els.btnConfirmLeave, "a");
        gpMarkHint(els.btnCancelLeave, "b");
      } else if (m === els.loanIncomingModal) {
        gpMarkHint(els.btnAcceptLoan, "a");
        gpMarkHint(els.btnRejectLoan, "b");
      } else if (m === els.pkModal) {
        gpMarkHint(els.btnClosePk, "a");
      } else if (m === els.showdownModal) {
        if (gpIsVisible(els.btnShowdownNext)) gpMarkHint(els.btnShowdownNext, "a");
        gpMarkHint(els.btnCloseShowdown, "b");
      } else {
        const closeBtn = m.querySelector("#btn-close-audio, #btn-close-room-rules, #btn-close-grant, #btn-close-loan, #btn-close-ledger, #btn-close-rules, #btn-close-info");
        gpMarkHint(closeBtn, "b");
      }
      return;
    }

    if (els.tableView.classList.contains("hidden")) {
      const activeTab = document.querySelector(".tab-btn.active")?.dataset.tab || "create";
      gpMarkHint(els.btnRandomName, "x", { corner: true });
      const tabs = document.querySelectorAll(".tab-btn");
      if (tabs[0]) gpMarkHint(tabs[0], "lb");
      if (tabs[1]) gpMarkHint(tabs[1], "rb");
      if (activeTab === "join") {
        gpMarkHint(els.btnJoinRoom, "a");
      } else {
        const advLeft = els.btnToggleAdvanced?.querySelector(".adv-toggle-left");
        gpMarkHint(advLeft, "y");
        gpMarkHint(els.btnCreateRoom, "a");
      }
      gpMarkHint(els.btnLobbyAudio, "lt");
      gpMarkHint(els.btnLobbyRules, "rt");
      return;
    }

    if (gpIsVisible(els.popoverPanel)) {
      const btns = gpPopoverButtons();
      if (btns.length) {
        gp.popFocusIdx = Math.max(0, Math.min(btns.length - 1, gp.popFocusIdx));
        gpMarkHint(btns[gp.popFocusIdx], "a", { focus: true });
      }
      gpMarkHint(els.popoverClose, "b");
      return;
    }

    gpMarkHint(els.btnLedger, "lt");
    gpMarkHint(els.btnRules, "rt");
    gpMarkHint(els.btnAutoPlay, "view");
    gpMarkHint(els.btnSound, "menu");
    gpMarkHint(els.btnLeave, "lb");

    if (state.room && state.room.status === "playing") {
      gpMarkHint(els.btnLook, "x");
      gpMarkHint(els.btnFold, "b");
      gpMarkHint(els.btnCall, "a");
      gpMarkHint(els.btnRaise, "y");
      gpMarkHint(els.btnPk, "rb");
    } else {
      if (gpIsVisible(els.btnStartHand)) gpMarkHint(els.btnStartHand, "a");
      else if (gpIsVisible(els.btnReady)) gpMarkHint(els.btnReady, "a");
      if (gpIsVisible(els.btnPauseAuto)) gpMarkHint(els.btnPauseAuto, "b");
      else if (gpIsVisible(els.btnRequestPause)) gpMarkHint(els.btnRequestPause, "b");
      gpMarkHint(els.btnShowLastReveal, "x");
      gpMarkHint(els.btnAddBot, "y");
    }
  }

  function enterGamepadMode(family) {
    const wasActive = gp.active;
    gp.family = family || gp.family;
    gp.active = true;
    document.body.classList.add("gamepad-mode");
    refreshGamepadHints();
    if (!wasActive) {
      showToast("已进入手柄模式（点击鼠标任意位置退出）");
    }
  }

  function exitGamepadMode() {
    if (!gp.active) return;
    gp.active = false;
    gp.popFocusIdx = 0;
    document.body.classList.remove("gamepad-mode");
    gpClearHints();
  }

  function gpScrollModal(modalEl, deltaY) {
    const target = modalEl.querySelector(".ledger-body, .rules-body, .info-modal-body, .showdown-list, .modal-content, .showdown-card");
    if (target) target.scrollBy({ top: deltaY, behavior: "smooth" });
  }

  function gpHandleDirection(dx, dy) {
    if (bossActive) return;
    const modal = gpTopModal();
    if (modal) {
      if (dy !== 0) gpScrollModal(modal.el, dy * 160);
      return;
    }
    if (els.tableView.classList.contains("hidden")) {
      if (dx !== 0) switchTab(dx < 0 ? "create" : "join");
      return;
    }
    if (gpIsVisible(els.popoverPanel)) {
      const btns = gpPopoverButtons();
      if (!btns.length) return;
      const step = dx !== 0 ? dx : dy;
      gp.popFocusIdx = (gp.popFocusIdx + step + btns.length) % btns.length;
      refreshGamepadHints();
    }
  }

  function gpHandleButton(idx) {
    if (bossActive) {
      if (idx === 1 || idx === 8) exitBossMode();
      return;
    }

    const modal = gpTopModal();
    if (modal) {
      const m = modal.el;
      if (m === els.leaveModal) {
        if (idx === 0) gpSafeClick(els.btnConfirmLeave);
        else if (idx === 1) gpSafeClick(els.btnCancelLeave);
      } else if (m === els.loanIncomingModal) {
        if (idx === 0) gpSafeClick(els.btnAcceptLoan);
        else if (idx === 1) gpSafeClick(els.btnRejectLoan);
      } else if (m === els.pkModal) {
        if (idx === 0 || idx === 1) gpSafeClick(els.btnClosePk);
      } else if (m === els.showdownModal) {
        if (idx === 0) gpSafeClick(els.btnShowdownNext);
        else if (idx === 1) gpSafeClick(els.btnCloseShowdown);
      } else if (idx === 1) {
        modal.closer();
      }
      return;
    }

    if (els.tableView.classList.contains("hidden")) {
      const activeTab = document.querySelector(".tab-btn.active")?.dataset.tab || "create";
      if (idx === 0) gpSafeClick(activeTab === "join" ? els.btnJoinRoom : els.btnCreateRoom);
      else if (idx === 2) gpSafeClick(els.btnRandomName);
      else if (idx === 3 && activeTab === "create") gpSafeClick(els.btnToggleAdvanced);
      else if (idx === 4) switchTab("create");
      else if (idx === 5) switchTab("join");
      else if (idx === 6) gpSafeClick(els.btnLobbyAudio);
      else if (idx === 7) gpSafeClick(els.btnLobbyRules);
      return;
    }

    if (gpIsVisible(els.popoverPanel)) {
      if (idx === 1) { closePopover(); return; }
      if (idx === 0) {
        const btns = gpPopoverButtons();
        if (btns[gp.popFocusIdx]) btns[gp.popFocusIdx].click();
      }
      return;
    }

    if (idx === 4) { gpSafeClick(els.btnLeave); return; }
    if (idx === 6) { gpSafeClick(els.btnLedger); return; }
    if (idx === 7) { gpSafeClick(els.btnRules); return; }
    if (idx === 8) { gpSafeClick(els.btnAutoPlay); return; }
    if (idx === 9) { gpSafeClick(els.btnSound); return; }

    if (state.room && state.room.status === "playing") {
      if (idx === 0) gpSafeClick(els.btnCall);
      else if (idx === 1) gpSafeClick(els.btnFold);
      else if (idx === 2) gpSafeClick(els.btnLook);
      else if (idx === 3) gpSafeClick(els.btnRaise);
      else if (idx === 5) gpSafeClick(els.btnPk);
    } else {
      if (idx === 0) {
        if (!gpSafeClick(els.btnStartHand)) gpSafeClick(els.btnReady);
      } else if (idx === 1) {
        if (!gpSafeClick(els.btnPauseAuto)) gpSafeClick(els.btnRequestPause);
      } else if (idx === 2) {
        gpSafeClick(els.btnShowLastReveal);
      } else if (idx === 3) {
        gpSafeClick(els.btnAddBot);
      }
    }
  }

  function pollGamepads(now) {
    if (!navigator.getGamepads) { gp.rafId = null; return; }
    const pads = Array.from(navigator.getGamepads()).filter(Boolean);
    if (!pads.length) {
      gp.rafId = null;
      return;
    }

    const popVis = gpIsVisible(els.popoverPanel);
    if (popVis && !gp.lastPopVisible) gp.popFocusIdx = 0;
    gp.lastPopVisible = popVis;

    let anyJustPressed = false;
    let firstFamily = gp.family;
    let wakeConsumed = false;

    for (const pad of pads) {
      const fam = gpDetectFamily(pad.id);
      const prev = gp.prevButtons.get(pad.index) || [];
      const cur = [];
      let padHasInput = false;

      for (let i = 0; i < pad.buttons.length; i++) {
        const down = Boolean(pad.buttons[i] && (pad.buttons[i].pressed || pad.buttons[i].value > 0.5));
        cur[i] = down;
        if (down && !prev[i]) {
          padHasInput = true;
          anyJustPressed = true;
          firstFamily = fam;
          if (!gp.active) {
            wakeConsumed = true;
          } else if (!wakeConsumed) {
            if (i === 12) gpHandleDirection(0, -1);
            else if (i === 13) gpHandleDirection(0, 1);
            else if (i === 14) gpHandleDirection(-1, 0);
            else if (i === 15) gpHandleDirection(1, 0);
            else gpHandleButton(i);
            gp.dirRepeatAt = (i >= 12 && i <= 15) ? now + 260 : gp.dirRepeatAt;
          }
        }
      }
      gp.prevButtons.set(pad.index, cur);

      const ax = pad.axes?.[0] || 0;
      const ay = pad.axes?.[1] || 0;
      const stickDirX = ax < -0.55 ? -1 : (ax > 0.55 ? 1 : 0);
      const stickDirY = ay < -0.55 ? -1 : (ay > 0.55 ? 1 : 0);
      const dpadDirX = cur[14] ? -1 : (cur[15] ? 1 : 0);
      const dpadDirY = cur[12] ? -1 : (cur[13] ? 1 : 0);
      const dirX = dpadDirX || stickDirX;
      const dirY = dpadDirY || stickDirY;

      if (stickDirX || stickDirY) {
        padHasInput = true;
        firstFamily = fam;
      }
      if (padHasInput && !gp.active) {
        enterGamepadMode(fam);
        gp.dirRepeatAt = now + 300;
        wakeConsumed = true;
      } else if (gp.active && (dirX || dirY) && now >= gp.dirRepeatAt) {
        if (!anyJustPressed || stickDirX || stickDirY) {
          gpHandleDirection(dirX, dirY);
          gp.dirRepeatAt = now + 220;
        }
      } else if (!dirX && !dirY && gp.dirRepeatAt > 0 && now >= gp.dirRepeatAt - 260) {
        gp.dirRepeatAt = 0;
      }
      if (gp.active && padHasInput && fam !== gp.family) {
        gp.family = fam;
        refreshGamepadHints();
      }
    }

    if (gp.active && (anyJustPressed || now - gp.lastHintAt > 150)) {
      gp.lastHintAt = now;
      refreshGamepadHints();
    }

    gp.rafId = requestAnimationFrame(pollGamepads);
  }

  function startGamepadLoop() {
    if (gp.rafId !== null || !navigator.getGamepads) return;
    gp.rafId = requestAnimationFrame(pollGamepads);
  }

  document.addEventListener("mousedown", () => exitGamepadMode(), true);
  window.addEventListener("gamepadconnected", () => startGamepadLoop());
  window.addEventListener("gamepaddisconnected", () => {
    if (!navigator.getGamepads) return;
    const pads = Array.from(navigator.getGamepads()).filter(Boolean);
    if (!pads.length && gp.rafId !== null) {
      cancelAnimationFrame(gp.rafId);
      gp.rafId = null;
    }
  });
  window.addEventListener("focus", () => {
    if (navigator.getGamepads && Array.from(navigator.getGamepads()).some(Boolean)) {
      startGamepadLoop();
    }
  });
  if (navigator.getGamepads && Array.from(navigator.getGamepads()).some(Boolean)) {
    startGamepadLoop();
  }

  initCustomSelects();
  syncAudioUI();
  connectWS();
})();
