import { PageBoundary } from './components/PageBoundary';
import { stripReturn } from './recovery';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import '@fontsource-variable/inter';
import './index.css';
import { App } from './App';
import { Providers } from './components/ui';

stripReturn();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PageBoundary>
      <BrowserRouter>
        <Providers>
          <App />
        </Providers>
      </BrowserRouter>
    </PageBoundary>
  </StrictMode>,
);
