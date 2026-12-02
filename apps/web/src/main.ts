import { isHealth } from '../../../packages/shared/src/contracts.ts';

async function showServiceState() {
  const badge = document.getElementById('service-status');
  if (!badge) return;
  try {
    const response = await fetch('/api/health', { cache: 'no-store' });
    const value: unknown = await response.json();
    if (!response.ok || !isHealth(value)) throw new Error('Service unavailable');
    badge.textContent = 'Worker connected';
    badge.dataset.state = 'ready';
  } catch {
    badge.textContent = 'Worker unavailable';
    badge.dataset.state = 'offline';
  }
}

void showServiceState();
