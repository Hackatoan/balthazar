const { joinVoiceChannel, createAudioPlayer, createAudioResource, NoSubscriberBehavior, StreamType, AudioPlayerStatus, VoiceConnectionStatus, entersState, EndBehaviorType } = require('@discordjs/voice');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const prism = require('prism-media');
const fs = require('fs');
const path = require('path');
const wav = require('wav');
const axios = require('axios');

// How much history the per-user ring buffers retain. A clip request can ask
// for anything up to this; it just can't reach further back than what's kept.
const BUFFER_SECONDS = Number(process.env.CLIP_BUFFER_SECONDS || 120);
const DEFAULT_CLIP_SECONDS = 30;
const MIN_CLIP_SECONDS = 5;
const REJOIN_DELAY_MS = 3000;
const CLIP_SAMPLE_RATE = 48000;
const CLIP_CHANNELS = 2;
const MIN_STABLE_MS = 3000;
const TOTAL_BUFFER_SAMPLES = CLIP_SAMPLE_RATE * CLIP_CHANNELS * BUFFER_SECONDS;

// Ring-buffer helpers for writeToUserRing(): copy/zero in at most two
// contiguous spans (before and after the wrap point) with TypedArray.set()/
// fill() instead of one modulo-indexed JS store per sample. Same resulting
// buffer contents and write position as the per-sample loops they replace.
function ringWrite(buf, pos, src) {
  const size = buf.length;
  let off = 0;
  while (off < src.length) {
    const n = Math.min(src.length - off, size - pos);
    buf.set(src.subarray(off, off + n), pos);
    off += n;
    pos = (pos + n) % size;
  }
  return pos;
}
function ringZero(buf, start, count) {
  const size = buf.length;
  while (count > 0) {
    const n = Math.min(count, size - start);
    buf.fill(0, start, start + n);
    count -= n;
    start = (start + n) % size;
  }
}

// playClipIntoChannel() is meant to fetch only clips we ourselves posted:
// Discord's CDN, or our own self-hosted /clips/ URL (CLIPS_BASE_URL). The web
// panel's "Play in channel" / assign-clip flow passes a client-supplied URL
// straight to axios.get with no restriction, which lets an authenticated
// panel user make the bot issue a server-side request to any host/port it can
// reach (e.g. other LAN services, or link-local cloud metadata) — classic
// SSRF. This allowlist keeps the fetch scoped to what the feature actually
// needs: Discord's CDN or our own clips host.
const ALLOWED_CLIP_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
function isAllowedClipUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch (_) { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (ALLOWED_CLIP_HOSTS.has(parsed.hostname)) return true;
  try {
    const ownHost = new URL(process.env.CLIPS_BASE_URL || 'http://localhost:3000').hostname;
    if (parsed.hostname === ownHost) return true;
  } catch (_) { /* fall through */ }
  return false;
}

// Target peak for clip normalization (~-1dBFS, leaves a little headroom) and the
// most we'll ever boost a quiet clip to reach it — capped so dead air / mic
// noise floor doesn't get amplified into audible hiss.
const NORMALIZE_TARGET_PEAK = 32767 * 0.891;
const NORMALIZE_MAX_GAIN = 6;

// Spreads simultaneous talkers across the stereo field (an even fan from -0.7 to
// +0.7 pan) instead of dumping every voice onto the same center point — makes
// overlapping speech separable by ear instead of one indistinguishable blob.
function panGainsFor(index, total) {
  if (total <= 1) return { l: Math.SQRT1_2, r: Math.SQRT1_2 };
  const pan = -0.7 + (1.4 * index) / (total - 1);
  const angle = ((pan + 1) * Math.PI) / 4; // 0..PI/2, equal-power law
  return { l: Math.cos(angle), r: Math.sin(angle) };
}

function normalizeInPlace(float32arr) {
  let peak = 0;
  for (let i = 0; i < float32arr.length; i++) {
    const abs = Math.abs(float32arr[i]);
    if (abs > peak) peak = abs;
  }
  if (peak <= 0) return;
  let gain = NORMALIZE_TARGET_PEAK / peak;
  if (gain > NORMALIZE_MAX_GAIN) gain = NORMALIZE_MAX_GAIN;
  if (gain === 1) return;
  for (let i = 0; i < float32arr.length; i++) float32arr[i] *= gain;
}

// Pulls the raw PCM samples out of a standard RIFF/WAVE file (walks chunks
// looking for 'data' rather than assuming a fixed 44-byte header, since not
// every WAV writer omits extra chunks). Our own clips are always 48kHz
// stereo s16le, which is exactly what playRawPcm expects.
function extractPcmFromWav(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'data') {
      return buffer.subarray(bodyStart, Math.min(bodyStart + chunkSize, buffer.length));
    }
    offset = bodyStart + chunkSize + (chunkSize % 2); // chunks are word-aligned
  }
  return null;
}

// Turns a user-supplied clip name into a safe filename fragment — lowercased,
// unsafe/whitespace characters collapsed to dashes, no path separators or
// leading/trailing dashes, length-capped. Empty/unusable input just falls back
// to the default "clip-<timestamp>" naming at the call site.
function sanitizeClipName(raw) {
  if (!raw) return '';
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/[^a-z0-9_-]+/g, '-');
  s = s.replace(/^-+|-+$/g, '');
  return s.slice(0, 60);
}

// Discord's speaking.on('start') fires on ANY detected audio from a user's mic —
// brief blips, background noise, someone else's own aside to a different person —
// not just meaningful sustained speech. Barge-in used to act on it immediately and
// unconditionally, so in a livelier/quicker conversation basically any of that
// noise from ANYONE cut the bot off mid-reply, whether or not it was actually
// meant to interrupt it. Wait this long to see if the person is STILL talking
// before actually committing to the interruption — filters brief noise without
// meaningfully hurting responsiveness for a genuine "ok stop, let me talk" case.
const BARGE_IN_DEBOUNCE_MS = Number(process.env.TALK_BARGE_IN_DEBOUNCE_MS || 300);

