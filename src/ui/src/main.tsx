import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './i18n'
import './app.css'

function mount(lab?: typeof import('./components/WishboardLab')) {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App lab={lab} />
    </React.StrictMode>
  )
}

// Only the isolated test build uses this Vite mode. The normal build drops the import.
if (import.meta.env.MODE === 'wishboard') void import('./components/WishboardLab').then(mount)
else mount()
