'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  // Coverage: every listed security. The watchlist only raises priority.
  watchlist: [],
  ruleFloor: 28,          // below this, an item never reaches the feed
  speakFloor: 50,         // at or above this, the bot speaks unprompted
  pollMinutes: 6,         // during market hours
  pollMinutesOffHours: 25,
  marketHours: { start: '09:00', end: '15:45', tz: 'Asia/Kolkata' },
  briefings: { preOpen: '09:05', midday: '12:30', close: '15:45', enabled: true },
  speakOnlyDuringMarketHours: false,
  quietHours: { start: '22:30', end: '07:30', enabled: true },
  maxSpokenPerHour: 8,
  voice: {
    engine: 'sapi',       // 'sapi' (built into Windows) | 'elevenlabs' | 'off'
    sapiVoice: '',        // blank = Windows default; e.g. "Microsoft Heera Desktop"
    rate: 1,              // -10..10 for SAPI
    volume: 90,
    elevenLabsKey: '',
    elevenLabsVoiceId: ''
  },
  llm: {
    provider: 'none',     // 'none' | 'anthropic' | 'openai'
    apiKey: '',
    model: 'claude-haiku-4-5',
    maxBatch: 12
  },
  quotes: {
    provider: 'none',     // 'none' | 'dhan' | 'angelone' | 'yahoo'
    dhanClientId: '',
    dhanAccessToken: '',
    angelApiKey: '',
    angelClientId: '',
    angelPassword: '',
    angelTotpSecret: ''
  },
  character: {
    mood: 'cheerful',     // cheerful | deadpan | hype
    scale: 1,
    side: 'right',
    jokesEnabled: true,
    reactToMarket: true
  },
  startWithWindows: true,
  refreshSecuritiesOnStart: true,
  disabledFeeds: []
};

function deepMerge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

class Config {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'config.json');
    this.load();
  }

  load() {
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (_) {
      saved = {};
    }
    this.data = deepMerge(DEFAULTS, saved);
    return this.data;
  }

  save(patch) {
    this.data = deepMerge(this.data, patch || {});
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    return this.data;
  }

  get() {
    return this.data;
  }
}

module.exports = { Config, DEFAULTS, deepMerge };
