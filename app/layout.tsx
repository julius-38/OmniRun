import type { Metadata } from 'next';
import { Plus_Jakarta_Sans, JetBrains_Mono } from 'next/font/google';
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
    <html lang="en" className={`${plusJakartaSans.variable} ${jetbrainsMono.variable} dark`}>
      <body
        className="min-h-screen bg-[#09090B] font-sans text-[#FAFAFA] antialiased selection:bg-[#6366F1]/30 selection:text-white"
        suppressHydrationWarning
      >
        {children}
      </body>
    </html>
  );
}
