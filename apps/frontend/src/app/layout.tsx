import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import '@fontsource-variable/geist';
import './globals.css';
import Providers from './providers';

export const metadata: Metadata = {
  title: { default: 'FinCore', template: '%s · FinCore' },
  description: 'An educational digital wallet and ledger simulation.',
};

export const viewport: Viewport = { themeColor: '#101828' };

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
