// Root layout for the Next.js app router.
//
// Loads the design-system stylesheet (Tailwind v4 + @client/ui tokens) and
// the Inter typeface. Branded shell ships per page; layout stays minimal.

import type { ReactNode } from 'react';

import { Inter } from 'next/font/google';

import './globals.css';

export const metadata = {
  title: 'Client Portal',
  description: 'Client Portal — the Example Client operations platform.',
};

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-inter',
});

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={inter.variable}>
      <body className="min-h-screen bg-background text-foreground antialiased">{children}</body>
    </html>
  );
}
