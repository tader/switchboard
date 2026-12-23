import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
import '@fontsource-variable/inter';
import './index.css';
import { App } from './App';
import { Providers } from './components/ui';

// A data router lets editors block in-app navigation, including browser Back.
const router = createBrowserRouter([{ path: '*', element: <Providers><App /></Providers> }]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
