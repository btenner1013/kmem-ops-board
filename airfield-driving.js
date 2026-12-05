import { evaluateAirfieldDriving } from './airfield-driving-core.js';
import { renderAirfieldDrivingPanel } from './airfield-driving-panel.js';

const dialog = document.getElementById('airfieldDrivingDialog');
const content = document.getElementById('airfieldDrivingContent');
let returnFocus;
let freshnessCheck;
let lastDisplay;

function refresh() {
  if (!dialog.open) return;
  const snapshot = window.kmemWeatherData ?? {};
  const now = window.getBoardNowMs();
  const summary = evaluateAirfieldDriving(snapshot, now, { unreachable: window.kmemWeatherFetchFailed === true });
  const display = JSON.stringify(summary);
  if (display === lastDisplay) return;
  renderAirfieldDrivingPanel(content, summary);
  lastDisplay = display;
}

document.addEventListener('kmem:open-airfield-driving', (event) => {
  if (dialog.open) return;
  returnFocus = event.detail.returnFocus;
  dialog.showModal();
  refresh();
  freshnessCheck = setInterval(refresh, 5000);
});

document.addEventListener('kmem:weather-snapshot', refresh);
document.addEventListener('visibilitychange', refresh);

dialog.querySelector('.driving-panel-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  clearInterval(freshnessCheck);
  returnFocus?.focus({ preventScroll: true });
});
