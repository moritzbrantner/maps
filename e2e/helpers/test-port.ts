/**
 * The port a browser suite serves its own page on. Every suite starts its server and never
 * reuses a running one; `MAPS_TEST_PORT` moves it when another checkout holds the default.
 */
export function browserTestPort(
  defaultPort: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const value = env.MAPS_TEST_PORT;
  if (value === undefined || value === "") return defaultPort;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw new Error(`MAPS_TEST_PORT must be a port from 1 to 65535, got ${JSON.stringify(value)}.`);
  }
  return port;
}
