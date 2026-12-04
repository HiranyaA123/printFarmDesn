import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DemoApp } from './DemoApp.tsx';
import { Intro } from '../wing.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Intro site="demo" />
    <DemoApp />
  </StrictMode>
);