// The debounce above only filters brief blips — it doesn't help when someone's
// mic is picking up a bit of the bot's own TTS output off their speakers
// (no/imperfect echo cancellation), since that's sustained for as long as the
// bot keeps talking, same as real speech would be. Confirmed directly in logs:
// barge-in was firing within 0.5-2.6s of nearly every single reply, almost
// always with no real transcript in between. Acoustic bleed through a room is
// real signal loss, so it should come through measurably quieter than someone
// actually talking into their mic — require the accumulated RMS over the
// debounce window to also clear this floor. Raw int16 PCM scale (0-32768), not
// normalized. No real audio to calibrate against ahead of time, so every
// decision logs its actual computed value — tune this from real numbers once
// there's a session's worth of them, don't guess twice.
const BARGE_IN_MIN_RMS = Number(process.env.TALK_BARGE_IN_MIN_RMS || 300);

const KEEP_UPLOADS = process.env.KEEP_UPLOADS === '1';

// Discord rejects large uploads (HTTP 413); a 120s stereo WAV is ~23MB.
// Transcode to MP3 for delivery, falling back to the WAV if ffmpeg fails.
function wavToMp3(wavPath) {
  return new Promise((resolve) => {
    const mp3Path = wavPath.replace(/\.wav$/i, '.mp3');
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', wavPath, '-codec:a', 'libmp3lame', '-b:a', '128k', mp3Path]);
    ff.on('error', () => resolve(null));
    ff.on('close', (code) => resolve(code === 0 && fs.existsSync(mp3Path) ? mp3Path : null));
  });
}

// Shared config loading
const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const CONFIG_FILE = path.join(__dirname, '..', 'clips-config.json');

// Saves below run on the same event loop as live voice-packet handling and
// real-time transcription, so a blocking writeFileSync here (JSON payloads
// that only grow, e.g. up to 200 guild clips) can stall audio processing
// mid-stream. fs.promises keeps the write off the main thread; writes to the
// same file are chained through a per-file queue so overlapping saves (e.g.
// several config changes in quick succession) still land in order instead of
// racing each other on disk.
const writeQueues = new Map();
function writeJsonAsync(filePath, data, label) {
  const prev = writeQueues.get(filePath) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => fs.promises.writeFile(filePath, JSON.stringify(data, null, 2)))
    .catch((e) => console.error(`[${label}] save error:`, e));
  writeQueues.set(filePath, next);
  return next;
}

let config = { guilds: {}, dmPrefs: {} };
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const data = fs.readFileSync(CONFIG_FILE, 'utf8');
      config = JSON.parse(data);
    }
  } catch (e) { console.error('[config] load error:', e); }
  if (!config.guilds) config.guilds = {};
  if (!config.dmPrefs) config.dmPrefs = {};
}
function saveConfig() { writeJsonAsync(CONFIG_FILE, config, 'config'); }
loadConfig();

const USER_CLIPS_FILE = path.join(DATA_DIR, 'user-clips.json');
let userClips = {};
function loadUserClips() {
  try {
    if (fs.existsSync(USER_CLIPS_FILE)) {
      userClips = JSON.parse(fs.readFileSync(USER_CLIPS_FILE, 'utf8'));
    }
  } catch (e) { console.error('[clips] load error:', e); }
}
function saveUserClips() { writeJsonAsync(USER_CLIPS_FILE, userClips, 'clips'); }
loadUserClips();

// Per-guild feed of every posted clip, so the dashboard can show clip history
// again after a page reload instead of only what arrived while it was open.
const GUILD_CLIPS_FILE = path.join(DATA_DIR, 'guild-clips.json');
const MAX_GUILD_CLIPS = 200;
let guildClips = {};
function loadGuildClips() {
  try {
    if (fs.existsSync(GUILD_CLIPS_FILE)) {
      guildClips = JSON.parse(fs.readFileSync(GUILD_CLIPS_FILE, 'utf8'));
    }
  } catch (e) { console.error('[clips] guild-clips load error:', e); }
}
function saveGuildClips() { writeJsonAsync(GUILD_CLIPS_FILE, guildClips, 'clips-guild'); }
loadGuildClips();

class GuildManager {
  constructor(client, webUI) {
    this.client = client;
    this.webUI = webUI;
    this.guilds = new Map();
    this.talkManager = null; // set by index.js after construction
    // Legacy support logic that still relies on file-level state
    this.userJoinTimestamps = {};
  }

  getConfig(guildId) {
      if(!config.guilds[guildId]) {
          config.guilds[guildId] = {};
          saveConfig();
      }
      return config.guilds[guildId];
  }

  setConfig(guildId, key, value) {
      if(!config.guilds[guildId]) {
          config.guilds[guildId] = {};
      }
      config.guilds[guildId][key] = value;
      saveConfig();
  }

  getDmPrefs(userId) {
      return config.dmPrefs[userId];
  }

  setDmPrefs(userId, value) {
      config.dmPrefs[userId] = value;
      saveConfig();
  }

  getGuildState(guildId) {
    if (!this.guilds.has(guildId)) {
      this.guilds.set(guildId, {
        currentChannelId: null,
        currentConnection: null,
        currentPlayer: null,
        userRings: new Map(),
        activeStreams: new Map(),
        transcriptContextByUser: new Map(),
        lastClipTriggerByUser: new Map(),
        transcriptHistoryByUser: new Map(),
        // /talk conversational mode
        talkActive: false,
        botSpeaking: false,
        speakingUsers: new Set(), // userIds Discord currently reports as transmitting
        speakingEnergy: new Map(), // userId -> { sumSq, count } accumulated during the current speaking burst
        utterBuf: new Map() // userId -> { chunks: number[], len: number, name: string }
      });
    }
    return this.guilds.get(guildId);
  }

  setBotSpeaking(guildId, on) {
    this.getGuildState(guildId).botSpeaking = !!on;
  }

  stopSpeaking(guildId) {
    const state = this.getGuildState(guildId);
    state.botSpeaking = false;
    try { if (state.currentPlayer) state.currentPlayer.stop(true); } catch (_) {}
  }

