import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/design-system.css';
import './lib/approval-host';
import App from './App';
import { readClaimFromAddress } from './lib/start-claim';

readClaimFromAddress();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
