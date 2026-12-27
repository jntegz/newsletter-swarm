// Home's preview states (?preview=), apart from their sample data: the router reads the address
// before it loads any page.
export type PreviewState = 'first-run' | 'ready' | 'established';

export const PREVIEW_STATES: { id: PreviewState; label: string }[] = [
  { id: 'first-run', label: 'First run' },
  { id: 'ready', label: 'Ready to send' },
  { id: 'established', label: 'Established' },
];
