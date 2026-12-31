import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))

test('Compose project namespace and image versions match package version', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const compose = readFileSync(join(root, 'compose.yaml'), 'utf8')

  expect(pkg.name).toBe('opencode2api')
  expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/)
  expect(compose).toMatch(/^name: dev3haven-opencode2api$/m)

  const imageVersions = [...compose.matchAll(/image:\s+ghcr\.io\/dev3haven\/opencode2api:([^\s]+)/g)].map(
    (match) => match[1],
  )
  expect(imageVersions.length).toBe(2)
  for (const version of imageVersions) {
    expect(version).toBe(pkg.version)
  }
})
