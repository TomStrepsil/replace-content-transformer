export const validateAtLeast = (name: string, value: unknown, minimum: number) => {
  if (typeof value !== "number" || !(value >= minimum)) {
    throw new RangeError(
      `${name} must be a number of at least ${minimum} (or Infinity), received ${String(value)}`
    );
  }
};

export const validateWholeNumberAtLeast = (name: string, value: unknown, minimum: number) => {
  validateAtLeast(name, value, minimum);
  if (value !== Infinity && !Number.isInteger(value)) {
    throw new RangeError(
      `${name} must be a whole number (or Infinity), received ${String(value)}`
    );
  }
};
