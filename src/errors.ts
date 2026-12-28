/** The check was not allowed to run. Nothing was written. */
export class Refused extends Error {}

/** The check could not run or finish for a technical reason. */
export class CheckError extends Error {}

const secrets = new Set<string>()

export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 6) secrets.add(value)
}

/** Removes every key, token and password we know of from text that leaves the tool. */
export function redact(text: string): string {
  let out = text
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join('[removed]')
  return out
    .replace(/\b(sb_secret_|sb_publishable_|sbp_)[A-Za-z0-9_-]+/g, '[removed]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[removed]')
    .replace(/(postgres(?:ql)?:\/\/[^:@/\s]*:)[^@\s]*@/g, '$1[removed]@')
}

export function messageOf(e: unknown): string {
  return redact(e instanceof Error ? e.message || String((e as { code?: string }).code ?? e.name) : String(e))
}
