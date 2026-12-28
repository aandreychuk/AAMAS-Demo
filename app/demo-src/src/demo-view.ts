export type DemoView = 'warehouse' | 'maze';

export function onViewActivityChange(
  view: DemoView,
  update: (active: boolean) => void,
  { includeHidden = false }: { includeHidden?: boolean } = {},
): void {
  let previous: boolean | undefined;
  const sync = () => {
    const active = document.body.dataset.demoView === view && (includeHidden || !document.hidden);
    if (active === previous) return;
    previous = active;
    update(active);
  };
  window.addEventListener('demo:viewchange', sync);
  if (!includeHidden) document.addEventListener('visibilitychange', sync);
  sync();
}
