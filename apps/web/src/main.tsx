import '@fontsource-variable/figtree';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { watchFirmware } from './firmware/catalogue';
import { watchPrompts } from './firmware/prompt';
import './shell';
import { seek } from './store';
import { watchUpdates } from './update';
import './styles.css';

// Reach for the ring used last time, so a launch needs no pairing step.
seek();
watchUpdates();
// Look for newer ring firmware in the background, and ask about it when its ring connects.
watchFirmware();
watchPrompts();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
