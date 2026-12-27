/**
 * CSS modules reject page-wide selectors ("Selector is not pure"): `:root`, `body`, `*`, `h1`.
 * Models write them anyway and the whole preview fails to compile, so they are scoped to the
 * module's page wrapper: `:root`/`html`/`body` become the wrapper, `h1` becomes `.wrapper h1`.
 */
const WRAPPER = /\.(wrapper|page|root|main|app|site|layout|container)\b/
const NESTING_AT_RULE = /^@(media|supports|layer|container)\b/i

export function sanitizeCssModule(filePath: string, css: string): string {
  if (!/\.module\.css$/i.test(filePath)) return css
  const wrapper = WRAPPER.exec(css)?.[0] ?? /\.[A-Za-z_][\w-]*(?=[^{};]*\{)/.exec(css)?.[0]
  if (!wrapper) return css
  const scope = (selector: string) => {
    const s = selector.trim()
    if (!s || /[.#&][A-Za-z_-]|^&|:global|:local/.test(s)) return selector
    const lead = /^\s*/.exec(selector)![0]
    const page = /^(?::root|html|body)(?![\w-])/.exec(s)
    return lead + (page ? wrapper + s.slice(page[0].length) : `${wrapper} ${s}`)
  }
  let out = ''
  let start = 0
  const stack: boolean[] = [] // true = selectors directly inside are ordinary rules
  for (let i = 0; i < css.length; i++) {
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2)
      const stop = end < 0 ? css.length : end + 2
      out += css.slice(start, stop)
      start = stop
      i = stop - 1
    } else if (css[i] === '"' || css[i] === "'") {
      const end = css.indexOf(css[i], i + 1)
      if (end < 0) break
      i = end
    } else if (css[i] === ';') {
      out += css.slice(start, i + 1)
      start = i + 1
    } else if (css[i] === '{') {
      const prelude = css.slice(start, i)
      const atRule = prelude.trim().startsWith('@')
      const ruleLevel = stack.every(Boolean)
      out += !atRule && ruleLevel ? prelude.split(/,(?![^(]*\))/).map(scope).join(',') : prelude
      out += '{'
      stack.push(atRule && ruleLevel && NESTING_AT_RULE.test(prelude.trim()))
      start = i + 1
    } else if (css[i] === '}') {
      out += css.slice(start, i + 1)
      start = i + 1
      stack.pop()
    }
  }
  return out + css.slice(start)
}
