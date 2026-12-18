import { GoogleGenAI } from '@google/genai';
import type { GeminiTtsVoice } from '../lib/types';
import { securityManager } from './securityManager';

let cachedAudioAi: GoogleGenAI | null = null;
let cachedKey = '';

function getAudioGeminiClient(): GoogleGenAI | null {
  const key = securityManager.resolveServerSecret('GEMINI_API_KEY') || '';
  if (!key) return null;
  if (!cachedAudioAi || cachedKey !== key) {
    // Audio transcription and TTS require v1beta on @google/genai
    cachedAudioAi = new GoogleGenAI({
      apiKey: key,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedKey = key;
  }
  return cachedAudioAi;
}

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp3',
  'audio/mpeg',
  'audio/ogg',
  'audio/mp4',
  'audio/aac',
  'audio/flac',
]);

const ALLOWED_VOICES = new Set<GeminiTtsVoice>([
  'Kore',
  'Zephyr',
  'Puck',
  'Fenrir',
  'Charon',
]);

const MAX_AUDIO_BASE64_LENGTH = 14 * 1024 * 1024;
const MAX_TTS_TEXT_LENGTH = 1600;

export function normalizeAudioMimeType(rawMime: string): string | null {
  const base = rawMime.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_AUDIO_MIME_TYPES.has(base)) return null;
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'audio/mpeg') return 'audio/mp3';
  return base;
}

export function extractBase64Payload(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AUDIO_BASE64_LENGTH) return null;
  const dataUrlMatch = /^data:[^;]+;base64,([\s\S]+)$/.exec(trimmed);
  const b64 = dataUrlMatch ? dataUrlMatch[1].trim() : trimmed;
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  return b64;
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('RESOURCE_EXHAUSTED')
  );
}

export async function transcribeAudioWithGemini(params: {
  audioBase64: string;
  mimeType: string;
}): Promise<{ transcript: string; model: string }> {
  const audioAi = getAudioGeminiClient();
  if (!audioAi) {
    throw Object.assign(
      new Error('Offline Local Mode: Gemini transcription unavailable without GEMINI_API_KEY.'),
      { statusCode: 503 }
    );
  }

  const cleanMime = normalizeAudioMimeType(params.mimeType);
  if (!cleanMime) {
    throw Object.assign(
      new Error(`Unsupported audio MIME type "${params.mimeType}".`),
      { statusCode: 400 }
    );
  }

  const data = extractBase64Payload(params.audioBase64);
  if (!data) {
    throw Object.assign(
      new Error('Invalid or oversized audio payload.'),
      { statusCode: 400 }
    );
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data,
            mime_type: cleanMime,
          },
          {
            type: 'text',
            text: 'Transcribe the spoken words accurately. Output only the verbatim spoken transcript without quotes or extra commentary.',
          },
        ],
        store: false,
      });

      return {
        transcript: (interaction.output_text ?? '').trim(),
        model: 'gemini-3.5-transcribe',
      };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isTransientError(err)) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}

export async function synthesizeSpeechWithGemini(params: {
  text: string;
  voice?: string;
}): Promise<{ audioBase64: string; mimeType: string; model: string; voice: GeminiTtsVoice }> {
  const audioAi = getAudioGeminiClient();
  if (!audioAi) {
    throw Object.assign(
      new Error('Offline Local Mode: Gemini TTS unavailable without GEMINI_API_KEY.'),
      { statusCode: 503 }
    );
  }

  const cleanText = params.text.trim().slice(0, MAX_TTS_TEXT_LENGTH);
  if (!cleanText) {
    throw Object.assign(new Error('Text is required for speech synthesis.'), {
      statusCode: 400,
    });
  }

  const requestedVoice = (params.voice || 'Kore') as GeminiTtsVoice;
  const voice: GeminiTtsVoice = ALLOWED_VOICES.has(requestedVoice)
    ? requestedVoice
    : 'Kore';

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: cleanText,
            annotations: [
              {
                type: 'speech_metadata',
                style: 'Warm, expressive, natural conversational AI companion',
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: 'en-US',
              voice,
            },
          ],
        },
        store: false,
      });

      const audio = interaction.output_audio;
      if (!audio?.data) {
        throw new Error('Gemini TTS returned an empty audio clip.');
      }

      return {
        audioBase64: audio.data,
        mimeType: audio.mime_type || 'audio/wav',
        model: 'gemini-3.8-flash-lite-tts',
        voice,
      };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isTransientError(err)) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}
