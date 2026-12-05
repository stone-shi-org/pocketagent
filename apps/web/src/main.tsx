import React from 'react';
import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import 'katex/dist/katex.min.css';
import './styles.css';
import { App } from './App.js';
import { syncEmbedModeClass } from './embed-mode.js';

// Set `html.embed-mode` before the first paint so `/embed/` never flashes
// oversized mobile/touch fonts during auth check or initial render.
syncEmbedModeClass();

const container = document.getElementById('root');
if (!container) throw new Error('#root missing');

createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
