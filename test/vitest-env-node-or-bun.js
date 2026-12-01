/* global process */

export function get(name) {
  return process.env[name];
}

export function isCI() {
  return get("CI") === "true";
}
