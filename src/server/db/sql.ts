/**
 * The only way SQL is built here. Every ${value} becomes a bound parameter;
 * only another sql`` fragment is spliced in as text, so user input can never
 * turn into SQL.
 */
export class Sql {
  constructor(
    readonly strings: readonly string[],
    readonly values: readonly unknown[],
  ) {}

  /** Flattens nested fragments into "... $1 ... $2" and its values. */
  toQuery(): { text: string; values: unknown[] } {
    const values: unknown[] = [];
    const render = (part: Sql): string =>
      part.strings.reduce((text, chunk, i) => {
        if (i === 0) return chunk;
        const value = part.values[i - 1];
        if (value instanceof Sql) return text + render(value) + chunk;
        if (value === undefined) throw new Error("Refusing to run SQL with an undefined value.");
        values.push(value);
        return `${text}$${values.length}${chunk}`;
      }, "");
    return { text: render(this), values };
  }
}

export function sql(strings: TemplateStringsArray, ...values: unknown[]): Sql {
  return new Sql(strings, values);
}

/** Joins fragments, for lists of columns, conditions or rows. */
export function join(parts: readonly Sql[], separator: ", " | " AND " | " OR " = ", "): Sql {
  if (parts.length === 0) throw new Error("Nothing to join.");
  return new Sql(["", ...parts.slice(1).map(() => separator), ""], parts);
}

/** A fixed identifier chosen by this code, never by a caller's input. */
export function identifier(...names: string[]): Sql {
  for (const name of names) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`Bad identifier: ${name}`);
  }
  return new Sql([names.map((n) => `"${n}"`).join(".")], []);
}

export const empty = new Sql([""], []);
