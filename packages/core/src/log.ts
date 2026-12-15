// One JSON object per line, so logs can be searched by run ID, site or step.
export function logEvent(event: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...fields }, (_key, value) =>
    value instanceof Error ? value.message : value);
  console.log(line);
}