  // Who/where Balthazar is talking to right now, for LLM context.
  getCallContext(guildId) {
    const state = this.getGuildState(guildId);
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild || !state.currentChannelId) return null;
    const ch = guild.channels.cache.get(state.currentChannelId);
    if (!ch) return null;
    const botId = this.client.user?.id;
    const participants = Array.from(ch.members.values())
      .filter((m) => m.id !== botId && !m.user.bot)
      .map((m) => m.user.username);
    return { channelName: ch.name, guildName: guild.name, participants };
  }

  checkEligibleChannels() {
    this.client.guilds.cache.forEach(guild => {
      if (!this.userJoinTimestamps[guild.id]) this.userJoinTimestamps[guild.id] = {};
      const now = Date.now();
      const inVoice = new Set();
      const voiceChannels = [];
      guild.channels.cache.forEach(channel => {
        if (channel.type === 2) {
          voiceChannels.push(channel);
          for (const [userId, member] of channel.members) {
            inVoice.add(userId);
            if (!this.userJoinTimestamps[guild.id][userId]) {
              this.userJoinTimestamps[guild.id][userId] = now;
            }
          }
        }
      });
      // Forget users who left voice: otherwise the map grows forever and a
      // returning user keeps their original stamp, so they count as "stable"
      // immediately and skip the MIN_STABLE_MS wait.
      for (const userId of Object.keys(this.userJoinTimestamps[guild.id])) {
        if (!inVoice.has(userId)) delete this.userJoinTimestamps[guild.id][userId];
      }

      const state = this.getGuildState(guild.id);
      const channel = this.getMostPopulatedVoiceChannel(guild, voiceChannels);

      if (state.currentChannelId) {
        const curr = guild.channels.cache.get(state.currentChannelId);
        const isEmpty = !curr || (curr.members && Array.from(curr.members.values()).filter(m => m.id !== this.client.user.id).length === 0);
        if (isEmpty) {
          state.emptyCheckCount = (state.emptyCheckCount || 0) + 1;
          if (state.emptyCheckCount >= 3) {
            state.emptyCheckCount = 0;
            this.leaveVoiceChannel(guild.id, 'periodic-empty');
          }
        } else {
          state.emptyCheckCount = 0;
        }
      }

      if (!state.currentChannelId && Date.now() >= (state.rejoinAfter || 0) && channel && channel.members && channel.members.size > 0) {
        const botId = this.client.user.id;
        const now2 = Date.now();
        const realMembers = Array.from(channel.members.values()).filter(m => m.id !== botId);
        const joinMap = this.userJoinTimestamps[guild.id] || {};
        const hasStable = realMembers.some(m => joinMap[m.id] && (now2 - joinMap[m.id]) >= MIN_STABLE_MS);
        if (realMembers.length > 0 && hasStable) {
          this.joinAndMonitor(channel);
        }
      }

      if (state.currentChannelId) {
        const channel = guild.channels.cache.get(state.currentChannelId);
        if (channel) this.webUI.updateWebMembers(channel);
      }
    });
  }

  getMostPopulatedVoiceChannel(guild, voiceChannels) {
    let maxMembers = 0;
    let targetChannel = null;
    const now = Date.now();
    const gcfg = config.guilds[guild.id] || {};
    const ignored = new Set(gcfg.ignoredVoiceChannels || []);

    const channels = voiceChannels || Array.from(guild.channels.cache.values()).filter(c => c.type === 2);
    channels.forEach(channel => {
      if (ignored.has(channel.id)) return;
      let count = 0;
      for (const [userId, member] of channel.members) {
        const joinMap = this.userJoinTimestamps[guild.id] || {};
        if (this.client.user && userId === this.client.user.id) continue;
        if (joinMap[userId] && now - joinMap[userId] >= MIN_STABLE_MS) {
          count++;
        }
      }
      if (count > maxMembers) {
        maxMembers = count;
        targetChannel = channel;
      }
    });
    return targetChannel;
  }

  handleVoiceStateUpdate(oldState, newState) {
    const guild = newState.guild;
    // Auto server-undeafen: if someone server-deafened the bot and it has Deafen Members, undo it.
    if (this.client.user && newState.id === this.client.user.id && newState.channelId && newState.serverDeaf) {
      const me = guild.members.me;
      if (me && me.permissions.has('DeafenMembers')) {
        newState.setDeaf(false, 'auto-undeafen').then(
          () => console.log(`[voice][${guild.id}] auto server-undeafened`),
          (e) => console.warn(`[voice][${guild.id}] auto-undeafen failed: ${e?.message || e}`)
        );
      }
    }
    const state = this.getGuildState(guild.id);
    // Moved (by someone else) into a voice channel with nobody else in it: drop the
    // connection and sit out a few seconds; checkEligibleChannels() then rejoins
    // the most populated channel once the cooldown passes.
    if (this.client.user && newState.id === this.client.user.id && newState.channelId
        && state.currentChannelId && newState.channelId !== state.currentChannelId) {
      const movedTo = newState.channel;
      const others = movedTo ? movedTo.members.filter(m => m.id !== this.client.user.id).size : 0;
      if (others === 0) {
        console.log(`[voice][${guild.id}] moved into empty channel ${newState.channelId}; reconnecting shortly`);
        state.rejoinAfter = Date.now() + REJOIN_DELAY_MS;
        this.leaveVoiceChannel(guild.id, 'moved-to-empty');
        return;
      }
    }
    if (!state.currentChannelId) return;
    const channel = guild.channels.cache.get(state.currentChannelId);
    if (channel) this.webUI.updateWebMembers(channel);
  }

  joinAndMonitor(channel) {
    const guildId = channel.guild.id;
    const state = this.getGuildState(guildId);

    console.log(`[voice][${guildId}] joining channel ${channel.id} ${channel.name}`);
    state.currentChannelId = channel.id;
    this.webUI.updateWebMembers(channel);

    state.currentConnection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false
    });

    try {
      state.currentConnection.on('stateChange', (oldS, newS) => {
        console.log(`[voice][${guildId}] connection stateChange: ${oldS?.status} -> ${newS?.status}`);
      });
      // Without this, a networking-layer hiccup (Discord voice gateway edge error,
      // e.g. a transient Cloudflare 521) throws as an unhandled 'error' event and
      // takes down the entire process — not just this one guild's voice session.
      // Confirmed in production: exactly that crashed the bot process once.
      state.currentConnection.on('error', (err) => {
        console.warn(`[voice][${guildId}] connection error: ${err?.message || err}`);
      });
      // Recover from drops. Without this a 'disconnected' connection sat forever with
      // state.currentChannelId still set, so the periodic scan (which only joins when
      // currentChannelId is null) never rejoined and the bot stayed out of calls.
      const conn = state.currentConnection;
      conn.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          // Discord moved us / voice server changed: it will start reconnecting on its own.
          await Promise.race([
            entersState(conn, VoiceConnectionStatus.Signalling, 5000),
            entersState(conn, VoiceConnectionStatus.Connecting, 5000),
          ]);
        } catch (_) {
          if (state.currentConnection === conn) this.leaveVoiceChannel(guildId, 'voice-disconnected');
        }
      });
    } catch (_) {}

    if (!state.currentPlayer) {
      state.currentPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
      try {
        state.currentPlayer.on('stateChange', (o, n) => console.log(`[voice][${guildId}] player stateChange: ${o?.status} -> ${n?.status}`));
        state.currentPlayer.on('error', (e) => console.warn(`[voice][${guildId}] player error: ${e?.message || e}`));
      } catch (_) {}
    }
    try {
      state.currentConnection.subscribe(state.currentPlayer);
      console.log(`[voice][${guildId}] subscribed player to connection`);
    } catch (e) {
      console.warn(`[voice][${guildId}] subscribe error: ${e?.message}`);
    }

    entersState(state.currentConnection, VoiceConnectionStatus.Ready, 15000)
      .then(() => console.log(`[voice][${guildId}] connection Ready`))
      .catch((e) => {
        console.warn(`[voice][${guildId}] connection not ready: ${e?.message || e}`);
        // Never reached Ready: drop it so the periodic scan can retry cleanly.
        if (state.currentConnection && state.currentConnection.state.status !== VoiceConnectionStatus.Ready) {
          this.leaveVoiceChannel(guildId, 'not-ready');
        }
      });

    const receiver = state.currentConnection.receiver;
    receiver.speaking.on('start', (userId) => {
      const state = this.getGuildState(guildId);
      const userObj = this.client.users.cache.get(userId);
      if (userObj && userObj.bot) return;

      state.speakingUsers.add(userId);
      state.speakingEnergy.set(userId, { sumSq: 0, count: 0 });

      // Barge-in: if Balthazar is talking and a human starts, yield the floor —
      // but only if they're still actually talking after a short debounce (not
      // just a blip) AND it's loud enough to plausibly be them, not the bot's
      // own voice bleeding back in through their mic. See BARGE_IN_DEBOUNCE_MS /
      // BARGE_IN_MIN_RMS above for why.
      if (state.talkActive && state.botSpeaking && this.talkManager) {
        setTimeout(() => {
          const s = this.getGuildState(guildId);
          if (!s.talkActive || !s.botSpeaking || !s.speakingUsers.has(userId)) return;
          const e = s.speakingEnergy.get(userId);
          const rms = e && e.count > 0 ? Math.sqrt(e.sumSq / e.count) : 0;
          console.log(`[voice][${guildId}] barge-in candidate from ${userId}: rms=${rms.toFixed(0)} (min=${BARGE_IN_MIN_RMS})`);
          if (rms >= BARGE_IN_MIN_RMS) {
            this.talkManager.bargeIn(guildId);
          } else {
            console.log(`[voice][${guildId}] barge-in suppressed — too quiet, likely echo bleed`);
          }
        }, BARGE_IN_DEBOUNCE_MS);
      }

      if (state.activeStreams && state.activeStreams.has(userId)) return;
      const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
      const stream = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 500 } });
      if (state.activeStreams) state.activeStreams.set(userId, true);

      // While /talk is active, buffer this utterance for speech-to-text.
      let utter = state.talkActive
        ? { chunks: [], len: 0, name: userObj ? userObj.username : userId }
        : null;

      // Guard: a receive-stream 'error' (e.g. a DAVE decrypt hiccup) must never crash the process.
      stream.on('error', (err) => {
        console.warn(`[voice][${guildId}] receive stream error for ${userId}: ${err?.message || err}`);
        if (state.activeStreams) state.activeStreams.delete(userId);
        try { decoder.destroy(); } catch (_) {}
        utter = null;
      });
      stream.pipe(decoder);
      decoder.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const pcm = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
        this.writeToUserRing(guildId, userId, pcm);
        // Fed to the barge-in energy check above — reset fresh on every speaking
        // 'start', accumulated here regardless of which 'start' originally set up
        // this decoder (a currently-live stream keeps feeding whatever the latest
        // reset accumulator is).
        const energy = state.speakingEnergy.get(userId);
        if (energy) {
          for (let i = 0; i < pcm.length; i++) energy.sumSq += pcm[i] * pcm[i];
          energy.count += pcm.length;
        }
        // Live web-panel monitor: stream decoded audio only while a browser is watching.
        // Sent as binary (socket.io ships Buffers as binary attachments) rather
        // than base64 text: no per-packet encode here, no atob + per-byte decode
        // loop in the browser, and ~25% less bytes on the wire. Copied so a
        // reused decoder buffer can't change under a still-queued send.
        if (this.webUI && this.webUI.hasClients && this.webUI.hasClients()) {
          this.webUI.emitToAll('audio', { userId, data: Buffer.from(buf) });
        }
        if (utter && utter.len < 48000 * 2 * 20) { // cap ~20s of 48k stereo
          utter.chunks.push(pcm.slice()); // copy: decoder buffer is reused
          utter.len += pcm.length;
        }
      });
      decoder.on('end', () => {
        if (state.activeStreams) state.activeStreams.delete(userId);
        if (utter && utter.len > 0 && state.talkActive && this.talkManager) {
          const merged = new Int16Array(utter.len);
          let off = 0;
          for (const c of utter.chunks) { merged.set(c, off); off += c.length; }
          utter.chunks = null;
          this.talkManager.onUtterance(guildId, userId, utter.name, merged);
        }
        utter = null;
      });
      decoder.on('error', () => { if (state.activeStreams) state.activeStreams.delete(userId); });
    });

    receiver.speaking.on('end', (userId) => {
      const state = this.getGuildState(guildId);
      state.speakingUsers.delete(userId);
    });
  }

  leaveVoiceChannel(guildId, reason = '') {
    try {
      const state = this.getGuildState(guildId);
      console.log(`[voice][${guildId}] leaving voice channel ${state.currentChannelId || '(none)'} reason= ${reason}`);

      if (state.currentPlayer) {
        try { state.currentPlayer.stop(true); } catch (e) { console.warn(`[voice][${guildId}] currentPlayer.stop error:`, e?.message); }
        state.currentPlayer = null;
      }
      if (state.currentConnection) {
        try { state.currentConnection.destroy(); } catch (e) { console.warn(`[voice][${guildId}] connection.destroy error:`, e?.message); }
        state.currentConnection = null;
      }
      state.currentChannelId = null;
      state.userRings.clear();
      this.webUI.updateWebMembers(null, guildId);
    } catch (_) {}
  }

  writeToUserRing(guildId, userId, pcm16Stereo) {
    const state = this.getGuildState(guildId);
    let ring = state.userRings.get(userId);
    if (!ring) {
      ring = { buffer: new Int16Array(TOTAL_BUFFER_SAMPLES), lastWriteTimeMs: 0, writePos: 0 };
      state.userRings.set(userId, ring);
    }
    const buf = ring.buffer;
    const now = Date.now();
    const pcmSamples = pcm16Stereo.length;

    // If this is the first packet or there has been a gap > 100ms, snap the writePos to the absolute time.
    // Otherwise, just advance writePos sequentially to avoid jitter/overlaps within continuous speech.
    const gapMs = ring.lastWriteTimeMs > 0 ? (now - ring.lastWriteTimeMs) : Infinity;

    if (gapMs > 100) {
      // Re-align to global clock based on Date.now()
      const endIndex = Math.floor(now * 96) % TOTAL_BUFFER_SAMPLES;
      ring.writePos = (endIndex - pcmSamples + TOTAL_BUFFER_SAMPLES) % TOTAL_BUFFER_SAMPLES;

      // Clear the gap in the buffer from where we left off
      if (ring.lastWriteTimeMs > 0) {
        let gapSamplesToClear = Math.floor(gapMs * 96);
        if (gapSamplesToClear > TOTAL_BUFFER_SAMPLES) gapSamplesToClear = TOTAL_BUFFER_SAMPLES;
        let clearStartIndex = Math.floor(ring.lastWriteTimeMs * 96) % TOTAL_BUFFER_SAMPLES;
        ringZero(buf, clearStartIndex, gapSamplesToClear);
      }
    }

    ring.writePos = ringWrite(buf, ring.writePos, pcm16Stereo);

    // Since we write sequentially, the "effective" write time increments by exactly the duration of the packet
    if (gapMs > 100) {
      ring.lastWriteTimeMs = now;
    } else {
      ring.lastWriteTimeMs += (pcmSamples / 96);
    }
  }

  getUserVolumes(guildId) {
    const gcfg = config.guilds[guildId] || {};
    return gcfg.userVolumes || {};
  }

  setUserVolume(guildId, userId, volume) {
    let v = Number(volume);
    if (!Number.isFinite(v)) v = 1;
    v = Math.max(0, Math.min(2, v));
    if (!config.guilds[guildId]) config.guilds[guildId] = {};
    if (!config.guilds[guildId].userVolumes) config.guilds[guildId].userVolumes = {};
    config.guilds[guildId].userVolumes[userId] = v;
    saveConfig();
    this.webUI.emitToAll('user_volume_updated', { guildId, userId, volume: v });
    return v;
  }

  addGuildClip(guildId, clip) {
    if (!guildClips[guildId]) guildClips[guildId] = [];
    guildClips[guildId].unshift(clip);
    if (guildClips[guildId].length > MAX_GUILD_CLIPS) guildClips[guildId].length = MAX_GUILD_CLIPS;
    saveGuildClips();
  }

  getGuildClips(guildId) {
    return guildClips[guildId] || [];
  }

  // Builds a `seconds`-long clip (clamped to what's actually buffered) mixed
  // from each user's ring. Each speaker gets its own volume gain and a distinct
  // stereo pan position — a separate channel per person — before landing in the
  // shared mix, then the whole thing is peak-normalized so a clip isn't randomly
  // quiet (one soft-spoken talker) or clipped (several loud talkers at once).
  getMixedClip(guildId, userIds, requestedSeconds) {
    const state = this.getGuildState(guildId);
    const seconds = Math.max(MIN_CLIP_SECONDS, Math.min(BUFFER_SECONDS, Number(requestedSeconds) || DEFAULT_CLIP_SECONDS));
    const totalSamples = CLIP_SAMPLE_RATE * CLIP_CHANNELS * seconds;
    const result = new Float32Array(totalSamples);
    const now = Date.now();
    const cutoffMs = now - (seconds * 1000);
    const endIndex = Math.floor(now * 96) % TOTAL_BUFFER_SAMPLES;
    const volumes = this.getUserVolumes(guildId);

    let panIndex = 0;
    for (const uid of userIds) {
      const ring = state.userRings.get(uid);
      const { l: gainL, r: gainR } = panGainsFor(panIndex, userIds.length);
      panIndex++;
      if (!ring) continue;
      if (ring.lastWriteTimeMs < cutoffMs) continue;

      const volume = typeof volumes[uid] === 'number' ? volumes[uid] : 1.0;
      if (volume <= 0) continue;

      const buf = ring.buffer;
      const frameCount = totalSamples / 2;
      // Walk the ring with a wrapping cursor instead of recomputing two modulo
      // indices per frame (up to 5.76M frames per speaker for a 120s clip, all
      // synchronous on the voice event loop). Same indices as
      // (endIndex - totalSamples + frame*2) mod N and its +1 neighbour; note the
      // start can be odd, so the R index can wrap on its own.
      let readIdxL = (endIndex - totalSamples + TOTAL_BUFFER_SAMPLES) % TOTAL_BUFFER_SAMPLES;
      for (let frame = 0, out = 0; frame < frameCount; frame++, out += 2) {
        let readIdxR = readIdxL + 1;
        if (readIdxR === TOTAL_BUFFER_SAMPLES) readIdxR = 0;
        // Discord's per-user decode duplicates mono into L/R — collapse back to
        // one sample before repanning rather than trusting the duplicate.
        const mono = (buf[readIdxL] + buf[readIdxR]) / 2 * volume;
        result[out] += mono * gainL;
        result[out + 1] += mono * gainR;
        readIdxL += 2;
        if (readIdxL >= TOTAL_BUFFER_SAMPLES) readIdxL -= TOTAL_BUFFER_SAMPLES;
      }
    }

    normalizeInPlace(result);

    // Hard clamp / soft-limit to 16-bit integer range
    const finalResult = new Int16Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
        let val = result[i];
        if (val > 32767) val = 32767;
        else if (val < -32768) val = -32768;
        finalResult[i] = val;
    }

    return finalResult;
  }

  // --- Web-dashboard mic-in: relay a browser's microphone into the voice call ---
  // Raw 48kHz stereo s16le PCM only — same StreamType.Raw path used for Piper's
  // /talk TTS output, so no ffmpeg subprocess sits in the way (see comment on
  // playRawPcm below for why that matters on this host).
  startWebMic(guildId) {
    const state = this.getGuildState(guildId);
    if (!state.currentConnection) return false;
    if (state.webMicStream) return true;
    try {
      if (!state.currentPlayer) {
        state.currentPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
        try { state.currentConnection.subscribe(state.currentPlayer); } catch (_) {}
      }
      const passthrough = new PassThrough();
      state.webMicStream = passthrough;
      const resource = createAudioResource(passthrough, { inputType: StreamType.Raw });
      state.currentPlayer.play(resource);
      console.log(`[voice][${guildId}] web mic input started`);
      return true;
    } catch (e) {
      console.warn(`[voice][${guildId}] web mic start error: ${e?.message}`);
      state.webMicStream = null;
      return false;
    }
  }

  pushWebMicAudio(guildId, pcmBuffer) {
    const state = this.getGuildState(guildId);
    if (!state.webMicStream && !this.startWebMic(guildId)) return;
    try { state.webMicStream.write(pcmBuffer); } catch (e) { console.warn(`[voice][${guildId}] web mic write error: ${e?.message}`); }
  }

  stopWebMic(guildId) {
    const state = this.getGuildState(guildId);
    if (state.webMicStream) {
      try { state.webMicStream.end(); } catch (_) {}
      state.webMicStream = null;
      console.log(`[voice][${guildId}] web mic input stopped`);
    }
  }

  addUserClip(userId, title, url, guildId) {
      if (!userClips[userId]) userClips[userId] = [];
      userClips[userId].push({ url, timestamp: Date.now(), title: title || '', guildId: guildId || null });
      saveUserClips();
      this.webUI.emitToAll('user_clips_updated', { guildId, userId, clips: userClips[userId] });
  }

  removeUserClip(userId, url, guildId) {
      if (!userClips[userId]) return;
      userClips[userId] = userClips[userId].filter(e => e.url !== url);
      saveUserClips();
      this.webUI.emitToAll('user_clips_updated', { guildId, userId, clips: userClips[userId] });
  }

  // With a guildId, only return clips recorded in that guild, so members of
  // one server can't list a user's clips from other servers the bot is in.
  // Entries saved before guildId was recorded have no guild and are excluded
  // from scoped lookups.
  getUserClips(userId, guildId) {
      const all = userClips[userId] || [];
      if (guildId === undefined) return all;
      return all.filter(e => e.guildId && e.guildId === guildId);
  }

  _looksLikeTrigger(ctx) {
    // Exact and common spelling variants
    const nameVariants = [
      'balthazar', 'balthasar', 'baltazar', 'balthezar', 'balthaser',
      'bal thazar', 'bal tha zar', 'bal ta zar',
      // Whisper phonetic breakdowns seen in transcripts
      'about the czar', 'about tzar', 'about the tzar', 'about azar',
      'abouts are', 'alphas are', 'alpha czar', 'alpha tzar',
      'south is our', 'balth', 'bal',
    ];
    const hasName = nameVariants.some(v => ctx.includes(v));
    // "clip" must appear somewhere in the joined context
    const hasClip = /\bclip\b/.test(ctx);
    // czar/tzar alone near clip is strong enough (Whisper almost always renders the zar sound this way)
    const hasCzarWithClip = /\b(czar|tzar|azar)\b/.test(ctx) && hasClip;
    // Bare "clip that" (or "clip it/this") also works on its own — no need to
    // say Balthazar's name first, just like saying "-clip" in text.
    const hasBareClipThat = /\bclip (that|it|this)\b/.test(ctx);

    return (hasName && hasClip) || hasCzarWithClip || hasBareClipThat;
  }

  shouldTriggerClipFromContext(guildId, userId) {
    const state = this.getGuildState(guildId);
    const now = Date.now();
    const last = state.lastClipTriggerByUser.get(userId) || 0;

    // Cooldown
    if (now - last < 15000) return false;

    const hist = state.transcriptHistoryByUser.get(userId) || [];
    const ctx = hist.join(' ').toLowerCase();

    if (!ctx) return false;

    if (this._looksLikeTrigger(ctx)) {
      state.lastClipTriggerByUser.set(userId, now);
      state.transcriptHistoryByUser.set(userId, []);
      return true;
    }
    return false;
  }

  async playFileFromDisk(guildId, filePath, onStart, onEnd, onError) {
    try {
      const state = this.getGuildState(guildId);
      if (!state.currentConnection) throw new Error('No voice connection');
      await entersState(state.currentConnection, VoiceConnectionStatus.Ready, 10000);
      if (!state.currentPlayer) {
        state.currentPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
        try { state.currentConnection.subscribe(state.currentPlayer); } catch (_) {}
      }

      const resource = createAudioResource(filePath);

      const started = () => { onStart && onStart(); try { state.currentPlayer.off(AudioPlayerStatus.Playing, started); } catch (_) {} };
      const ended = () => { onEnd && onEnd(); try { state.currentPlayer.off(AudioPlayerStatus.Idle, ended); } catch (_) {} };
      try { state.currentPlayer.removeAllListeners(AudioPlayerStatus.Playing); } catch (_) {}
      try { state.currentPlayer.removeAllListeners(AudioPlayerStatus.Idle); } catch (_) {}

      state.currentPlayer.on(AudioPlayerStatus.Playing, started);
      state.currentPlayer.on(AudioPlayerStatus.Idle, ended);
      // A fresh 'error' listener was added on every single call and never removed
      // (Playing/Idle self-remove on fire, but most calls never error, so those
      // never fire and pile up) — hit 11 accumulated listeners and Node's
      // MaxListenersExceededWarning during one real session. Track and remove the
      // specific previous handler instead of leaving it there forever; this does
      // NOT touch the permanent logger registered once at connection setup.
      if (state._playErrorHandler) { try { state.currentPlayer.off('error', state._playErrorHandler); } catch (_) {} }
      state._playErrorHandler = (err) => { onError && onError(err); };
      state.currentPlayer.on('error', state._playErrorHandler);

      state.currentPlayer.play(resource);
    } catch (e) {
      if (onError) onError(e);
    }
  }

  // For pre-resampled 48kHz stereo s16le PCM (i.e. Piper's /talk TTS output) only.
  // createAudioResource() on a bare file path defaults to spawning an ffmpeg
  // subprocess to transcode in real time as it plays — with zero CPU reservation
  // on a host where ASR/Piper themselves routinely spike well over 100% CPU each,
  // that subprocess is exactly what was glitching the bot's own voice mid-reply.
  // StreamType.Raw skips ffmpeg entirely: @discordjs/opus encodes the (already
  // final-format) PCM in-process, no subprocess, nothing to starve mid-stream.
  //
  // Takes the PCM as an in-memory Buffer: both callers already hold it in
  // memory (Piper's HTTP response / the downloaded clip), so round-tripping it
  // through a temp file meant a blocking writeFileSync before playback, a disk
  // read stream during it, and a second blocking readFileSync of the whole file
  // on Playing for the dashboard monitor — all on the voice event loop.
  async playRawPcm(guildId, pcm, onStart, onEnd, onError) {
    try {
      const state = this.getGuildState(guildId);
      if (!state.currentConnection) throw new Error('No voice connection');
      await entersState(state.currentConnection, VoiceConnectionStatus.Ready, 10000);
      if (!state.currentPlayer) {
        state.currentPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
        try { state.currentConnection.subscribe(state.currentPlayer); } catch (_) {}
      }

      const source = new PassThrough();
      source.end(pcm);
      const resource = createAudioResource(source, { inputType: StreamType.Raw });

      const started = () => {
        onStart && onStart();
        try { state.currentPlayer.off(AudioPlayerStatus.Playing, started); } catch (_) {}
        // Paced on its own timer over read-only subarray views of the same buffer —
        // deliberately NOT sharing the playback stream above, so a slow/eager
        // dashboard listener can never affect the actual Discord playback timing.
        try { this.broadcastLivePcm(guildId, pcm, this.client.user?.id); } catch (_) {}
      };
      const ended = () => { onEnd && onEnd(); try { state.currentPlayer.off(AudioPlayerStatus.Idle, ended); } catch (_) {} };
      try { state.currentPlayer.removeAllListeners(AudioPlayerStatus.Playing); } catch (_) {}
      try { state.currentPlayer.removeAllListeners(AudioPlayerStatus.Idle); } catch (_) {}

      state.currentPlayer.on(AudioPlayerStatus.Playing, started);
      state.currentPlayer.on(AudioPlayerStatus.Idle, ended);
      // See playFileFromDisk() above — same accumulating-listener fix.
      if (state._playErrorHandler) { try { state.currentPlayer.off('error', state._playErrorHandler); } catch (_) {} }
      state._playErrorHandler = (err) => { onError && onError(err); };
      state.currentPlayer.on('error', state._playErrorHandler);

      state.currentPlayer.play(resource);
    } catch (e) {
      if (onError) onError(e);
    }
  }

  // Streams a PCM buffer (48kHz stereo s16le) to any connected dashboard clients
  // over the same 'audio' channel used for live speaker monitoring, tagged with
  // speakerId (the bot's own user id — it's already a member of the channel it
  // joined, so it shows up as a normal row in the dashboard's member/volume list).
  // Paced in 20ms chunks on a timer so it plays back at roughly real-time speed
  // instead of arriving all at once.
  broadcastLivePcm(guildId, buffer, speakerId) {
    if (!speakerId || !this.webUI || !this.webUI.hasClients || !this.webUI.hasClients()) return;
    const bytesPerSample = 2; // s16le
    const frameBytes = CLIP_CHANNELS * bytesPerSample;
    const chunkMs = 20;
    let chunkBytes = Math.round((CLIP_SAMPLE_RATE * frameBytes * chunkMs) / 1000);
    chunkBytes -= chunkBytes % frameBytes; // stay frame-aligned
    let offset = 0;
    const timer = setInterval(() => {
      if (offset >= buffer.length) { clearInterval(timer); return; }
      const end = Math.min(offset + chunkBytes, buffer.length);
      const chunk = buffer.subarray(offset, end);
      offset = end;
      // Binary, same as the live speaker monitor (see joinAndMonitor). `buffer`
      // is never mutated after playback starts, so the subarray view is safe.
      try { this.webUI.emitToAll('audio', { userId: speakerId, data: chunk }); } catch (_) {}
    }, chunkMs);
  }

  // Downloads a previously-posted clip (Discord CDN URL, or our own /clips/ URL)
  // and plays it back into the voice channel — a "replay this into the call"
  // action from the dashboard's clip list, separate from just listening to it
  // locally in the browser's <audio> tag.
  async playClipIntoChannel(guildId, url, onStart, onEnd, onError) {
    try {
      if (!isAllowedClipUrl(url)) {
        throw new Error('Refusing to fetch clip from disallowed host');
      }
      const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
      const pcm = extractPcmFromWav(Buffer.from(res.data));
      if (!pcm) throw new Error('Could not read clip audio (not a recognized WAV)');

      await this.playRawPcm(guildId, pcm, onStart, onEnd, onError);
    } catch (e) {
      console.warn(`[voice][${guildId}] clip replay error: ${e?.message || e}`);
      if (onError) onError(e);
    }
  }

  // Reports a clip request that produced nothing back to the channel that asked
  // for it (when we have one) instead of leaving the requester guessing why no
  // clip ever showed up. Purely command-feedback text; no audio-path involved.
  _notifyClipFailure(guild, triggerChannelId, reason) {
      if (!guild || !triggerChannelId) return;
      try {
          const chan = guild.channels.cache.get(triggerChannelId);
          if (chan && typeof chan.send === 'function') {
              chan.send(`⚠️ Couldn't make that clip — ${reason}`).catch(() => {});
          }
      } catch (_) {}
  }

  async handleVoiceClipCommand(guildId, requestedByName, requestedById, titleOptional, targetUserId, triggerChannelId, clipSeconds, nameOptional, onlyThem) {
      try {
          const state = this.getGuildState(guildId);
          const guild = this.client.guilds.cache.get(guildId);
          if (!guild || !state.currentChannelId) {
              this._notifyClipFailure(guild, triggerChannelId, 'not currently in a voice channel.');
              return;
          }
          const voiceChan = guild.channels.cache.get(state.currentChannelId);
          if (!voiceChan) {
              this._notifyClipFailure(guild, triggerChannelId, 'the voice channel is no longer available.');
              return;
          }

          const seconds = Math.max(MIN_CLIP_SECONDS, Math.min(BUFFER_SECONDS, Number(clipSeconds) || DEFAULT_CLIP_SECONDS));
          const now = Date.now();
          const cutoff = seconds * 1000;
          const botId = this.client.user?.id;
          const gcfg = config.guilds[guild.id] || {};
          const includeBots = !!gcfg.clipBots;
          const windowStart = now - cutoff;

          let memberIds = Array.from(state.userRings.entries())
            .filter(([uid, ring]) => ring && ring.lastWriteTimeMs > windowStart)
            .filter(([uid]) => uid !== botId)
            .filter(([uid]) => includeBots || !(guild.members.cache.get(uid)?.user?.bot))
            .map(([uid]) => uid);

          // "Only their audio" — isolate one speaker instead of mixing everyone
          // currently talking. Falls back to the requester's own audio if no
          // explicit @user was given (a sensible "just clip me" default).
          const soloUserId = onlyThem ? (targetUserId || requestedById) : null;
          if (soloUserId) memberIds = memberIds.filter((uid) => uid === soloUserId);

          if (memberIds.length === 0) {
              const who = soloUserId ? (guild.members.cache.get(soloUserId)?.user?.username || 'that user') : null;
              this._notifyClipFailure(guild, triggerChannelId, who
                  ? `no recent audio from ${who} in the last ${seconds}s.`
                  : `no recent audio in the last ${seconds}s.`);
              return;
          }

          const mixed = this.getMixedClip(guildId, memberIds, seconds);

          const clipsDir = path.join(__dirname, '..', 'public', 'clips');
          if (!fs.existsSync(clipsDir)) fs.mkdirSync(clipsDir, { recursive: true });
          const cleanName = sanitizeClipName(nameOptional);
          const filename = cleanName ? `${cleanName}-${Date.now()}.wav` : `clip-${Date.now()}.wav`;
          const filepath = path.join(clipsDir, filename);

          const writer = new wav.FileWriter(filepath, { channels: 2, sampleRate: 48000, bitDepth: 16 });
          const buf = Buffer.from(mixed.buffer);
          writer.write(buf);
          writer.end();

          writer.on('done', async () => {
              const mp3Path = await wavToMp3(filepath);
              const sendPath = mp3Path || filepath;
              const fileUrl = `${process.env.CLIPS_BASE_URL || 'http://localhost:3000'}/clips/${filename}`;
              const titleText = titleOptional ? ` - ${titleOptional}` : '';
              const soloName = soloUserId ? (guild.members.cache.get(soloUserId)?.user?.username || 'them') : null;
              const soloNote = soloName ? ` (${soloName} only)` : '';

              let postedUrl = '';

              // Target clip to a specific user?
              const actualTargetUserId = targetUserId || requestedById;
              const dmPrefs = this.getDmPrefs(actualTargetUserId);

              if (dmPrefs) {
                  try {
                      const user = await this.client.users.fetch(actualTargetUserId);
                      if (user) {
                          const msg = await user.send({
                              content: `🎥 Voice Clip requested by **${requestedByName}**${soloNote}${titleText}`,
                              files: [sendPath]
                          });
                          if (msg.attachments.size > 0) postedUrl = msg.attachments.first().url;
                      }
                  } catch (e) { console.error('Failed to DM clip:', e); }
              } else {
                  const targetChannelId = gcfg.clipChannelId || process.env.CLIPS_CHANNEL_ID || triggerChannelId;
                  if (targetChannelId) {
                      try {
                          const destChan = guild.channels.cache.get(targetChannelId);
                          if (destChan && typeof destChan.send === 'function') {
                              const titleLine = titleOptional ? ` - ${titleOptional}` : '';
                              const msg = await destChan.send({
                                  content: `🎬 **${requestedByName}** clipped the last ${seconds}s${soloNote}!${titleLine}`,
                                  files: [sendPath]
                              });
                              if (msg.attachments.size > 0) postedUrl = msg.attachments.first().url;
                          }
                      } catch (e) { console.error('Failed to post clip to channel:', e); }
                  }
              }

              if (postedUrl) {
                  this.addUserClip(actualTargetUserId, titleOptional, postedUrl, guildId);
                  const clipRecord = { url: postedUrl, filename, requestedBy: requestedByName, title: titleOptional, seconds, timestamp: Date.now() };
                  this.addGuildClip(guildId, clipRecord);
                  this.webUI.emitToAll('clip_posted', { guildId, ...clipRecord });
              }

              if (!KEEP_UPLOADS && fs.existsSync(filepath)) {
                  setTimeout(() => { for (const f of [filepath, mp3Path]) { try { if (f) fs.unlinkSync(f); } catch (_) {} } }, 5000);
              }
          });
      } catch (e) {
          console.error('[clip] error:', e);
      }
  }

}

module.exports = GuildManager;
