/**
 * A user-facing input problem: the tool answers it with `ok: false`, the kind
 * and a plain sentence, never a stack trace. `more` goes beside them.
 */
export class ParityInputError extends Error {
  readonly kind: string;
  readonly more: Record<string, unknown>;
  constructor(kind: string, message: string, more: Record<string, unknown> = {}) {
    super(message);
    this.name = "ParityInputError";
    this.kind = kind;
    this.more = more;
  }
}
