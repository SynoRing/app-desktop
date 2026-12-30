import '@fontsource-variable/figtree';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { seek } from './store';
import { watchUpdates } from './update';
import './styles.css';

// Reach for the ring used last time, so a launch needs no pairing step.
seek();
watchUpdates();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
