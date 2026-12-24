import { readFile } from 'node:fs/promises';
import type { Location } from '../types.js';

export interface Source {
  file: string;
  code: string;
}

export interface Value {
  value: string;
  loc?: Location;
}

export type Vars = Map<string, Value>;

export interface Span {
  start: number;
  end: number;
}

/** A variable set to a plain string: `val x = "1"`, `def x = '1'`, `static final String X = "1"`. */
export const VAR_DECL_RE = /\b(?:val|var|def|String)\s+(\w+)\s*(?::\s*String\s*)?(?:=|by\s+extra\s*\()\s*(["'])([^"'$\n]*)\2/dg;

/** Replaces everything but line breaks with spaces, so offsets stay the same. */
const blank = (text: string) => text.replace(/[^\n]+/g, (line) => ' '.repeat(line.length));

export function stripCode(src: string): string {
  const token = /\/\/|\/\*|["']/g;
  let out = '';
  let copied = 0;
  for (let m = token.exec(src); m; m = token.exec(src)) {
    if (m[0] === '"' || m[0] === "'") {
      token.lastIndex = skipString(src, m.index);
      continue;
    }
    const close = m[0] === '//' ? src.indexOf('\n', m.index) : src.indexOf('*/', m.index + 2);
    const end = close < 0 ? src.length : m[0] === '//' ? close : close + 2;
    out += src.slice(copied, m.index) + blank(src.slice(m.index, end));
    copied = token.lastIndex = end;
  }
  return out + src.slice(copied);
}

function skipString(src: string, i: number): number {
  const quote = src[i]!;
  const delim = src.startsWith(quote.repeat(3), i) ? quote.repeat(3) : quote;
  let j = i + delim.length;
  while (j < src.length) {
    if (src[j] === '\\') j += 2;
    else if (src.startsWith(delim, j)) return j + delim.length;
    else if (delim.length === 1 && src[j] === '\n') return j;
    else j++;
  }
  return j;
}

export async function readSource(file: string, strip: (s: string) => string): Promise<Source | undefined> {
  try {
    return { file, code: strip(await readFile(file, 'utf8')) };
  } catch {
    return undefined;
  }
}

export function findBlocks(code: string, name: string): Span[] {
  const re = new RegExp(`\\b${name}\\s*(?:\\([^()]*\\))?\\s*\\{`, 'g');
  return [...code.matchAll(re)].map((m) => {
    const open = m.index + m[0].length - 1;
    return { start: open + 1, end: matchClose(code, open) };
  });
}

export function matchClose(code: string, open: number): number {
  const opener = code[open];
  const closer = opener === '[' ? ']' : '}';
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === opener) depth++;
    else if (code[i] === closer && --depth === 0) return i;
  }
  return code.length;
}

export function within(pos: number, spans: Span[]): boolean {
  return spans.some((s) => pos >= s.start && pos < s.end);
}

export function matchesIn(code: string, re: RegExp, spans?: Span[]): RegExpExecArray[] {
  return [...code.matchAll(re)].filter((m) => !spans || within(m.index, spans));
}

export function locOf(src: Source, m: RegExpExecArray, group: number): Location {
  const [start, end] = m.indices![group]!;
  return { file: src.file, start, end };
}
