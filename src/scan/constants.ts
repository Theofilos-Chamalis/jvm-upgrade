import { findBlocks, locOf, matchClose, VAR_DECL_RE, within, type Source, type Vars } from './code.js';

// Members of a companion object belong to the outer class name, so it is not a level of its own.
const TYPE_RE = /(?<!companion\s+)\b(?:object|class|interface)\s+(\w+)[^{}\n]*\{/g;

interface TypeBlock {
  name: string;
  start: number;
  end: number;
}

function typeBlocks(src: Source): TypeBlock[] {
  return [...src.code.matchAll(TYPE_RE)].map((m) => {
    const open = m.index + m[0].length - 1;
    return { name: m[1]!, start: open + 1, end: matchClose(src.code, open) };
  });
}

/** Names of the types around an offset, outermost first. */
function typePath(blocks: TypeBlock[], pos: number): string[] {
  return blocks.filter((b) => within(pos, [b])).map((b) => b.name);
}

/** String constants of a source file, keyed the way other files refer to them, such as `Versions.Compose.ui`. */
export function collectConstants(src: Source): Vars {
  const blocks = typeBlocks(src);
  const functions = findBlocks(src.code, 'fun\\s+[\\w.<>]+');
  const constants: Vars = new Map();
  for (const m of src.code.matchAll(VAR_DECL_RE)) {
    if (within(m.index, functions)) continue;
    constants.set([...typePath(blocks, m.index), m[1]!].join('.'), { value: m[3]!, loc: locOf(src, m, 3) });
  }
  return constants;
}

/** Constants as seen from an offset: names in the enclosing types come first, innermost type first. */
export function constantsFrom(src: Source, pos: number, constants: Vars): Vars[] {
  const path = typePath(typeBlocks(src), pos);
  const scopes = path.map((_, i) => {
    const prefix = `${path.slice(0, i + 1).join('.')}.`;
    return new Map([...constants].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
  });
  return [...scopes.reverse(), constants];
}
