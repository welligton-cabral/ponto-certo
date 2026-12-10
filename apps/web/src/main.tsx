import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './app/App.js';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Elemento #root ausente em index.html');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
