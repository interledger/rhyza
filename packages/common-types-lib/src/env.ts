// A setting from the environment that must be a positive integer, such as a
// count or a time in milliseconds. Unset or empty gives the fallback; any
// other value that isn't a positive integer stops the service at start.
export function positiveIntFromEnv(name: string, fallback: number): number;
export function positiveIntFromEnv(
  name: string,
  fallback?: number
): number | undefined;
export function positiveIntFromEnv(
  name: string,
  fallback?: number
): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, not ${raw}`);
  }
  return value;
}
