const UNSAFE_UNQUOTED = new Set([';', '&', '|', '>', '<', '`', '$', '(', ')', '*', '?', '[', ']', '\n', '\r'])

function migrationError(source, detail) {
  return new Error(`${source} is unsafe or ambiguous; migrate to --backend-argv JSON array: ${detail}`)
}

/** Parse a legacy command line without invoking a shell. */
export function parseLegacyCommand(command, source = 'backend_cmd') {
  const text = String(command ?? '')
  const args = []
  let token = ''
  let started = false
  let quote = null

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) {
        quote = null
        started = true
      } else if (char === '\\') {
        if (index + 1 >= text.length) throw migrationError(source, 'trailing escape')
        const next = text[index + 1]
        if (next === quote || next === '\\' || /\s/.test(next) || UNSAFE_UNQUOTED.has(next)) {
          token += next
          index += 1
        } else {
          token += char
        }
        started = true
      } else {
        token += char
        started = true
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (char === '\\') {
      if (index + 1 >= text.length) throw migrationError(source, 'trailing escape')
      const next = text[index + 1]
      if (next === '\\' || /\s/.test(next) || UNSAFE_UNQUOTED.has(next) || next === "'" || next === '"') {
        token += next
        index += 1
      } else {
        token += char
      }
      started = true
      continue
    }
    if (UNSAFE_UNQUOTED.has(char)) throw migrationError(source, `shell metacharacter ${JSON.stringify(char)}`)
    if (/\s/.test(char)) {
      if (started) {
        args.push(token)
        token = ''
        started = false
      }
      continue
    }
    token += char
    started = true
  }
  if (quote) throw migrationError(source, 'unterminated quote')
  if (started) args.push(token)
  if (!args.length || !args[0]) throw migrationError(source, 'missing executable')
  return args
}

/** Normalize a JSON argv array from flags, environment, or file config. */
export function parseBackendArgv(value, source = 'backend_argv') {
  let parsed = value
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed) } catch { throw migrationError(source, 'expected a JSON string array') }
  }
  if (!Array.isArray(parsed) || !parsed.length || parsed.some((item) => typeof item !== 'string')) {
    throw migrationError(source, 'expected a non-empty array of strings')
  }
  if (!parsed[0]) throw migrationError(source, 'executable must not be empty')
  return [...parsed]
}
