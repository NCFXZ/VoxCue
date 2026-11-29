import ReactDOM from 'react-dom/client';
import { MobileApp } from './App';
import { createMobileConnection } from './connection';
import { installScrollbarGutters } from '../lib/scrollbarGeometry';
import './styles.css';

const stopScrollbars = installScrollbarGutters(
  '.mobile-answer-scroll, .mobile-composer, .mobile-welcome, .mobile-settings, ' +
  '.mobile-composer textarea, .mobile-composer .mobile-error',
);
const disposeScrollbars = () => {
  stopScrollbars();
  window.removeEventListener('beforeunload', disposeScrollbars);
};
window.addEventListener('beforeunload', disposeScrollbars, { once: true });
if (import.meta.hot) import.meta.hot.dispose(disposeScrollbars);
const connection = createMobileConnection();
ReactDOM.createRoot(document.getElementById('root')!).render(<MobileApp connection={connection} />);
