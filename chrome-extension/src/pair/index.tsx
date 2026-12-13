import { createRoot } from 'react-dom/client';
import { applyTheme } from '../ui/kit';
import { Pair } from './Pair';
import './pair.css';

applyTheme();
createRoot(document.getElementById('root')!).render(<Pair />);
