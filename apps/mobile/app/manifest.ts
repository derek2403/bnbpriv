import type { MetadataRoute } from 'next'

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Quiet Wallet',
    short_name: 'Quiet',
    description: 'A private wallet for BNB Chain',
    start_url: '/',
    display: 'standalone',
    background_color: '#0a0c0f',
    theme_color: '#0a0c0f',
    icons: [
      { src: '/icon-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
  }
}
