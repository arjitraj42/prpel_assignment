import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'KSPDB Fault Monitor | Karnataka Power Utility',
  description: 'Fault detection, pole-level telemetry, and network state monitoring dashboard for Karnataka State Power Distribution Board.',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        {children}
      </body>
    </html>
  );
}
