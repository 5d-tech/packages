// Read the PIC compatibility date at launch and from rt://info (agent-process.md).

import type { RuntimeInfo } from "./runtime-info.ts";

/** Accept only calendar dates whose UTC representation round-trips exactly. */
export function isCompatibilityDate(
  value: string | undefined,
): value is string {
  if (!value || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value))
    return false;
  const date = new Date(value);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/** Use the earlier date if the launcher and the RT server upgrade separately. */
export function runtimeVersionFrom(
  env: Record<string, string | undefined>,
  info?: Pick<RuntimeInfo, "runtimeVersion">,
): string | undefined {
  return [env.PIC_VERSION, env.AGRT_VERSION, info?.runtimeVersion]
    .filter(isCompatibilityDate)
    .sort()[0];
}

/** Whether the host declares support through the requested date, inclusive. */
export function runtimeVersionAtLeast(
  version: string | undefined,
  minimum: string,
): boolean {
  return (
    isCompatibilityDate(version) &&
    isCompatibilityDate(minimum) &&
    version >= minimum
  );
}
