import type { VoicePreferences } from './types';

export const VOICE_PREFS_STORAGE_KEY = 'omnirun.voice.prefs.v1';

export const DEFAULT_VOICE_PREFERENCES: VoicePreferences = {
  voiceModeEnabled: false,
  handsFreeLoop: false,
  sttEngine: 'auto',
  ttsEngine: 'auto',
  geminiVoice: 'Kore',
  speechRate: 1.04,
  roamMode: 'walkway',
};

export function loadVoicePreferences(): VoicePreferences {
  if (typeof window === 'undefined') return DEFAULT_VOICE_PREFERENCES;
  try {
    const raw = window.localStorage.getItem(VOICE_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_VOICE_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<VoicePreferences>;
    return {
      voiceModeEnabled: Boolean(parsed.voiceModeEnabled),
      handsFreeLoop: Boolean(parsed.handsFreeLoop),
      sttEngine:
        parsed.sttEngine === 'browser' || parsed.sttEngine === 'gemini'
          ? parsed.sttEngine
          : 'auto',
      ttsEngine:
        parsed.ttsEngine === 'browser' || parsed.ttsEngine === 'gemini'
          ? parsed.ttsEngine
          : 'auto',
      geminiVoice:
        parsed.geminiVoice === 'Zephyr' ||
        parsed.geminiVoice === 'Puck' ||
        parsed.geminiVoice === 'Fenrir' ||
        parsed.geminiVoice === 'Charon'
          ? parsed.geminiVoice
          : 'Kore',
      speechRate:
        typeof parsed.speechRate === 'number' &&
        parsed.speechRate >= 0.75 &&
        parsed.speechRate <= 1.4
          ? parsed.speechRate
          : 1.04,
      roamMode:
        parsed.roamMode === 'free' || parsed.roamMode === 'pinned'
          ? parsed.roamMode
          : 'walkway',
    };
  } catch {
    return DEFAULT_VOICE_PREFERENCES;
  }
}

export function saveVoicePreferences(prefs: VoicePreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(VOICE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage failures
  }
}

export interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [altIndex: number]: {
        transcript: string;
      };
    };
  };
}

export interface BrowserSpeechRecognitionErrorEvent {
  error: string;
  message?: string;
}

export interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

export function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isBrowserSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionConstructor() !== null;
}

export function isBrowserSpeechSynthesisSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

export function prepareSpeechText(markdown: string): string {
  let text = markdown;
  // Replace fenced code blocks with a natural spoken summary
  text = text.replace(/```[\s\S]*?```/g, ' I have included a code snippet in the chat. ');
  // Unwrap inline code
  text = text.replace(/`([^`]+)`/g, '$1');
  // Unwrap markdown links
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
  // Replace bare URLs
  text = text.replace(/https?:\/\/\S+/g, 'link');
  // Remove markdown headings, blockquotes, emphasis, list markers, table pipes
  text = text.replace(/^#{1,6}\s+/gm, '');
  text = text.replace(/^>\s?/gm, '');
  text = text.replace(/^[-*+]\s+/gm, '');
  text = text.replace(/^\d+\.\s+/gm, '');
  text = text.replace(/[*_~|]/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();

  if (text.length > 900) {
    const sliced = text.slice(0, 900);
    const lastPeriod = Math.max(
      sliced.lastIndexOf('. '),
      sliced.lastIndexOf('! '),
      sliced.lastIndexOf('? ')
    );
    text = lastPeriod > 400 ? sliced.slice(0, lastPeriod + 1) : `${sliced}...`;
  }

  return text;
}

export function prepareBubbleSnippet(markdown: string, maxChars = 155): string {
  const clean = prepareSpeechText(markdown);
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

export function selectPreferredBrowserVoice(): SpeechSynthesisVoice | null {
  if (!isBrowserSpeechSynthesisSupported()) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;

  const enVoices = voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
  const pool = enVoices.length > 0 ? enVoices : voices;

  const preferredKeywords = ['natural', 'aria', 'samantha', 'karen', 'google', 'jenny', 'nova'];
  for (const kw of preferredKeywords) {
    const match = pool.find((v) => v.name.toLowerCase().includes(kw));
    if (match) return match;
  }

  return pool[0] ?? null;
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to encode recorded audio.'));
    reader.readAsDataURL(blob);
  });
}

export function base64ToBlob(base64: string, mimeType: string): Blob {
  const byteChars = atob(base64);
  const bytes = new Uint8Array(byteChars.length);
  for (let i = 0; i < byteChars.length; i++) {
    bytes[i] = byteChars.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}
