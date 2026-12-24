'use strict';
/**
 * Speech. Default engine is Windows SAPI through PowerShell: no API key,
 * no network, works on a stock Windows install. ElevenLabs is optional for
 * a nicer voice.
 *
 * Text reaches PowerShell base64-encoded, so quotes, ampersands and rupee
 * signs in a headline can never break the command line.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');

// Written-for-the-eye forms that a screen reader mangles.
const EXPANSIONS = [
  [/\bRs\.?\s?/gi, 'rupees '],
  [/₹\s?/g, 'rupees '],
  [/\bbps\b/gi, 'basis points'],
  [/\bYoY\b/gi, 'year on year'],
  [/\bQoQ\b/gi, 'quarter on quarter'],
  [/\bQ([1-4])\b/g, 'Q $1'],
  [/\bFY\s?(\d{2,4})\b/gi, 'financial year $1'],
  [/\bPAT\b/g, 'net profit'],
  [/\bEBITDA\b/g, 'EBITDA'],
  [/\bMoU\b/g, 'M O U'],
  [/\bUSFDA\b/g, 'U S F D A'],
  [/\bSEBI\b/g, 'SEBI'],
  [/\bMW\b/g, 'megawatt'],
  [/\bcr\b/gi, 'crore'],
  [/%/g, ' percent'],
  [/&/g, ' and '],
  [/\bvs\.?\b/gi, 'versus'],
  [/\bNSE\b/g, 'N S E'],
  [/\bBSE\b/g, 'B S E'],
  [/\bIPO\b/g, 'I P O'],
  [/\bCEO\b/g, 'C E O'],
  [/\bCFO\b/g, 'C F O'],
  [/\bMD\b/g, 'M D'],
  [/\bJV\b/g, 'joint venture'],
  [/\bQIP\b/g, 'Q I P'],
  [/\s{2,}/g, ' ']
];

function speechText(raw) {
  let t = String(raw || '').replace(/https?:\/\/\S+/g, '').replace(/[*_`#|]/g, ' ');
  for (const [re, rep] of EXPANSIONS) t = t.replace(re, rep);
  return t.replace(/\s{2,}/g, ' ').trim();
}

class Tts {
  constructor(cfg = {}) {
    this.cfg = cfg;
    this.queue = [];
    this.current = null;
    this.onStateChange = null;
  }

  setConfig(cfg) {
    this.cfg = cfg;
  }

  get speaking() {
    return !!this.current;
  }

  /** Queue a line. Resolves when it has finished being spoken. */
  say(text, { priority = false } = {}) {
    const clean = speechText(text);
    if (!clean || this.cfg.engine === 'off') return Promise.resolve(false);
    return new Promise((resolve) => {
      const job = { text: clean, resolve };
      if (priority) this.queue.unshift(job);
      else this.queue.push(job);
      this.pump();
    });
  }

  stop() {
    this.queue.forEach((j) => j.resolve(false));
    this.queue = [];
    if (this.current && this.current.proc) {
      try {
        this.current.proc.kill();
      } catch (_) {}
    }
  }

  async pump() {
    if (this.current || !this.queue.length) return;
    const job = this.queue.shift();
    this.current = job;
    this.emit(true);
    try {
      if (this.cfg.engine === 'elevenlabs' && this.cfg.elevenLabsKey) {
        await this.speakElevenLabs(job);
      } else {
        await this.speakSapi(job);
      }
    } catch (err) {
      // A failed voice must not stop the news pipeline.
      console.error('[tts]', err.message);
    }
    this.current = null;
    this.emit(false);
    job.resolve(true);
    this.pump();
  }

  emit(speaking) {
    if (this.onStateChange) {
      try {
        this.onStateChange(speaking);
      } catch (_) {}
    }
  }

  speakSapi(job) {
    return new Promise((resolve, reject) => {
      if (process.platform !== 'win32') {
        // Dev convenience on non-Windows: log instead of speaking.
        console.log('[tts:simulated]', job.text);
        return setTimeout(resolve, Math.min(4000, 350 + job.text.length * 45));
      }
      const b64 = Buffer.from(job.text, 'utf8').toString('base64');
      // config.rate is a 0.5-2.0 multiplier; SAPI wants -10..10.
      const mult = Number(this.cfg.rate ?? 1) || 1;
      const rate = Math.max(-10, Math.min(10, Math.round((mult - 1) * 5)));
      const voiceLine = this.cfg.sapiVoice
        ? `try { $s.SelectVoice([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(this.cfg.sapiVoice, 'utf8').toString('base64')}'))) } catch { }`
        : '';
      const script = [
        'Add-Type -AssemblyName System.Speech;',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
        voiceLine,
        `$s.Rate = ${rate};`,
        `$s.Volume = ${Math.max(0, Math.min(100, this.cfg.volume ?? 90))};`,
        `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'));`,
        '$s.Speak($t);',
        '$s.Dispose();'
      ].join(' ');

      const proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
      );
      job.proc = proc;
      let err = '';
      proc.stderr.on('data', (d) => (err += d.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0 || code === null) resolve();
        else reject(new Error(`SAPI exited ${code}: ${err.slice(0, 200)}`));
      });
    });
  }

  speakElevenLabs(job) {
    return new Promise((resolve, reject) => {
      const voiceId = this.cfg.elevenLabsVoiceId || '21m00Tcm4TlvDq8ikWAM';
      const body = JSON.stringify({
        text: job.text,
        model_id: 'eleven_turbo_v2_5',
        voice_settings: { stability: 0.4, similarity_boost: 0.8 }
      });
      const file = path.join(os.tmpdir(), `sb-${Date.now()}.mp3`);
      const req = https.request(
        {
          host: 'api.elevenlabs.io',
          path: `/v1/text-to-speech/${voiceId}`,
          method: 'POST',
          timeout: 30000,
          headers: {
            'xi-api-key': this.cfg.elevenLabsKey,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
          }
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`ElevenLabs HTTP ${res.statusCode}`));
          }
          const out = fs.createWriteStream(file);
          res.pipe(out);
          out.on('finish', () => {
            // Play through the Windows media player COM object, hidden.
            const script = `$p = New-Object -ComObject WMPlayer.OCX; $p.URL = '${file.replace(/'/g, "''")}'; $p.controls.play(); while ($p.playState -ne 1 -or $p.currentMedia.duration -eq 0) { Start-Sleep -Milliseconds 200; if ($p.playState -eq 1 -and $p.currentMedia.duration -gt 0) { break } }; Start-Sleep -Milliseconds 300;`;
            const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
              windowsHide: true,
              stdio: 'ignore'
            });
            job.proc = proc;
            proc.on('close', () => {
              fs.unlink(file, () => {});
              resolve();
            });
            proc.on('error', reject);
          });
          out.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  /** List installed SAPI voices so Settings can offer a dropdown. */
  static listVoices() {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve([]);
      const script =
        'Add-Type -AssemblyName System.Speech; ' +
        '(New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | ' +
        'ForEach-Object { $_.VoiceInfo.Name }';
      const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true
      });
      let out = '';
      proc.stdout.on('data', (d) => (out += d.toString()));
      proc.on('close', () => resolve(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
      proc.on('error', () => resolve([]));
    });
  }
}

module.exports = { Tts, speechText };
