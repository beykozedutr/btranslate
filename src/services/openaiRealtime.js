'use strict';

const WebSocket = require('ws');
const config = require('../config');
const { LANGUAGES } = require('../config/languages');
const logger = require('../utils/logger');

/**
 * OpenAIRealtimeSession — backend-owned WebSocket to OpenAI's dedicated
 * real-time speech-to-speech translation endpoint (`/v1/realtime/translations`,
 * model `gpt-realtime-translate`). The API key stays on the server.
 *
 * Protocol (as used by BTranslate's original implementation):
 *   - Connect: wss://api.openai.com/v1/realtime/translations?model=<model>
 *     Header: Authorization: Bearer <OPENAI_API_KEY>
 *   - Configure: { type:'session.update', session:{ audio:{
 *       input:{ transcription:{ model:'gpt-realtime-whisper' },
 *               noise_reduction:{ type:'near_field' } },
 *       output:{ language:<targetLang code, e.g. 'en'> } } } }
 *     (source transcript deltas are only sent when transcription is set)
 *   - Send audio: { type:'session.input_audio_buffer.append', audio:<base64 PCM16> }
 *   - Receive: session.input_transcript.delta (source text),
 *              session.output_transcript.delta (translated text),
 *              session.output_audio.delta (translated audio, base64 PCM16 24kHz)
 *
 * Emitted events via onEvent:
 *   { kind:'status', connected, reason? }  { kind:'reconnecting' }
 *     reason: 'no_key' | 'auth' | 'model' | 'quota' | 'closed' | 'network'
 *   { kind:'transcript', text }   (source language)
 *   { kind:'translation', text }  (target language)
 *   { kind:'audio', base64 }      (translated speech)
 *   { kind:'error', message }
 */
const TRANSCRIBE_MODEL = 'gpt-realtime-whisper';

/**
 * Map an OpenAI error code to a reason, or null. OpenAI accepts the WebSocket
 * even with a bad key, then sends an error frame and closes with the reason
 * "invalid_request_error.invalid_api_key".
 */
function codeReason(code) {
  const c = String(code || '');
  if (/invalid_api_key|invalid_authentication|account_deactivated/.test(c)) return 'auth';
  if (/insufficient_quota|rate_limit|billing/.test(c)) return 'quota';
  if (/model_not_found|invalid_model|permission|unsupported_country/.test(c)) return 'model';
  return null;
}

/** Why OpenAI refused the WebSocket handshake. */
function handshakeReason(status) {
  if (status === 401) return 'auth';
  if (status === 403 || status === 404) return 'model';
  if (status === 429) return 'quota';
  return 'network';
}

class OpenAIRealtimeSession {
  constructor({ source, target, onEvent }) {
    this.source = source;
    this.target = target;
    this.onEvent = onEvent || (() => {});
    this.ws = null;
    this.connected = false;
    this.closedByUs = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.failure = null; // why the current attempt failed
    this.detail = '';    // OpenAI's own words, or the network error code
  }

  get enabled() {
    return Boolean(config.openai.apiKey);
  }

  _url() {
    const base = config.openai.realtimeUrl.replace(/\/+$/, '');
    return `${base}?model=${encodeURIComponent(config.openai.model)}`;
  }

  start() {
    if (!this.enabled) {
      logger.warn('OPENAI_API_KEY not set — OpenAI realtime engine unavailable.');
      this.onEvent({ kind: 'status', connected: false, reason: 'no_key' });
      return;
    }
    this.closedByUs = false;
    this._connect();
  }

