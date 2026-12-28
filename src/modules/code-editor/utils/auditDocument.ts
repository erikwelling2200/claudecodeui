import type { AuditDocument, AuditFinding, CommentAnchor } from '@/shared/types';

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

/** Reads a `.audit` file; throws with the reason when it is not one. */
export const parseAudit = (text: string): AuditDocument => {
  const parsed = JSON.parse(text) as Partial<AuditDocument> | null;
  if (!parsed || !Array.isArray(parsed.findings)) throw new Error('The file has no "findings" list.');
  const ids = new Set<string>();
  for (const finding of parsed.findings) {
    if (!finding || typeof finding.id !== 'string' || typeof finding.title !== 'string' || typeof finding.severity !== 'string') {
      throw new Error('Every finding needs an "id", a "severity" and a "title".');
    }
    if (ids.has(finding.id)) throw new Error(`Two findings share the id "${finding.id}".`);
    ids.add(finding.id);
  }
  return parsed as AuditDocument;
};

/** Changes one finding in the file's text, leaving every other field as it was. */
export const updateFinding = (text: string, findingId: string, change: (finding: AuditFinding) => AuditFinding): string => {
  const audit = parseAudit(text);
  if (!audit.findings.some((finding) => finding.id === findingId)) throw new Error(`Finding ${findingId} is no longer in the file.`);
  const findings = audit.findings.map((finding) => (finding.id === findingId ? change(finding) : finding));
  return `${JSON.stringify({ ...audit, findings }, null, 2)}\n`;
};

/** The findings per severity, most severe first; a severity the order does not know comes last. */
export const groupBySeverity = (findings: AuditFinding[]): Array<{ severity: string; findings: AuditFinding[] }> => {
  const groups = new Map<string, AuditFinding[]>();
  for (const finding of findings) {
    const severity = finding.severity.toLowerCase();
    groups.set(severity, [...(groups.get(severity) ?? []), finding]);
  }
  const rank = (severity: string) => (SEVERITY_ORDER.includes(severity) ? SEVERITY_ORDER.indexOf(severity) : SEVERITY_ORDER.length);
  return [...groups].map(([severity, items]) => ({ severity, findings: items })).sort((left, right) => rank(left.severity) - rank(right.severity));
};

/** Whether the finding has a decision that the chat has not been sent in its current form. */
export const hasUnsentDecision = (finding: AuditFinding): boolean => (
  Boolean(finding.decision) && (finding.sent?.decision !== finding.decision || finding.sent?.comment !== (finding.comment ?? ''))
);

const IN_PLACE_RULES = 'Edit the file in place and keep it valid JSON: change only what is needed, keep every finding id, '
  + 'and leave the `decision`, `comment` and `sent` fields alone, because those are mine.';

/** The comment target of one finding, so each keeps its own threads. Slashes are unified: a file opens under either kind. */
export const getFindingCommentKey = (filePath: string, findingId: string): string => `${filePath.replace(/\\/g, '/')}#${findingId}`;

/** The chat message that passes on what the user wrote in one of a finding's comment threads. */
export const buildThreadMessage = (filePath: string, finding: AuditFinding, thread: { id: number; anchor: CommentAnchor }, body: string): string => [
  `About finding ${finding.id} (${finding.title}) in the audit file \`${filePath}\`:`,
  `[thread ${thread.id}] on "${thread.anchor.exact.replace(/\s+/g, ' ').trim()}"\n  user: ${body.replace(/\n/g, '\n    ')}`,
  'Answer in that thread with mcp__cloudcli-chat__reply_to_comment. If this narrows down, corrects or changes the finding, also update it in '
    + `the file, and any other finding it affects. ${IN_PLACE_RULES} Do not fix anything yet.`,
].join('\n\n');

const DECISION_LABELS = { fix: 'Fix', comment: 'Post as a PR comment', skip: 'Skip' };

/** The chat message that hands over decisions, grouped by what has to happen. */
export const buildDecisionsMessage = (filePath: string, findings: AuditFinding[]): string => {
  const sections = (['fix', 'comment', 'skip'] as const).flatMap((decision) => {
    const chosen = findings.filter((finding) => finding.decision === decision);
    if (chosen.length === 0) return [];
    const lines = chosen.map((finding) => {
      const comment = finding.comment?.trim().replace(/\n/g, '\n  ');
      return `- ${finding.id}: ${finding.title}${comment ? `\n  My comment: ${comment}` : ''}`;
    });
    return [`${DECISION_LABELS[decision]}:\n${lines.join('\n')}`];
  });
  return [
    `My decisions on the audit file \`${filePath}\`:`,
    ...sections,
    `Findings not listed here are undecided, so leave those alone. If a finding changes along the way, update it in the file. ${IN_PLACE_RULES}`,
  ].join('\n\n');
};
