import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import '@fontsource-variable/inter';
import './index.css';
import { App } from './App';
import { desktopProofHandler, PrivateConsole } from './owner-console/PrivateConsole';
import { Providers } from './components/ui';

const proof = desktopProofHandler();
const root = createRoot(document.getElementById('root')!);
if (proof) {
  root.render(<PrivateConsole proof={proof} />);
} else root.render(
  <StrictMode>
    <BrowserRouter>
      <Providers>
        <App />
      </Providers>
    </BrowserRouter>
  </StrictMode>,
);
