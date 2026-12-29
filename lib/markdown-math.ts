import remarkMath from "remark-math";

/**
 * remark-math, but prices stay prices. It takes any two single dollars in a
 * paragraph for a formula, so "$12.99 a year or $24.99 once" lost its dollars
 * and its spaces. Pandoc's rule tells them apart: a formula has no space after
 * its opening dollar, none before its closing one, and no digit follows it.
 * Double dollars are always math.
 */

type Code = number | null;
type State = (code: Code) => State | undefined;
interface Effects {
  enter: (type: string) => unknown;
  exit: (type: string) => unknown;
  consume: (code: Code) => void;
  check: (construct: { tokenize: Tokenizer; partial: true }, ok: State, nok: State) => State;
}
type Tokenizer = (this: unknown, effects: Effects, ok: State, nok: State) => State;
interface MathExtension { text: Record<number, { tokenize: Tokenizer }> }

const DOLLAR = 36;
/** Line ends and tabs are negative codes; `null` is the end of the text. */
const isSpace = (code: Code): boolean => code === null || code < 0 || code === 32;
const isDigit = (code: Code): boolean => code !== null && code >= 48 && code <= 57;

/** Looks ahead from an opening dollar to the one remark-math would close with. */
const lookAhead: Tokenizer = function (effects, ok, nok) {
  let opening = 0;
  let closing = 0;
  let before: Code = null;
  const done = (code: Code, next: State): State | undefined => {
    effects.exit("data");
    return next(code);
  };
  const open: State = (code) => {
    if (code === DOLLAR) {
      effects.consume(code);
      opening += 1;
      return open;
    }
    if (opening > 1) return done(code, ok);
    return isSpace(code) ? done(code, nok) : inside(code);
  };
  const inside: State = (code) => {
    if (code === null) return done(code, nok);
    if (code === DOLLAR) {
      closing = 0;
      return close(code);
    }
    effects.consume(code);
    before = code;
    return inside;
  };
  const close: State = (code) => {
    if (code === DOLLAR) {
      effects.consume(code);
      closing += 1;
      return close;
    }
    // Another number of dollars closes nothing: it belongs to the formula.
    if (closing !== 1) {
      before = DOLLAR;
      return inside(code);
    }
    return done(code, isSpace(before) || isDigit(code) ? nok : ok);
  };
  return (code) => {
    effects.enter("data");
    return open(code);
  };
};

/** Used in place of `remarkMath`. */
export default function remarkMathNotPrices(this: { data: () => object }): void {
  (remarkMath as (this: unknown) => void).call(this);
  const extensions = (this.data() as { micromarkExtensions: MathExtension[] }).micromarkExtensions;
  const { text } = extensions[extensions.length - 1];
  const inline = text[DOLLAR];
  text[DOLLAR] = {
    ...inline,
    tokenize(effects, ok, nok) {
      return effects.check({ tokenize: lookAhead, partial: true }, inline.tokenize.call(this, effects, ok, nok), nok);
    },
  };
}
