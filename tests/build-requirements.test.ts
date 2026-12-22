import { describe, expect, it } from 'vitest'
import { formatRequirementAnswers } from '../src/shared/buildRequirements'
import { buildSystemPrompt } from '../src/main/generationRules'
import { buildWishGuideSystem } from '../src/main/wishGuide'
import { readAuthoringGuide } from '../src/main/authoringGuides'
import { readFileSync } from 'node:fs'
import path from 'node:path'

describe('build requirements', () => {
  it('keeps the question attached to otherwise ambiguous answers', () => {
    expect(formatRequirementAnswers([{ question: 'Save after closing?', answer: 'Yes' }], 'Decide for me', 'en'))
      .toBe('Question: Save after closing?\nAnswer: Yes')
  })
  it('omits delegated choices but preserves meaningful Chinese answers', () => {
    expect(formatRequirementAnswers([{ question: '每天提醒？', answer: '是' }, { question: '颜色？', answer: '你决定' }], '你决定', 'zh'))
      .toBe('问题：每天提醒？\n回答：是')
  })
  it('keeps the initial contract small and independent of reference layouts', () => {
    for (const lang of ['en', 'zh'] as const) {
      for (const upgrade of [false, true]) {
        const rules = buildSystemPrompt(lang, upgrade)
        expect(rules.length).toBeLessThan(3000)
        for (const term of ['standard', 'widget', 'backend', 'egg.ai', 'read_guide', 'set_plan', 'check_egg', 'finish']) {
          expect(rules).toContain(term)
        }
        expect(rules).not.toMatch(/app-shell|base\.css|toolbar|declare const egg|vendor\/|6000/)
      }
    }
    const guide = buildWishGuideSystem()
    expect(guide).toContain('第一轮即可返回 done:true')
    expect(guide).not.toMatch(/不能实时天气|绝对禁止首轮/)
  })

  it('starts without mounted UI and keeps optional guides discoverable through both spellings', () => {
    const template = path.resolve('template')
    expect(readFileSync(path.join(template, 'index.html'), 'utf8')).not.toMatch(/<script|<link|class=|<div/)
    for (const topic of ['desktop', 'widget', 'libraries', 'backend', 'verification', 'net-lan', 'net-lan/handshake']) {
      expect(readAuthoringGuide(template, topic)).toBe(readAuthoringGuide(template, 'guides/' + topic))
    }
    expect(readAuthoringGuide(template, 'desktop')).toContain('./src/store.js')
    expect(readAuthoringGuide(template, 'libraries')).toContain('./vendor/chart.esm.js')
    expect(readAuthoringGuide(template, 'api')).toContain('declare const egg')
    expect(readAuthoringGuide(template, 'overview')).toContain('backend')
    for (const topic of ['../manifest', 'guides/../../foo', '/etc', 'guides//test', 'nonexistent']) {
      expect(() => readAuthoringGuide(template, topic)).toThrow()
    }
  })
})
