import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'
import { APP_VERSION } from '../../src/shared/version'

const root = path.resolve(import.meta.dirname, '../..')
const dir = path.join(root, 'skill/alice-setup')

describe('alice-setup package integrity', () => {
  it('ships a complete flat package with application-version metadata', () => {
    expect(fs.readdirSync(dir).sort()).toEqual(['GUIDE.md', 'PROFILE-TS-JS.md', 'SKILL.md', 'TEMPLATE.md', 'VERIFICATION.md'])
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')
    const front = parse(/^---\n([\s\S]*?)\n---/.exec(text)![1])
    expect(front).toMatchObject({ name: 'alice-setup', version: APP_VERSION })
    expect(front.description.length).toBeGreaterThan(40)
    expect(front.description.length).toBeLessThanOrEqual(1024)
  })

  it('resolves every local Markdown reference from the installed package', () => {
    const referenced = new Set<string>()
    for (const file of fs.readdirSync(dir)) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8')
      for (const [, link] of text.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)) {
        if (/^https?:/.test(link)) continue
        referenced.add(link)
        expect(fs.existsSync(path.join(dir, link)) || fs.existsSync(path.join(root, 'skill/_shared', link)), `${file}: ${link}`).toBe(true)
      }
    }
    for (const file of ['GUIDE.md', 'TEMPLATE.md', 'PROFILE-TS-JS.md', 'VERIFICATION.md']) expect(referenced.has(file)).toBe(true)
  })
})
