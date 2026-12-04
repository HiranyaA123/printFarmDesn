import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TeamApp } from './TeamApp.tsx';
import { Intro } from '../wing.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Intro site="team" />
    <TeamApp />
  </StrictMode>
);
