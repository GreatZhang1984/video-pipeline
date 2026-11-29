/**
 * Host half of the video pipeline bundle: registers the pipeline tools
 * (stages 0-8 plus the v2.4 evolution tool) plus one compact workflow prompt
 * section. Everything runs locally; no material leaves the machine.
 */
import { resolveConfig } from './lib/config.js'
import { PIPELINE_SECTION } from './lib/prompt.js'
import { createPipelineTools } from './lib/tools.js'

export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config, (message) => ctx.logger.warn(message))
  const disposers = createPipelineTools(ctx, resolved).map((tool) => ctx.tools.register(tool))
  if (resolved.promptSection) {
    disposers.push(ctx.systemPrompt.section({
      name: 'video-pipeline',
      order: 85,
      text: PIPELINE_SECTION,
    }))
  }
  ctx.effect(() => () => {
    for (const dispose of disposers.splice(0)) dispose()
  })
  ctx.logger.info(`video-pipeline: registered ${disposers.length - (resolved.promptSection ? 1 : 0)} pipeline tools`)
}

// 语义动效库版本导出（供外部插件查询）
export { SEMANTIC_VERSION } from './lib/film.js'
