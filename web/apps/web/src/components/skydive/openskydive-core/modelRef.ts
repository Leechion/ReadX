const DEMO = "demo";

export interface ModelRef {
  provider: string;
  model: string;
}

/** The scripted Demo: no model runs, nothing is sent over the network, and nothing is clicked. */
export const DEMO_MODEL: ModelRef = { provider: DEMO, model: "scripted" };

export const isDemoModel = (ref: ModelRef): boolean => ref.provider === DEMO;

export function formatModelRef(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`;
}
