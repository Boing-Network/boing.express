// Keep in sync with boing-qa's opt-in asset identity policy.
export function tokenLabelIssue(value: unknown) {
  if (value == null) return '';
  if (typeof value !== 'string' || !value.trim() ||
      /[<>\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(value.normalize('NFKC'))) return 'Unsafe token label';
  const skeleton = value.normalize('NFKD').toLowerCase()
    .replace(/[βв]/gu,'b').replace(/[οо0]/gu,'o').replace(/[іι1|!ⅼ]/gu,'i')
    .replace(/[пηո]/gu,'n').replace(/[ɡց]/gu,'g').replace(/[еε]/gu,'e')
    .replace(/[хχ]/gu,'x').replace(/[рρ]/gu,'p').replace(/[ѕ]/gu,'s')
    .replace(/[аα]/gu,'a').replace(/[сϲ]/gu,'c').replace(/[тτ]/gu,'t')
    .replace(/[кκ]/gu,'k').replace(/[^\p{L}\p{N}]/gu,'');
  if (!skeleton) return 'Use letters or digits in the token label';
  if (/^(?:official)?(?:boing(?:network|express|finance|observer|wallet|hub|coin|token)?|wboing|wrappedboing)(?:official)?$/.test(skeleton))
    return 'Reserved Boing identity';
  return '';
}
