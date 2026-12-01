import { fc } from "@fast-check/vitest";

const MAX_CHUNKS = 12;
const MAX_CHUNK_UNITS = 8;

const REGEX_QUANTIFIERS = ["", "", "+", "+?", "*", "?", "{1,2}", "{0,2}", "{2}"];
const REGEX_ATOMS = ["a", "b", "c", "\\n", "[ab]", "[^a]", ".", "(?:ab)", "(b|ca)", "([ab])\\1"];
const REGEX_LOOKAHEADS = ["", "", "", "(?=b)", "(?=[ab]c)"];
const REGEX_FLAGS = ["", "s", "u", "su", "i", "si", "d", "ud"];

/**
 * Patterns over `a`, `b`, `c` and newlines, of the features the regex strategy
 * supports: literals, classes, groups, backreferences, alternation, greedy,
 * lazy and nullable quantifiers, positive lookaheads, and the `s`, `u`, `i`
 * and `d` flags. Boundary assertions, the `m` flag, lookbehinds and negative
 * lookaheads are documented as unsupported, so are left out.
 */
function regexPattern(): fc.Arbitrary<RegExp> {
  const element = fc
    .tuple(fc.constantFrom(...REGEX_ATOMS), fc.constantFrom(...REGEX_QUANTIFIERS), fc.constantFrom(...REGEX_LOOKAHEADS))
    .map(([atom, quantifier, lookahead]) => atom + quantifier + lookahead);
  const branch = fc.array(element, { minLength: 1, maxLength: 3 }).map((elements) => elements.join(""));
  return fc
    .tuple(fc.array(branch, { minLength: 1, maxLength: 2 }), fc.constantFrom(...REGEX_FLAGS))
    .map(([branches, flags]) => new RegExp(branches.join("|"), flags));
}

/**
 * A string of `units`, each a whole code point or token, so that a chunk
 * boundary never cuts a surrogate pair, as a `TextDecoder` never does.
 */
function textOver(units: readonly string[], { minLength = 0, maxLength = 4 } = {}): fc.Arbitrary<string> {
  return fc.string({ unit: fc.constantFrom(...units), minLength, maxLength });
}

/**
 * The chunks of a stream over `units`: at least one, none empty. The haystack
 * is their concatenation, so shrinking reduces the haystack and the split together.
 */
function chunksOver(units: readonly string[]): fc.Arbitrary<string[]> {
  return fc.array(textOver(units, { minLength: 1, maxLength: MAX_CHUNK_UNITS }), {
    minLength: 1,
    maxLength: MAX_CHUNKS
  });
}

/** One to `maxAnchors` non-empty anchors over `units`, for the string anchor strategy. */
function anchorsOver(units: readonly string[], maxAnchors = 3): fc.Arbitrary<string[]> {
  return fc.array(textOver(units, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: maxAnchors });
}

export { anchorsOver, chunksOver, regexPattern, textOver };
