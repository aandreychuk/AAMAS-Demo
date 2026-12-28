import './demo-shell.css';
import './style.css';
import warehouseMarkup from './views/warehouse.html?raw';

const url = new URL(location.href);
url.searchParams.delete('mode');
url.searchParams.delete('lang');
if (url.href !== location.href) history.replaceState(history.state, '', url);

document.querySelector<HTMLElement>('#demo-views')!.innerHTML = warehouseMarkup;
if (import.meta.env.VITE_MAPF_RUNTIME === 'server') {
  document.querySelector<HTMLElement>('.warehouse-heading h1')!.textContent = document.title = 'Warehouse';
  document.querySelector<HTMLElement>('#agent-count')!.closest('label')!.hidden = false;
}
void import('./main');
