import { createRoot } from 'react-dom/client';
import { applyTheme } from '../ui/kit';
import { Popup } from './Popup';
import './popup.css';

applyTheme();
document.body.classList.add('cx-popup');
createRoot(document.getElementById('root')!).render(<Popup />);
