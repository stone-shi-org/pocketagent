import React from 'react';
import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import 'katex/dist/katex.min.css';
import './styles.css';
import { App } from './App.js';
import { installGlobalErrorHandlers } from './api/client-errors.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';

installGlobalErrorHandlers();

const container = document.getElementById('root');
if (!container) throw new Error('#root missing');

createRoot(container).render(
  <React.StrictMode>
    <ErrorBoundary boundary="app-root" variant="page">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
