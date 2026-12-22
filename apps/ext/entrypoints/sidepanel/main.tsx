import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App.tsx';

import './style.css';

// Styles that differ in the extension (a docked tab bar instead of the floating one) key off this.
document.documentElement.dataset.surface = 'extension';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
