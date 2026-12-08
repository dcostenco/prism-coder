/** Shared syntactic guards for regular expressions that come from a policy artifact. */

/** A group whose body repeats may be repeated at most this many times. */
const MAX_BOUNDED_GROUP_REPEAT = 3;

/**
 * A syntactic guard against exponential backtracking. JavaScript cannot
 * interrupt a match once it starts (a 29-character input held the process for
 * ten seconds on `(a+)+$`), so a pattern from an artifact is refused BEFORE it
 * is compiled.
 *
 * Refused: a group repeated without bound (`+`, `*`, `{n,}`) or more than
 * MAX_BOUNDED_GROUP_REPEAT times whose body can match strings of different
 * lengths (it holds `*`, `+`, `?` or `{n,m}`) or offers alternatives:
 * `(a+)+`, `(?:a{1,4})+`, `(a|aa)+`, `(\w+\s?)*`, `(.*a){20}`. Allowed: a
 * repeated group of fixed-width pieces, `(?:,\d{3})+`; a short bounded repeat,
 * `(?:\S+\s+){0,3}`; alternation that is not repeated. Character classes
 * follow JavaScript's rules (`[]` and `[^]` close at once); an escaped
 * character is literal.
 *
 * It is a conservative check of these nested-repetition shapes, not a proof
 * that a pattern runs in linear time: polynomial cost from adjacent
 * quantifiers is not detected, nor is a shape it does not model. The control is
 * the pin: only an artifact this client was released with is ever compiled,
 * and its patterns are checked before release.
 */
export function hasNestedRepetition(src: string, strict = false): boolean {
    // `quantified`: this body holds a group that is itself repeated (more than once). STRICT mode (the clinical floor) refuses a
    // repeated group that holds one: `(?:(?:x{0,9}){0,3}){0,3}` is exponential though every bound is small.
    type Frame = { varies: boolean; alternates: boolean; quantified: boolean };
    const stack: Frame[] = [{ varies: false, alternates: false, quantified: false }];
    /** The quantifier at `at`: whether it is unbounded, its maximum, whether the
     *  width it matches varies (min ≠ max), and where it ends. */
    const quantifier = (at: number): { unbounded: boolean; max: number; varies: boolean; end: number } | null => {
        const lazy = (end: number) => end + (src[end] === "?" ? 1 : 0);
        const ch = src[at];
        if (ch === "*" || ch === "+") return { unbounded: true, max: Infinity, varies: true, end: lazy(at + 1) };
        if (ch === "?") return { unbounded: false, max: 1, varies: true, end: lazy(at + 1) };
        if (ch !== "{") return null;
        const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(at));
        if (!m) return null;
        const min = Number(m[1]);
        const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
        return { unbounded: max === Infinity, max, varies: max !== min, end: lazy(at + m[0].length) };
    };
    /** After an atom: a quantifier of varying width makes the enclosing group's width vary. */
    const afterAtom = (at: number): number => {
        const q = quantifier(at);
        if (!q) return at;
        if (q.varies) stack[stack.length - 1].varies = true;
        return q.end;
    };
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === "\\") { i = afterAtom(i + 2); continue; }
        if (ch === "[") {
            // JavaScript: the first unescaped "]" closes the class, even right
            // after "[" or "[^" ("[]" matches nothing, "[^]" any character).
            let j = i + 1;
            if (src[j] === "^") j++;
            while (j < src.length && src[j] !== "]") j += src[j] === "\\" ? 2 : 1;
            i = afterAtom(j + 1);
            continue;
        }
        if (ch === "(") {
            stack.push({ varies: false, alternates: false, quantified: false });
            i++;
            if (src[i] === "?") {
                // (?: (?= (?! (?<= (?<! or a named group (?<name>
                if (src[i + 1] === "<" && src[i + 2] !== "=" && src[i + 2] !== "!") {
                    const close = src.indexOf(">", i);
                    if (close < 0) return true;
                    i = close + 1;
                } else {
                    i += src[i + 1] === "<" ? 3 : 2;
                }
            }
            continue;
        }
        if (ch === ")") {
            if (stack.length === 1) return true;   // unbalanced
            const body = stack.pop()!;
            const parent = stack[stack.length - 1];
            i++;
            const q = quantifier(i);
            if (q) {
                if ((body.varies || body.alternates) && (q.unbounded || q.max > MAX_BOUNDED_GROUP_REPEAT)) return true;
                if (strict && q.max > 1) {
                    // A group repeated more than once must be of one fixed width: a repeated group of variable width (`(?:z{0,200}){0,3}`,
                    // `(?:a|bc){1,2}`) is polynomial or worse however small its bounds, and one inside another repeated group is exponential.
                    if (body.quantified || body.varies || body.alternates) return true;
                    parent.quantified = true;
                }
                if (q.varies) parent.varies = true;
                i = q.end;
            }
            if (body.varies) parent.varies = true;
            if (body.alternates) parent.alternates = true;
            if (body.quantified) parent.quantified = true;
            continue;
        }
        if (ch === "|") { stack[stack.length - 1].alternates = true; i++; continue; }
        i = afterAtom(i + 1);
    }
    return stack.length !== 1;
}
