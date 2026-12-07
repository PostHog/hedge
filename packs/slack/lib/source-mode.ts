export const sharedSourceChoices = [
  { value: "off", label: "Off: your own Slack app starts your threads" },
  { value: "shadow", label: "Shadow: your own app starts them, and the shared app only logs what it would start" },
  { value: "on", label: "On: the shared app starts them, and your own app no longer hears your marks but still checks them and answers in Slack; threads saved before saved threads named their owner stop updating until you react to them again" },
] as const;
export type SharedSourceMode = (typeof sharedSourceChoices)[number]["value"];
export const sharedSourceDefault: SharedSourceMode = "off";

export function sharedSourceMode(value: unknown): SharedSourceMode {
  const known = sharedSourceChoices.find((choice) => choice.value === value);
  if (!known) throw new Error(`slack.sharedSource is not ${sharedSourceChoices.map((choice) => choice.value).join(", ")}. Set it with hedge set slack.sharedSource=${sharedSourceDefault}.`);
  return known.value;
}
