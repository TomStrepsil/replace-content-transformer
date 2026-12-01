/* global Deno */

export function get(name) {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
}

export function isCI() {
  // GitHub Actions sets CI="true" (as a string)
  return get("CI") === "true";
}
