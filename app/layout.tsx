import type { Metadata } from 'next';
import { Plus_Jakarta_Sans, JetBrains_Mono } from 'next/font/google';
import { ChunkRecoveryListener } from '@/components/ChunkRecoveryListener';
import './globals.css';

const plusJakartaSans = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-sans',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'OmniRun — Hybrid Local & Cloud LLM Control Plane',
  description:
    'Independent hybrid local llama.cpp and cloud Gemini LLM inference runner with zero-daemon Ollama blob discovery and an OpenAI-compatible API server.',
  openGraph: {
    title: 'OmniRun — Hybrid Local & Cloud LLM Control Plane',
    description:
      'Independent hybrid local llama.cpp and cloud Gemini LLM inference runner with zero-daemon Ollama blob discovery and an OpenAI-compatible API server.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'OmniRun — Hybrid Local & Cloud LLM Control Plane',
    description:
      'Independent hybrid local llama.cpp and cloud Gemini LLM inference runner with zero-daemon Ollama blob discovery and an OpenAI-compatible API server.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      data-theme="obsidian"
      className={`${plusJakartaSans.variable} ${jetbrainsMono.variable} dark`}
      suppressHydrationWarning
    >
      <body
        className="min-h-screen bg-[var(--bg-canvas)] font-sans text-[var(--text-primary)] antialiased transition-colors duration-200 selection:bg-[var(--accent-soft)] selection:text-[var(--text-primary)]"
        suppressHydrationWarning
      >
        <ChunkRecoveryListener />
        {children}
      </body>
    </html>
  );
}
