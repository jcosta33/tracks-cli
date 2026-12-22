import type { Config } from "../platform/config";
import type { TrackDetails } from "../platform/state";
import { LanesError } from "../runtime";

const usage = (message: string): never => {
  throw new LanesError("USAGE", message);
};
const shapes: Record<keyof TrackDetails, [RegExp, string]> = {
  type: [/^[a-z][a-z0-9-]{0,39}$/, "a lowercase word"],
  issue: [/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, "an issue number or key"],
  model: [
    /^[a-z0-9][a-z0-9.+-]{0,39}$/,
    "the lowercase name of the model that writes the change",
  ],
};
// What the policy asks to know about a track before work starts.
export function trackDetails(config: Config, given: TrackDetails): TrackDetails {
  const { naming } = config;
  const details: TrackDetails = {};
  for (const key of ["type", "issue", "model"] as const) {
    const value = given[key];
    if (value === undefined) {
      if (naming.required.includes(key)) usage(`Policy requires --${key}`);
      continue;
    }
    const [shape, meaning] = shapes[key];
    if (!shape.test(value)) usage(`--${key} must be ${meaning}`);
    details[key] = value;
  }
  if (details.type && naming.types.length && !naming.types.includes(details.type))
    usage(`--type must be one of ${naming.types.join(", ")}`);
  return details;
}
// A detail the track lacks leaves nothing behind, and an empty part of a branch disappears.
export function trackNames(
  config: Config,
  id: string,
  details: TrackDetails,
): { branch: string; directory: string } {
  const fill = (template: string) =>
    template.replace(/\{(id|type|issue)\}/g, (_, key: "id" | "type" | "issue") =>
      key === "id" ? id : (details[key] ?? ""),
    );
  return {
    branch: fill(config.naming.branch).split("/").filter(Boolean).join("/"),
    directory: fill(config.naming.directory),
  };
}
