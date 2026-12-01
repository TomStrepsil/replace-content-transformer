import type { StreamIndices } from "../../src/search-strategies/types.ts";
import type { StreamRegexMatch } from "../../src/search-strategies/regex/types.ts";
import { regexMatchDetailsOf, type CanonicalSegment } from "../search-strategy-results.ts";

/** What the string anchor strategy matches, without streaming: each anchor in turn, lazily. */
function lazyAnchorPattern(anchors: string[]): RegExp {
  return new RegExp(anchors.map(RegExp.escape).join("[\\s\\S]*?"));
}

/**
 * The matches of `pattern` in `haystack` without streaming, as `matchAll`
 * would, except that a zero-length match is skipped by one code point, as
 * the regex strategy documents.
 */
function nativeMatches(pattern: RegExp, haystack: string): RegExpExecArray[] {
  const scanner = new RegExp(pattern.source, `${pattern.flags}g`);
  const matches: RegExpExecArray[] = [];
  for (let match = scanner.exec(haystack); match; match = scanner.exec(haystack)) {
    if (match[0] === "") {
      scanner.lastIndex = match.index + String.fromCodePoint(haystack.codePointAt(match.index) ?? 0).length;
    } else {
      matches.push(match);
    }
  }
  return matches;
}

/** The canonical segments of `haystack` split at the {@link nativeMatches} of `pattern`. */
function nativeSegments(pattern: RegExp, haystack: string): CanonicalSegment[] {
  const segments: CanonicalSegment[] = [];
  let at = 0;
  for (const match of nativeMatches(pattern, haystack)) {
    if (match.index > at) segments.push({ isMatch: false, text: haystack.slice(at, match.index) });
    segments.push({ isMatch: true, text: match[0] });
    at = match.index + match[0].length;
  }
  if (at < haystack.length) segments.push({ isMatch: false, text: haystack.slice(at) });
  return segments;
}

/** The {@link nativeMatches} of `pattern` in `haystack`, in the form of `regexMatchDetailsOf`. */
function nativeMatchDetails(pattern: RegExp, haystack: string) {
  const results = nativeMatches(pattern, haystack).map((match) => ({
    isMatch: true as const,
    content: match as unknown as StreamRegexMatch,
    streamIndices: [match.index, match.index + match[0].length] as StreamIndices
  }));
  return regexMatchDetailsOf({ results, settledResults: [] });
}

/** The stream indices of each match among `segments`, which together are the whole haystack. */
function streamIndicesIn(segments: CanonicalSegment[]): StreamIndices[] {
  const indices: StreamIndices[] = [];
  let at = 0;
  for (const { isMatch, text } of segments) {
    if (isMatch) indices.push([at, at + text.length]);
    at += text.length;
  }
  return indices;
}

export { lazyAnchorPattern, nativeMatchDetails, nativeSegments, streamIndicesIn };
