#!/usr/bin/env node
// Checks a pull request body against the merge argument pr2oss sets (SKILL.md "Write the merge argument",
// references/bodies.md) before it is posted and whenever its head or checks change, on any repository, the
// author's own included. It decides only what a reader can find mechanically; whether each part is true stays
// with the writer:
//   opening  a paragraph before the first heading saying what breaks
//   cause    a "Cause:" or "원인:" line naming a file path
//   table    a markdown table whose header has a before and an after column (before/after, 전/후)
//   checks   a line reporting what ran, with an exit code or a pass/fail word
//   node scripts/prbody.mjs <body.md>... | --pr <owner/name#n>... | --author <login> --repo <owner/name>...
import { execFileSync } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"

export function audit(body) {
  const text = (body ?? "").replace(/\r\n/g, "\n")
  const lines = text.split("\n")
  const missing = []
  const head = text.split(/^#{1,6} /m)[0].split("\n")
    .filter((l) => !/^(?:\*\*)?(?:Cause|원인|Failing input|실패 입력|Fixes|Closes)\b/i.test(l.trim()))
    .join("\n").trim()
  if (!head) missing.push("opening: no paragraph before the first heading says what breaks")
  if (!lines.some((l) => /^(?:\*\*)?(?:Cause|원인)(?:\*\*)?\s*:/.test(l.trim()) && /[\w-]+\/[\w./-]+|\b[\w-]+\.(?:m?js|ts|tsx|md|json|ya?ml|py|rs|go|sh)\b/.test(l)))
    missing.push("cause: no 'Cause:' or '원인:' line naming the file where the wrong decision sits")
  const tableHead = lines.find((l, i) => /^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? ""))
  if (!tableHead || !/(before|전\b|\b전\s|\|\s*전)/i.test(tableHead) || !/(after|후\b|\b후\s|\|\s*후)/i.test(tableHead))
    missing.push("table: no evidence table with a before and an after column")
  if (!lines.some((l) => /\bexit\s*\d\b|\bexit code\b|\b\d+ (?:tests?|passed|failed)\b|통과|초록|빨강|실패/i.test(l)))
    missing.push("checks: no line reports what ran with an exit code or a pass/fail result")
  return missing
}

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true })

function targets(values, positionals) {
  const out = positionals.map((p) => ({ name: p, body: () => readFileSync(p, "utf8") }))
  for (const ref of values.pr) {
    const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref)
    if (!m) throw new Error("not a pull request: " + ref + " (give owner/name#n)")
    out.push({ name: ref, body: () => JSON.parse(gh(["pr", "view", m[2], "-R", m[1], "--json", "body"])).body })
  }
  for (const repo of values.repo) {
    if (!values.author) throw new Error("--repo needs --author")
    const open = JSON.parse(gh(["pr", "list", "-R", repo, "--author", values.author, "--state", "open", "--json", "number,body"]))
    for (const p of open) out.push({ name: repo + "#" + p.number, body: () => p.body })
  }
  return out
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { pr: { type: "string", multiple: true, default: [] }, author: { type: "string" }, repo: { type: "string", multiple: true, default: [] } } })
  const list = targets(values, positionals)
  if (list.length === 0) { console.error("usage: prbody.mjs <body.md>... | --pr <owner/name#n>... | --author <login> --repo <owner/name>..."); return 2 }
  let failed = 0
  for (const t of list) {
    const missing = audit(t.body())
    if (missing.length) { failed++; console.log(t.name + ": " + missing.length + " missing"); for (const m of missing) console.log("  " + m) }
    else console.log(t.name + ": ok")
  }
  return failed ? 1 : 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main()
