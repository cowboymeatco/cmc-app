import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Harvest Calendar | Cowboy Meat Company',
}

export default function HarvestCalendarLayout({ children }: { children: React.ReactNode }) {
  return children
}