  _connect() {
    if (this.closedByUs) return;
    this.failure = null;
    this.detail = '';
    let ws;
    try {
      ws = new WebSocket(this._url(), {
        headers: { Authorization: `Bearer ${config.openai.apiKey}` },
      });
    } catch (e) {
      logger.error('OpenAI realtime connect threw', e);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      try {
        ws.send(JSON.stringify({
          type: 'session.update',
          session: {
            audio: {
              input: {
                transcription: { model: TRANSCRIBE_MODEL },
                noise_reduction: { type: 'near_field' },
              },
              output: { language: LANGUAGES[this.target]?.code || this.target },
            },
          },
        }));
      } catch (e) {
        logger.error('OpenAI session.update failed', e);
      }
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch (e) { return; }
      const type = msg.type || '';
      if (type === 'session.created') {
        // Only now is the key accepted: an open socket alone proves nothing.
        this.connected = true;
        this.reconnectAttempts = 0;
        logger.info(`OpenAI realtime connected (${this.source}->${this.target}, ${config.openai.model})`);
        this.onEvent({ kind: 'status', connected: true });
      } else if (type === 'session.input_transcript.delta') {
        if (msg.delta) this.onEvent({ kind: 'transcript', text: msg.delta });
      } else if (type === 'session.output_transcript.delta') {
        if (msg.delta) this.onEvent({ kind: 'translation', text: msg.delta });
      } else if (type === 'session.output_audio.delta') {
        const b64 = msg.delta || msg.audio;
        if (b64) this.onEvent({ kind: 'audio', base64: b64 });
      } else if (type === 'error') {
        logger.error(`OpenAI realtime error frame: ${JSON.stringify(msg).slice(0, 300)}`);
        const { code, message } = msg.error || {};
        this.failure = codeReason(code);
        this.detail = String(message || code || 'openai_error').slice(0, 300);
        // Before the session exists the error is followed by a close, which reports it.
        if (this.connected) this.onEvent({ kind: 'error', message: this.detail });
      }
    });

    // With this listener attached, ws leaves closing the socket to us; without
    // terminate() there would be no 'close' event, so no status and no retry.
    ws.on('unexpected-response', (req, res) => {
      this.failure = handshakeReason(res.statusCode);
      let body = '';
      res.on('data', (c) => { if (body.length < 500) body += c.toString(); });
      res.on('end', () => {
        logger.error(`OpenAI realtime handshake rejected: HTTP ${res.statusCode}` + (body ? ` — ${body.slice(0, 300)}` : ''));
        ws.terminate();
      });
    });

    ws.on('error', (err) => {
      if (this.failure) return; // rejected handshake, already logged
      logger.error(`OpenAI realtime error (${this._url()})`, err);
      this.failure = 'network';
      this.detail = err.code || err.message || '';
    });

    ws.on('close', (code, closeReason) => {
      const why = closeReason ? closeReason.toString().slice(0, 300) : '';
      this.connected = false;
      logger.info(`OpenAI realtime disconnected (${this.source}->${this.target}) code=${code}${why ? ` ${why}` : ''}`);
      const reason = codeReason(why) || this.failure || 'closed';
      this.onEvent({ kind: 'status', connected: false, reason, detail: this.detail || why || `code ${code}` });
      // A bad key or an unavailable model needs an admin, not another attempt.
      if (!this.closedByUs && reason !== 'auth' && reason !== 'model') this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    if (this.closedByUs) return;
    this.reconnectAttempts += 1;
    const delay = Math.min(10000, 500 * 2 ** this.reconnectAttempts);
    this.onEvent({ kind: 'reconnecting' });
    logger.info(`OpenAI realtime reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  sendAudio(buffer) {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        type: 'session.input_audio_buffer.append',
        audio: buffer.toString('base64'),
      }));
    } catch (e) { /* socket not ready */ }
  }

  stop() {
    this.closedByUs = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      // Detach first so late frames / the close event of this socket can't
      // leak into a newer session; keep a no-op error handler so a late
      // socket error doesn't become an uncaught 'error' event.
      const ws = this.ws;
      ws.removeAllListeners();
      ws.on('error', () => {});
      try { ws.terminate(); } catch (e) { /* ignore */ }
    }
    this.ws = null;
    this.connected = false;
    this.onEvent = () => {};
  }
}

module.exports = { OpenAIRealtimeSession };
