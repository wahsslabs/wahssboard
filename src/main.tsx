import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
// The fonts are part of the build: the board loads nothing from other servers. Their
// licence is in public/fonts-license.txt.
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/geist-mono/wght.css';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
