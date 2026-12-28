const COUNT_FORMS = {
  agents: ['agent', 'agents'],
  stepsPerSecond: ['step/s', 'steps/s'],
  cellsTravelled: ['cell travelled', 'cells travelled'],
  waitTicks: ['wait tick', 'wait ticks'],
  unloads: ['unload', 'unloads'],
  tasksDone: ['task done', 'tasks done'],
  intentsFormed: ['intent formed', 'intents formed'],
  intentsChanged: ['changed intent this round', 'changed intents this round'],
  agentStartCells: ['agent start cell', 'agent start cells'],
  palletCells: ['pallet cell', 'pallet cells'],
} as const;

export type CountLabel = keyof typeof COUNT_FORMS;

export function tr(english: string): string { return english; }
export function translateMessage(english: string): string { return english; }
export function formatNumber(value: number): string { return value.toLocaleString('en-US'); }
export function countLabel(count: number, label: CountLabel): string {
  return COUNT_FORMS[label][count === 1 ? 0 : 1];
}
export function formatCount(count: number, label: CountLabel): string {
  return formatNumber(count) + ' ' + countLabel(count, label);
}
export function formatFixed(value: number, digits: number): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export function fmt(english: string, values: Record<string, string | number>): string {
  return english.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = values[key];
    return typeof value === 'number' ? formatNumber(value) : String(value ?? '');
  });
}

// The unlinked EPIBT source still uses this initializer.
export function initI18n(): void { document.documentElement.lang = 'en'; }
