import type { Tone } from "../../page/cast.ts";

export type Item = { title: string; line: string; art: string; tone: Tone };

export type Explainer = {
  moment: string;
  headline: { lead: string; mark: string };
  art: string;
  tone: Tone;
  strip: string;
  diagramRoot: string;
  itemsLabel: string;
  items: Item[];
  ticks: string[];
  link: { label: string; url: string };
};

export const eyebrow = (explainer: Explainer) => `Hedge · ${explainer.moment}`;

export const headline = (explainer: Explainer) => `${explainer.headline.lead} ${explainer.headline.mark}`;

export const phraseParts = (phrase: string) => phrase.split("`").map((text, index) => ({ text, code: index % 2 === 1 }));
