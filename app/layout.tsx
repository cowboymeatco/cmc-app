import type { Metadata } from 'next'
import './globals.css'
import AppShell from './components/AppShell'
import FeedbackButton from './components/FeedbackButton'
import NavLogger from './components/NavLogger'

export const metadata: Metadata = {
  title: 'CMC Operations | Cowboy Meat Company',
  description: 'Processing management for Cowboy Meat Company, Forsyth MT',
}

// Applies "Hide menu" (AppShell) before first paint so the page doesn't jump
// sideways on load. suppressHydrationWarning on <html> because this adds a
// class React didn't render.
const NAV_COLLAPSED_SCRIPT =
  "try{if(localStorage.getItem('cmcNavCollapsed')==='1')document.documentElement.classList.add('cmc-nav-collapsed')}catch(e){}"

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: NAV_COLLAPSED_SCRIPT }} />
      </head>
      <body className="min-h-full flex flex-col">
        <AppShell>{children}</AppShell>
        <FeedbackButton />
        <NavLogger />
      </body>
    </html>
  )
}
