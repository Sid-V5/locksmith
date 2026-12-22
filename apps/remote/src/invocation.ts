import crypto from 'node:crypto';
import { plainTextFromMarkdown, type PgVersion } from '@locksmith/core';

export interface ParsedJiraInvocation {
  text: string;
  issueKey?: string;
  /** The ticket's numeric ID. Jira sends it with an assignment or a comment. */
  issueId?: string;
  projectKey?: string;
  invocationType?: string;
  commentBody?: string;
  /** False for a chat message: those hold nothing but the text. */
  fromTicket: boolean;
  /** Only set when the message, or the ticket text sent with it, names a version. */
  pgVersion?: PgVersion;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function detectPgVersion(text: string): PgVersion | undefined {
  const match = /\b(?:pg|postgres(?:ql)?)(?:\s+version)?[\s-]*v?(14|15|16|17)\b/i.exec(text);
  return match ? (Number(match[1]) as PgVersion) : undefined;
}

const NOT_A_TICKET =
  /^(?:UTF|SHA|MD|AES|TLS|SSL|HTTP|ISO|RFC|PCI|SOC|PG|V|VERSION|OPTION|PHASE|STEP|LINE|PART)-/i;

/** Finds a ticket number that someone typed: "PLAT-12", "check plat-12" or a link to the ticket. */
function findTicketKey(text: string): string | undefined {
  const outsideCode = text.replace(/```[\s\S]*?```/g, ' ').trim();
  const typed =
    /(?:^|\b(?:check|audit|scan|review|read|open|ticket|issue|item|on|for|in|is|it's|use|try)\s+)([a-z][a-z0-9_]+-\d+)\b/i.exec(
      outsideCode,
    )?.[1];
  return [...(outsideCode.match(/\b[A-Z][A-Z0-9_]+-\d+\b/g) ?? []), ...(typed ? [typed.toUpperCase()] : [])].find(
    (key) => !NOT_A_TICKET.test(key),
  );
}

export function extractJiraInvocation(parts: unknown[]): ParsedJiraInvocation {
  const texts: string[] = [];
  let dataPart: unknown;

  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    const content = asRecord(part.content);
    const textVal = part.text ?? (content.$case === 'text' ? content.value : undefined);
    if (typeof textVal === 'string' && textVal.trim().length > 0) {
      texts.push(textVal);
    }
    const dataVal = part.data ?? (content.$case === 'data' ? content.value : undefined);
    if (dataVal !== undefined && dataPart === undefined) {
      dataPart = dataVal;
    }
  }

  const dataObj = asRecord(dataPart);
  const ctx = asRecord(dataObj.invocationContext ?? dataObj);
  const workItem = asRecord(ctx.workItem ?? ctx.issue);
  const comment = asRecord(ctx.comment);
  const fields = asRecord(workItem.fields);

  const issueId =
    asString(workItem.id) ?? (typeof workItem.id === 'number' ? String(workItem.id) : undefined);
  const sentKey = asString(workItem.key) ?? issueId ?? asString(ctx.issueKey);
  // Only chat messages are Markdown. Jira turns everything it takes from a ticket into plain text.
  const joinedText = (sentKey ? texts : texts.map(plainTextFromMarkdown)).join('\n').trim();
  const issueKey = sentKey ?? findTicketKey(joinedText);
  const projectKey =
    asString(asRecord(fields.project).key) ??
    (issueKey && issueKey.includes('-') ? issueKey.split('-')[0] : undefined);
  const commentBody = asString(comment.body);
  const ticketText = [workItem.summary, workItem.description, fields.summary, fields.description]
    .map((value) => asString(value) ?? '')
    .join('\n');

  return {
    text: joinedText,
    issueKey,
    issueId,
    projectKey,
    invocationType: asString(ctx.invocationType) ?? asString(ctx.entrySurface),
    commentBody,
    fromTicket: sentKey !== undefined,
    pgVersion:
      detectPgVersion([joinedText, commentBody ?? ''].join('\n')) ?? detectPgVersion(ticketText),
  };
}

/**
 * A chat message from Jira has no ticket in it. The chat's ID is the only link back, so the ticket's
 * numeric ID is written into it. The result is still a valid UUID: version 8 is for custom contents.
 */
export function contextIdForIssue(issueId: string | undefined): string | undefined {
  if (!issueId || !/^\d{1,14}$/.test(issueId)) return undefined;
  const id = Number(issueId).toString(16).padStart(12, '0');
  return `${id.slice(0, 8)}-${id.slice(8)}-8${crypto.randomUUID().slice(15)}`;
}

export function issueIdFromContext(contextId: string | undefined): string | undefined {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(
    contextId ?? '',
  );
  return match ? String(Number.parseInt(match[1] + match[2], 16)) : undefined;
}
