type Theme = 'system' | 'light' | 'dark';

/** Appearance is document-only; the system preference is the default. */
export function wireAppearance() {
  const menu = document.getElementById('desk-appearance');
  const trigger = menu?.querySelector<HTMLButtonElement>('.desk-theme-button');
  const options = menu?.querySelector<HTMLFieldSetElement>('#desk-theme-options');
  const current = menu?.querySelector('#desk-theme-current');
  if (!menu || !trigger || !options || !current) return;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const compact = matchMedia('(max-width: 850px)');
  const hint = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  let theme: Theme = 'system';

  const paint = () => {
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    const dark = theme === 'dark' || (theme === 'system' && system.matches);
    menu.dataset.dark = String(dark);
    if (hint) hint.content = dark ? '#12151b' : '#f3f4f6';
    const effective = dark ? 'Dark' : 'Light';
    current.textContent = theme === 'system' ? `Current: System (${effective})` : `Current: ${effective}`;
  };

  const show = (open: boolean) => {
    options.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  };
  trigger.addEventListener('click', () => show(options.hidden));
  menu.addEventListener('change', ({ target }) => {
    if (!(target instanceof HTMLInputElement) || target.name !== 'desk-theme' || !target.checked) return;
    const next = target.value;
    if (next !== 'system' && next !== 'light' && next !== 'dark') return;
    theme = next;
    paint();
  });
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || options.hidden || event.isComposing) return;
    event.preventDefault();
    show(false);
    trigger.focus();
  });
  menu.addEventListener('focusout', event => {
    if (!compact.matches || options.hidden || (event.relatedTarget instanceof Node && menu.contains(event.relatedTarget))) return;
    // The compact panel overlays the navigation below it. Leave focus on its
    // native destination, but remove the panel so that destination is visible.
    show(false);
  });
  system.addEventListener('change', paint);
  paint();
  menu.hidden = false;
}
